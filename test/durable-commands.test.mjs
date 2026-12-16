import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableCommandManager } from "../dist/tools/durableCommands.js";
import { readState, save } from "../dist/tools/commandJournal.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "winmcp-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
const userId = "shared-owner";
const base = { userId, workdir: tmpdir(), initialWaitMs: 0, timeoutMs: 0 };

test("an independent worker survives its launching process and retains incremental output", async t => {
  const root = fixture(t);
  // Only the replacement manager can release the command after observing its first output.
  writeFileSync(join(root, "job.cjs"), `
    console.log('first');
    const deadline = setTimeout(() => process.exit(1), 60000);
    const timer = setInterval(() => {
      if (!require('node:fs').existsSync('resume')) return;
      clearInterval(timer);
      clearTimeout(deadline);
      console.log('second');
      console.error('done');
    }, 100);
  `);
  const command = "node job.cjs";
  const launch = `
    import { DurableCommandManager } from "./dist/tools/durableCommands.js";
    const m = new DurableCommandManager(${JSON.stringify(root)});
    const snap = await m.start(${JSON.stringify({...base,command,workdir:root})});
    console.log(JSON.stringify(snap));
  `;
  const s = JSON.parse(execFileSync(process.execPath, ["--input-type=module","-e",launch], {
    encoding:"utf8", timeout:25000, windowsHide:true,
  }));
  assert.equal(s.status, "running");
  const m = new DurableCommandManager(root);
  const key = { userId, taskId:s.taskId };
  assert.equal(m.list(userId)[0].taskId, s.taskId);
  assert.equal(await m.poll({...key,userId:"other"}), null);
  assert.equal(await m.stop({...key,userId:"other"}), null);
  const until = performance.now() + 25000;
  let first = s;
  while (!first.stdout && first.status === "running" && performance.now() < until) {
    first = await m.poll({...key,waitMs:250});
  }
  assert.equal(first.status, "running");
  assert.equal(first.stdout, "first\n");
  writeFileSync(join(root, "resume"), "");
  const result = await m.poll({...key,stdoutCursor:first.stdoutCursor,waitMs:25000});
  assert.equal(result.status, "completed");
  assert.equal(result.stdout, "second\n");
  assert.equal(result.stderr, "done\n");
  const recovered = await new DurableCommandManager(root).poll(key);
  assert.equal(recovered.stdout, "first\nsecond\n");
  assert.equal(readState(join(root,s.taskId)).timeoutMs, 0);
});

test("a replacement server can stop a long task and disconnect does not cancel execution", async t => {
  const root = fixture(t);
  const s = await new DurableCommandManager(root).start({...base,
    command:'node -e "setTimeout(()=>{},20000)"', timeoutMs: 9*3600000,
    signal:AbortSignal.abort(), initialWaitMs:5000 });
  const m = new DurableCommandManager(root);
  assert.equal(readState(join(root,s.taskId)).timeoutMs, 9*3600000);
  assert.equal(s.status, "running");
  const stopped = await m.stop({userId,taskId:s.taskId});
  assert.equal(stopped.status, "stopped", JSON.stringify(readState(join(root, s.taskId))));
  const live = await m.start({...base, command:'node -e "setTimeout(()=>{},45000)"',initialWaitMs:800});
  assert.ok(live.pid);
  const adopted = new DurableCommandManager(root);
  const result = await adopted.stop({userId,taskId:live.taskId});
  assert.equal(result.status, "stopped", JSON.stringify(readState(join(root, live.taskId))));
  assert.equal(result.killed, true);
});

test("deadline, expiry, and interrupted workers remain distinct", async t => {
  const root = fixture(t);
  const m = new DurableCommandManager(root);
  const s = await m.start({...base,command:'node -e "setTimeout(()=>{},15000)"',timeoutMs:550,initialWaitMs:8000});
  assert.equal(s.status,"timed_out");
  assert.equal(s.timedOut,true);
  const dir = join(root,s.taskId);
  const record = readState(dir);
  save(dir,"state",{...record, status:"running", finishedAt:null, workerPid:null, heartbeat:Date.now()-60000});
  const next = new DurableCommandManager(root);
  assert.equal(next.list(userId)[0].status,"interrupted");
  save(dir,"state",{...record, finishedAt:new Date(Date.now()-31*86400000).toISOString()});
  assert.deepEqual(next.list(userId),[]);
  assert.ok(existsSync(dir));
  next.cleanup();
  assert.ok(!existsSync(dir));
});
