import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { createProfiledRegistrar } from "../dist/tools/toolProfile.js";
import { TOOL_ANNOTATIONS } from "../dist/tools/toolAnnotations.js";
import {
  BackgroundCommandManager, MAX_RETAINED_TERMINAL_TASKS, TERMINAL_RETENTION_MS,
  registerCommandTaskTool, sanitizeTerminalOutput,
} from "../dist/tools/commandTasks.js";
import { baseToolNames } from "./support/toolInventory.mjs";
import { formatLocalCliHint, loadLocalCliRegistry } from "../dist/config/localClis.js";

function createFakeServer() {
  const registered = new Map();
  return {
    registered,
    registerTool(name, config, callback) {
      registered.set(name, { name, config, callback });
    },
  };
}

const localRead = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};

test("both profiles annotate the inventory and restrict the read-only task endpoint", async () => {
  assert.deepEqual(Object.keys(TOOL_ANNOTATIONS).sort(),
    [...baseToolNames(), "restart_service", "discover_tools", "invoke_tool"].sort());
  for (const mode of ["full", "compact"]) {
    const fake = createFakeServer();
    const { registrar, finalize } = createProfiledRegistrar(fake, mode);
    registerCommandTaskTool(registrar);
    for (const name of baseToolNames()) {
      if (!fake.registered.has(name)) registrar.registerTool(name, {}, async () => ({}));
    }
    finalize();
    assert.equal(fake.registered.size, mode === "compact" ? 23 : 48);
    const config = name => fake.registered.get(name).config;
    for (const [name, entry] of fake.registered) {
      assert.deepEqual(entry.config.annotations, TOOL_ANNOTATIONS[name], name);
    }
    for (const name of ["ping", "read_file", "command_task_status", "transfer_capabilities"]) {
      assert.deepEqual(config(name).annotations, localRead);
    }
    const query = z.object(config("command_task_status").inputSchema);
    assert.equal(query.safeParse({ action: "stop" }).success, false);
    assert.equal(query.safeParse({ action: "list" }).success, true);
    assert.equal(config("command_task").inputSchema.action.safeParse("stop").success, true);
    assert.equal(config("command_task").annotations.destructiveHint, true);
    if (mode === "compact") {
      assert.deepEqual(config("discover_tools").annotations, localRead);
      assert.equal(config("invoke_tool").annotations.destructiveHint, true);
      const discover = fake.registered.get("discover_tools").callback;
      const result = await discover({ name: "todo_read" }, {});
      assert.deepEqual(result.structuredContent.tool.annotations, localRead);
    }
  }
});

test("querying expiry does not prune tasks and completion keeps the newest result on ties", async (t) => {
  const manager = new BackgroundCommandManager();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  // Start first so a stable sort by timestamp alone would evict this task on a tie.
  const { taskId } = await manager.start({
    userId: "owner", command: "echo ready", workdir: process.cwd(), timeoutMs: 10000, initialWaitMs: 0,
  });
  for (let i = 0; i < MAX_RETAINED_TERMINAL_TASKS; i++) {
    manager.tasks.set(String(i), { id: String(i), userId: "other", status: "completed", finishedEpochMs: now });
  }
  const poll = () => manager.poll({ userId: "owner", taskId, waitMs: 5000 });
  assert.equal((await poll()).status, "completed");
  assert.equal(manager.tasks.size, MAX_RETAINED_TERMINAL_TASKS);
  assert.equal((await poll()).taskId, taskId);
  assert.equal(manager.list("owner").length, 1);
  assert.equal(await manager.poll({ userId: "other", taskId }), null);
  now += TERMINAL_RETENTION_MS + 1;
  assert.equal(await poll(), null);
  assert.deepEqual(manager.list("owner"), []);
  assert.equal(manager.tasks.size, MAX_RETAINED_TERMINAL_TASKS);
});

test("compact tool profile defers specialized tools and invokes them via discover_tools + invoke_tool", async () => {
  const fake = createFakeServer();
  const { registrar, finalize } = createProfiledRegistrar(fake, "compact");

  registrar.registerTool("ping", { description: "Health check.", inputSchema: {} }, async () => ({
    content: [{ type: "text", text: "pong" }],
  }));

  let calledWith = null;
  registrar.registerTool(
    "windows_development",
    {
      description: "Owner-only Windows development adapter. Supports build and inspect.",
      inputSchema: {
        action: z.enum(["inspect", "build"]).describe("Action name."),
        target: z.string().min(1).describe("Target path."),
      },
    },
    async (args) => {
      calledWith = args;
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: args }) }] };
    },
  );

  const stats = finalize();
  assert.equal(stats.mode, "compact");
  assert.equal(fake.registered.has("ping"), true);
  assert.equal(fake.registered.has("windows_development"), false);
  assert.equal(fake.registered.has("discover_tools"), true);
  assert.equal(fake.registered.has("invoke_tool"), true);

  // Discover list
  const discover = fake.registered.get("discover_tools").callback;
  const listRes = await discover({ query: "windows" }, {});
  const listJson = JSON.parse(listRes.content[0].text);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.matchedCount, 1);
  assert.equal(listJson.tools[0].name, "windows_development");

  // Discover exact schema
  const schemaRes = await discover({ name: "windows_development" }, {});
  const schemaJson = JSON.parse(schemaRes.content[0].text);
  assert.equal(schemaJson.ok, true);
  assert.equal(schemaJson.tool.annotations.destructiveHint, true);
  assert.equal(schemaJson.tool.annotations.openWorldHint, true);
  assert.deepEqual(schemaJson.tool.inputSchema.properties.action.enum, ["inspect", "build"]);

  // Invoke with invalid args -> rejected cleanly by Zod
  const invoke = fake.registered.get("invoke_tool").callback;
  const badRes = await invoke({ name: "windows_development", arguments: { action: "invalid" } }, {});
  assert.equal(badRes.isError, true);

  // Invoke with valid args -> runs real callback
  const goodRes = await invoke(
    { name: "windows_development", arguments: { action: "inspect", target: "F:\\app" } },
    {},
  );
  assert.equal(goodRes.isError, undefined);
  assert.deepEqual(calledWith, { action: "inspect", target: "F:\\app" });
});

test("sanitizeTerminalOutput strips ANSI escape codes and collapses CR progress bars", () => {
  const raw = "\x1b[32mBuilding\x1b[0m\n10%\r50%\r100% done\r\n\x1b[1;34mOK\x1b[0m";
  assert.equal(sanitizeTerminalOutput(raw), "Building\n100% done\nOK");
});

test("loadLocalCliRegistry reads config/local-clis.json and formats concise hint", () => {
  const entries = loadLocalCliRegistry();
  assert.ok(entries.some((e) => e.name === "codex"));
  assert.ok(entries.some((e) => e.name === "dsh"));
  const hint = formatLocalCliHint(entries);
  assert.match(hint, /codex/);
  assert.match(hint, /dsh/);
});
