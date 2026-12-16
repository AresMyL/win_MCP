import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
    await t.test("new installs start open and preserve panel choices on reinstall", async () => {
      const base = `http://127.0.0.1:${port}/api`;
      // The synchronous installer can outlive the server's idle socket timeout.
      const state = async () => (await fetch(base + "/state", { headers: { connection: "close" } })).json();
      const env = path.join(root, ".env");
      const template = path.join(root, ".env.example");
      await copyFile(path.resolve(source, "../.env.example"), template);
      const setup = () => execFileSync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "scripts/setup-winmcp.ps1",
        "-NoShortcuts", "-LocalOnly", "-OwnerUserId", "test-owner",
      ], { cwd: root, windowsHide: true, env: { ...process.env, LOCALAPPDATA: root } });
      if (process.platform === "win32") {
        await mkdir(path.join(root, "scripts"));
        await mkdir(path.join(root, "node_modules"));
        await copyFile(path.resolve(source, "../scripts/setup-winmcp.ps1"), path.join(root, "scripts/setup-winmcp.ps1"));
        // Exercise the installer without downloading packages or building the real checkout.
        await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { build: "node --version" } }));
        setup();
        assert.match(await readFile(env, "utf8"), /^OWNER_USER_ID=test-owner\r?$/m);
      } else {
        await copyFile(template, env);
      }
      const fresh = await state();
      const field = (data, key) => String(data.fields.find(f => f.key === key).value);
      assert.equal(field(fresh, "BG_COMMAND_TIMEOUT_MINUTES"), "0");
      assert.equal(field(fresh, "BG_COMMAND_RETENTION_DAYS"), "30");
      const saveLimits = (minutes, days) => fetch(base + "/save", {
        method: "POST", headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({values:{BG_COMMAND_TIMEOUT_MINUTES:minutes,BG_COMMAND_RETENTION_DAYS:days}}),
      });
      assert.equal((await saveLimits("480", "45")).status, 200);
      const saved = await state();
      assert.equal(field(saved, "BG_COMMAND_TIMEOUT_MINUTES"), "480");
      assert.equal(field(saved, "BG_COMMAND_RETENTION_DAYS"), "45");
      const config = new URL("../dist/config.js", import.meta.url).href;
      const runtime = execFileSync(process.execPath, ["--env-file=" + env, "--input-type=module", "-e",
        `import * as c from "${config}"; console.log(JSON.stringify([c.BG_COMMAND_TIMEOUT_MS,c.BG_COMMAND_RETENTION_DAYS]))`],
        { cwd:root, encoding:"utf8", windowsHide:true, env:{SystemRoot:process.env.SystemRoot,LOCALAPPDATA:root,AUTH_MODE:"none"} });
      assert.deepEqual(JSON.parse(runtime), [28800000,45]);
      assert.equal((await saveLimits("0", "0")).status, 400);
      assert.equal((await saveLimits("0", "30")).status, 200);
      assert.equal(fresh.permissions.active, "open");
      assert.equal(fresh.toolProfile, "compact");
      assert.equal(fresh.capabilities.summary.fullDrive, true);
      assert.equal(fresh.capabilities.summary.ownerBound, false);
      assert.equal(fresh.capabilities.items.find(i => i.key === "files").on, true);
      for (const level of ["strict", "trusted", "open", "standard"]) {
        const res = await fetch(base + "/permissions", {
          method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ level }),
        });
        assert.equal(res.status, 200);
        const next = await state();
        assert.equal(next.permissions.active, level);
        assert.equal(next.capabilities.summary.fullDrive, ["open", "trusted"].includes(level));
      }
      if (process.platform === "win32") setup();
      assert.equal((await state()).permissions.active, "standard");
    });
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
