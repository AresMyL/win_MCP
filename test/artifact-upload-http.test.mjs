import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

const tool = "manage_binary_artifact";
const begin = {
  action: "upload_begin", displayName: "sample.png", declaredMediaType: "image/png", class: "project_asset",
};

async function fixture(t, env) {
  const root = await mkdtemp(path.join(os.tmpdir(), "artifact-http-"));
  let f;
  t.after(async () => {
    await f?.stop();
    await rm(root, { recursive: true, force: true });
  });
  f = await startMcpFixture({ approvalDataDir: root, env: { LOG_DIR: path.join(root, "logs"), ...env } });
  return f;
}

async function post(f, body, key = f.clientKey) {
  const res = await fetch(`${f.baseUrl}/mcp`, {
    method: "POST", body,
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`, "x-test-user": "owner",
    },
  });
  await res.arrayBuffer();
  return res;
}

for (const [profile, chunkKiB] of [["compact", 512], ["full", 512], ["full", 4096]]) {
  test(`${profile} accepts ${chunkKiB} KiB and isolates upload throttling`, async (t) => {
    const f = await fixture(t, {
      MCP_TOOL_PROFILE: profile, BINARY_ARTIFACT_UPLOAD_RATE_PER_MIN: "3", RATE_LIMIT_PER_MIN: "5",
      ...(chunkKiB === 4096 ? { BINARY_ARTIFACT_CHUNK_BYTES: String(chunkKiB * 1024) } : {}),
    });
    const params = (args) => profile === "full" ? { name: tool, arguments: args } :
      { name: "invoke_tool", arguments: { name: ` ${tool} `, arguments: args } };
    const call = async (args) => {
      const result = await f.rpc("tools/call", params(args), true);
      return JSON.parse(result.content[0].text);
    };
    const bytes = Buffer.alloc(chunkKiB * 1024);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
    const { upload } = await call({ ...begin, expectedSize: bytes.length });
    assert.equal(upload.chunkBytes, bytes.length);
    const uploadSessionId = upload.sessionId;
    const chunk = await call({ action: "upload_chunk", uploadSessionId, chunkIndex: 0, base64: bytes.toString("base64") });
    assert.equal(chunk.upload.writtenBytes, bytes.length);
    const { artifact } = await call({ action: "upload_commit", uploadSessionId });
    assert.equal(artifact.artifact, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);

    const request = (params) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    const body = request(params({ ...begin, expectedSize: bytes.length }));
    const blocked = await post(f, body);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("x-ratelimit-limit"), "3");
    assert.equal(blocked.headers.get("x-ratelimit-remaining"), "0");
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    const other = await post(f, body, f.guestKey);
    assert.equal(other.headers.get("x-ratelimit-remaining"), "2");

    const ping = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const limit = chunkKiB === 512 ? 2 * 1024 * 1024 : Buffer.byteLength(bytes.toString("base64")) + 64 * 1024;
    assert.equal((await post(f, ping.padEnd(limit + 1))).status, 413);
    const normal = await post(f, ping.padEnd(limit));
    assert.equal(normal.status, 200);
    assert.equal(normal.headers.get("x-ratelimit-remaining"), "4");
    for (const action of ["inspect", "materialize", "import_url"]) {
      const res = await post(f, request(params({ action })));
      assert.equal(res.headers.get("x-ratelimit-limit"), "5");
    }
    const unrelated = await post(f, request({ name: "other_tool", arguments: { action: "upload_chunk" } }));
    assert.equal(unrelated.headers.get("x-ratelimit-remaining"), "0");
    assert.equal((await post(f, ping)).status, 429);
  });
}

test("upload-only size override accepts exactly 1 GiB and rejects one byte more", async (t) => {
  const f = await fixture(t, { MCP_TOOL_PROFILE: "full", BINARY_ARTIFACT_UPLOAD_MAX_BYTES: String(1024 ** 3) });
  const start = async (expectedSize) => JSON.parse((await f.callModern(tool, { ...begin, expectedSize })).content[0].text);
  assert.equal((await start(1024 ** 3)).ok, true);
  assert.equal((await start(1024 ** 3 + 1)).code, "BINARY_ARTIFACT_TOO_LARGE");
});
