import { existsSync } from "node:fs";
import { join } from "node:path";
import { BackgroundCommandManager } from "./commandRunner.js";
import { HEARTBEAT, save, type CommandRecord } from "./commandJournal.js";

// Receive the authorized invocation once. Never execute a command read back from disk.
const dir = process.argv[2];
const state = await new Promise<CommandRecord>((accept) => {
  process.once("message", msg => accept(msg as CommandRecord));
});
state.workerPid = process.pid;
state.heartbeat = Date.now();
if (existsSync(join(dir, "stop"))) {
  save(dir, "state", { ...state, status: "stopped", killed: true, finishedAt: new Date().toISOString() });
  process.exit(0);
}
save(dir, "state", state);
// The command may keep running if the caller disconnects after delivery.
process.send?.("ready", () => { if (process.connected) process.disconnect(); });
const runner = new BackgroundCommandManager();
const start = await runner.start({
  userId: state.userId, command: state.command, workdir: state.workdir,
  timeoutMs: state.timeoutMs, initialWaitMs: 0, env: process.env,
});
const key = { taskId: start.taskId, userId: state.userId };
let lastOut = 0;
let lastErr = 0;
let first = true;
for (;;) {
  const snap = existsSync(join(dir, "stop"))
    ? await runner.stop(key)
    : await runner.poll({ ...key, waitMs: first ? 0 : 300, stdoutCursor: lastOut, stderrCursor: lastErr });
  if (!snap) throw new Error("Command state unavailable");
  const changed = snap.stdoutCursor !== lastOut || snap.stderrCursor !== lastErr;
  const finished = snap.status !== "running";
  if (!first && !changed && !finished && Date.now() - state.heartbeat < HEARTBEAT) continue;
  try {
    if (changed) save(dir, "output", runner.output(key.taskId));
    Object.assign(state, {
      status: snap.status, pid: snap.pid, exitCode: snap.exitCode, elapsedMs: snap.elapsedMs,
      killed: snap.killed, timedOut: snap.timedOut, truncated: snap.truncated,
      startedAt: snap.startedAt, finishedAt: snap.finishedAt, heartbeat: Date.now(),
    });
    save(dir, "state", state);
    lastOut = snap.stdoutCursor;
    lastErr = snap.stderrCursor;
    first = false;
  } catch (err) {
    // Do not leave an unlimited, unmanageable command behind after a journal failure.
    await runner.shutdownAll();
    throw err;
  }
  if (finished) break;
}
