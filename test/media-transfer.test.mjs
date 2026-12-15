import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";
import { detectArtifactMediaType, validateArtifactType } from "../dist/artifacts/signatures.js";

const mp4 = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
const tool = "manage_binary_artifact";
test("media signatures distinguish brands, MPEG Layer III and invalid headers", () => {
  assert.equal(detectArtifactMediaType(mp4), "video/mp4");
  for (const [brand, expected] of [["M4A ", "audio/mp4"], ["avif", null], ["qt  ", null]]) {
    const bytes = Buffer.from(mp4);
    bytes.write(brand, 8);
    assert.equal(detectArtifactMediaType(bytes), expected);
  }
  for (const hex of ["fffb9064", "49443304000000000001"]) {
    const prefix = Buffer.from(hex, "hex");
    assert.equal(detectArtifactMediaType(prefix), "audio/mpeg");
    assert.ok(validateArtifactType({ declaredMediaType: "audio/mp3", class: "project_asset", expectedSha256: null }, prefix).ok);
  }
  for (const hex of ["494433", "49443304000080808080", "fff15080", "fffbff00", "000000086674797069736f6d00000000"]) {
    assert.equal(detectArtifactMediaType(Buffer.from(hex, "hex")), null);
  }
});

for (const profile of ["compact", "full"]) {
  test(profile + " reports server permissions and materializes verified MP4", async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "media-test-"));
    const dir = path.join(root, "output");
    await mkdir(dir);
    t.after(() => rm(root, { recursive: true, force: true }));
    const f = await startMcpFixture({
      approvalDataDir: path.join(root, "data"), allowedDirs: dir,
      env: { MCP_TOOL_PROFILE: profile, LOG_DIR: path.join(root, "logs") },
    });
    t.after(() => f.stop());
    const init = await f.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.match(init.instructions, /transfer_capabilities.*manage_binary_artifact.*524288/);
    const { tools } = await f.rpc("tools/list", {});
    assert.ok(tools.some(x => x.name === tool));
    assert.ok(tools.find(x => x.name === "transfer_capabilities").annotations.readOnlyHint);
    assert.match(tools.find(x => x.name === "write_file").description, /manage_binary_artifact/);
    const call = async (name, args, user) => JSON.parse((await f.callModern(name, args, user)).content[0].text);
    const owner = await call("transfer_capabilities", {});
    assert.ok(owner.canUpload && owner.hasAuthorizedDestination);
    assert.equal(owner.limits.chunkBytes, 524288);
    assert.equal(owner.limits.jsonBytes, 2097152);
    assert.equal(owner.limits.uploadsPerMinute, 180);
    assert.equal(owner.limits.uploadBytes, 100 * 1024 ** 2);
    assert.equal(owner.limits.sessionMs, 900000);
    if (profile === "compact") {
      const discovery = await call("discover_tools", { name: tool });
      assert.equal(discovery.tool.name, tool);
    }
    assert.equal((await call("transfer_capabilities", {}, "guest")).canUpload, false);
    assert.equal((await call(tool, { action: "inspect" }, "guest")).code, "OWNER_REQUIRED");
    const bytes = mp4;
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
    const send = async declaredMediaType => {
      const { upload } = await call(tool, {
        action: "upload_begin", displayName: "test.mp4", declaredMediaType, class: "project_asset",
        expectedSize: bytes.length, expectedSha256,
      });
      const uploadSessionId = upload.sessionId;
      for (let pos = 0, chunkIndex = 0; pos < bytes.length; pos += upload.chunkBytes, chunkIndex++) {
        const base64 = bytes.subarray(pos, pos + upload.chunkBytes).toString("base64");
        assert.ok((await call(tool, { action: "upload_chunk", uploadSessionId, chunkIndex, base64 })).ok);
      }
      return call(tool, { action: "upload_commit", uploadSessionId });
    };
    const bad = await send("image/png");
    assert.equal(bad.code, "BINARY_ARTIFACT_TYPE_MISMATCH");
    const { artifact } = await send("video/mp4");
    assert.equal(artifact.artifact, "sha256:" + expectedSha256);
    const destination = path.join(dir, "test.mp4");
    assert.ok((await call(tool, { action: "materialize", artifact: artifact.artifact, destination })).ok);
    assert.deepEqual(await readFile(destination), bytes);
  });
}
