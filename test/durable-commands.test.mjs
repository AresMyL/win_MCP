import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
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
  const command = "node -e \"console.log('first');setTimeout(()=>{console.log('second');console.error('done')},1800)\"";
  const launch = `
    import { DurableCommandManager } from "./dist/tools/durableCommands.js";
    const m = new DurableCommandManager(${JSON.stringify(root)});
    const snap = await m.start(${JSON.stringify({...base,command,initialWaitMs:650})});
    console.log(JSON.stringify(snap));
  `;
  const s = JSON.parse(execFileSync(process.execPath, ["--input-type=module","-e",launch], {
    encoding:"utf8", timeout:10000, windowsHide:true,
  }));
  assert.equal(s.status, "running");
  const m = new DurableCommandManager(root);
  const key = { userId, taskId:s.taskId };
  assert.equal(m.list(userId)[0].taskId, s.taskId);
  assert.equal(await m.poll({...key,userId:"other"}), null);
  assert.equal(await m.stop({...key,userId:"other"}), null);
  const result = await m.poll({...key,stdoutCursor:s.stdoutCursor,waitMs:8000});
  assert.equal(result.status, "completed");
  assert.equal(s.stdout + result.stdout, "first\nsecond\n");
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
  const live = await m.start({...base, command:'node -e "setTimeout(()=>{},20000)"',initialWaitMs:800});
  assert.ok(live.pid);
  const adopted = new DurableCommandManager(root);
  assert.equal((await adopted.stop({userId,taskId:live.taskId})).status, "stopped");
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
