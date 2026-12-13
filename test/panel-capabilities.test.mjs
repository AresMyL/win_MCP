import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("panel reports the same owner state for the summary and both owner capabilities", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "winmcp-panel-"));
  const panel = path.join(root, "panel");
  const registry = path.join(root, "custom-data");
  const source = path.resolve(import.meta.dirname, "../panel");
  const id = "aaaaaaaa-0000-4000-8000-000000000001";
  let child;
  try {
    await mkdir(panel);
    await mkdir(registry);
    for (const file of await readdir(source)) {
      if (file.endsWith(".mjs")) await copyFile(path.join(source, file), path.join(panel, file));
    }
    const socket = net.createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    child = spawn(process.execPath, [path.join(panel, "server.mjs")], {
      cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
      env: {
        SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root, APPROVAL_DATA_DIR: registry,
        PANEL_PORT: String(port), PANEL_MCP_PORT: "0", PANEL_AUTH_PORT: "0",
        PANEL_BRIDGE_PORT: "0", PANEL_TUNNEL_METRICS_PORT: "0", BROWSER_BRIDGE_PORT: "0",
      },
    });
    const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
    assert.match(ready.toString(), /WinMCP panel/);
    const user = "OWNER_USER_ID=owner\n";
    for (const [name, env, owner, expected, missingIdentity = false] of [
      ["dynamic owner only", user, true, true],
      ["dynamic grant revoked", user, false, false],
      ["static owner", user + "OWNER_CLIENT_ID=" + id, false, true],
      ["static list and dynamic grant", user + "OWNER_CLIENT_IDS=" + id.toUpperCase(), true, true],
      ["missing owner identity", "OWNER_USER_ID=  ", true, false, true],
      ["no configured clients", "", false, false],
    ]) {
      await t.test(name, async () => {
        await writeFile(path.join(root, ".env"), env);
        await writeFile(path.join(registry, "clients.json"), JSON.stringify({ clients: [{ id, owner }] }));
        const response = await fetch(`http://127.0.0.1:${port}/api/state`);
        assert.equal(response.status, 200);
        const { clients, capabilities } = await response.json();
        assert.equal(clients[0].owner, owner);
        // A stored grant remains visible for revocation even when the identity is missing.
        assert.equal(clients[0].isOwner, expected || missingIdentity);
        assert.equal(capabilities.summary.ownerBound, expected);
        assert.equal(capabilities.summary.ownerIdentityMissing, missingIdentity);
        for (const key of ["build", "admin"]) {
          const item = capabilities.items.find((entry) => entry.key === key);
          assert.equal(item.on, expected);
          assert.equal(item.blocked === null, expected);
          if (missingIdentity) assert.match(item.blocked, /OWNER_USER_ID/);
        }
      });
    }
  } finally {
    if (child?.exitCode === null && !child.signalCode) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
