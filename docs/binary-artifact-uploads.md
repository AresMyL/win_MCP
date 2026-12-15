# MCP 二进制分块上传与限流

`manage_binary_artifact` 通过 `upload_begin` 返回原始分块大小 `chunkBytes`。客户端按这个值切分文件，分别编码为 Base64，按 `chunkIndex` 顺序提交 `upload_chunk`，最后调用 `upload_commit`。这些限制适用于上传到 WinMCP 的文件。浏览器下载文件、读取本机文件和文本传输工具各有自己的处理流程。

## 如何定位 413 和 429

一次上传中先出现了两次 `PayloadTooLargeError`，缩小分块后又出现 `rate_limit_exceeded`。当时暂存文件为 983,040 字节，相当于 15 个 64 KiB 分块。这个数字只能说明已写入多少数据，无法还原该分钟内的全部请求。

在 1.1.0 上用临时数据目录直接请求本机 MCP 服务，排除代理的影响。用空格补齐合法的 JSON-RPC `ping` 请求体，102,400 字节返回 200，102,401 字节返回 413。再按 `upload_begin` 返回的 524,288 字节上传，分块请求同样返回 413。

原先 Express 在工具处理前使用默认的 100 KiB JSON 上限。`n` 字节原始数据的标准 Base64 长度为 `4 × ceil(n / 3)`，默认分块仅编码内容就有 699,052 字节。改用 64 KiB 分块可以减小单次请求，但传输同一份 8 MiB 文件需要 128 次分块调用，使用 512 KiB 时只需 16 次。上传原先还与其他 MCP 操作共用每分钟 60 次的默认额度。

放宽解析上限后，使用允许的最大分块 4 MiB 复测，工具仍返回 `BINARY_ARTIFACT_TOO_LARGE`。在 Node.js 24 上单独调用 `decodedBase64Length`，发现原正则反复匹配四字符分组时会耗尽调用栈。现在先检查长度是否为 4 的倍数，再检查字符集及末尾最多两个填充符，保留解码字节数限制。

## 当前限制

| 范围 | 默认值 | 配置与行为 |
| --- | --- | --- |
| 单次 HTTP JSON 请求 | 2 MiB | 取 2 MiB 与标准 Base64 分块长度加 64 KiB 的较大值，为 JSON-RPC 和元数据留空间 |
| 每块原始字节数 | 512 KiB | `BINARY_ARTIFACT_CHUNK_BYTES`，最大 4 MiB |
| 单文件上传 | 100 MiB | `BINARY_ARTIFACT_UPLOAD_MAX_BYTES` 继承 `BINARY_ARTIFACT_MAX_BYTES`，可单独设置，最大 1 GiB |
| 上传会话有效期 | 15 分钟 | `BINARY_ARTIFACT_UPLOAD_TTL_MS`，从创建时计算，最长 2 小时 |
| 上传请求 | 180 次/分钟 | `BINARY_ARTIFACT_UPLOAD_RATE_PER_MIN`，仅计入 begin、chunk、commit 三种上传操作 |
| 普通请求 | 60 次/分钟 | `RATE_LIMIT_PER_MIN`，包含 `inspect`、`import_url`、`materialize` 及其他工具 |

JSON 解析在鉴权前进行，上限作用于同一 Express 应用的所有 JSON 路由。调大分块会增加每个并发请求可能占用的内存。反向代理也应能接收完整的编码请求。单独调高上传文件上限不会改变 URL 导入限制。需要支持大文件时，可在服务启动环境中设置以下两项并重启服务。

```dotenv
BINARY_ARTIFACT_UPLOAD_MAX_BYTES=1073741824
BINARY_ARTIFACT_UPLOAD_TTL_MS=3600000
```

两个额度均使用 60 秒滑动窗口，按服务端收到的凭据分别计算，无凭据时按 IP 计算。共用同一上游凭据的客户端共用额度。`full` 直接调用与 `compact` 经 `invoke_tool` 调用的计数规则相同。原有机主校验和目录授权仍然生效。

- **HTTP 413** 表示请求体太大。检查完整 JSON 的字节数和各层上限，避免重复发送相同的超大请求。
- **HTTP 429** 时按 `Retry-After` 指定的秒数等待。OAuth 桥接会透传该响应头以及 `X-RateLimit-Limit`、`X-RateLimit-Remaining`。若上次请求因网络中断而结果不明，先用 `inspect` 查询 `nextChunkIndex` 再继续。
- **`BINARY_ARTIFACT_TOO_LARGE`** 来自工具层。检查申报文件大小、分块长度、累计写入量和活跃会话数量。

## 客户端如何选择上传工具

排查时发现，只看 `write_file` 的说明很容易把文本的 5 MiB 上限当成媒体上限。即便请求大小合规，原先的签名表也会拒绝声明为 `video/mp4` 的常见 MP4。可分别检查初始化说明、工具清单、分块调用和提交时的文件类型校验，以定位失败环节。

1. 调用只读的 `transfer_capabilities({})`。检查 `canUpload`、`hasAuthorizedDestination` 和 `limits`。这些字段仅表示本次服务端身份与配置，无法判断客户端开关，也不保证特定目标可写。没有权限时请核实连接身份。无需发送凭据。
2. 两种模式均直接提供 `manage_binary_artifact`。缓存了旧清单的 compact 客户端仍可通过 `discover_tools` 和 `invoke_tool` 使用同一入口。重新连接可刷新初始化说明。
3. 按 `upload_begin`、`upload_chunk`（从 0 起连续编号）、`upload_commit`、`materialize` 的顺序操作。建议提供原始字节数和小写 SHA-256，核对返回的摘要，保存到获授权的目录。文本和 URL 导入各有独立限制。
4. 常见 MP4 的 ftyp 主品牌可声明为 `video/mp4`，M4A 品牌使用 `audio/mp4`，MP3 使用 `audio/mpeg` 或 `audio/mp3`。文件头只用于初步识别，不能验证完整码流、判断所有音视频轨道或保证可播放。遇到类型不匹配应核实源文件和声明。

## 回归验证

安装依赖后，在仓库根目录运行以下命令。HTTP 用例使用独立端口和临时数据目录，分别上传 512 KiB 和 4 MiB，核对 SHA-256 和对应的请求边界，并使用小额度触发 429。1 GiB 用例只检查会话创建时的申报上限。

```powershell
npm run build
node --test test/media-transfer.test.mjs test/artifact-config.test.mjs test/artifact-digest-signature.test.mjs test/artifact-upload-http.test.mjs oauth-prod/test/bridge-prod.test.mjs
```
