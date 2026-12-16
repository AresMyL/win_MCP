import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandTaskSummary } from "./commandRunner.js";

export interface CommandRecord extends CommandTaskSummary {
  userId: string;
  heartbeat: number;
  workerPid: number | null;
  timeoutMs: number;
  killed: boolean;
  timedOut: boolean;
  truncated: boolean;
}

export interface Output {
  stdout: string;
  stderr: string;
  stdoutOffset: number;
  stderrOffset: number;
}

export const HEARTBEAT = 2_000;
export const STALE_AFTER = 30_000;
export const emptyOutput: Output = { stdout: "", stderr: "", stdoutOffset: 0, stderrOffset: 0 };

export function save(dir: string, name: "state" | "output", data: CommandRecord | Output): void {
  const file = join(dir, name + ".json");
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}

export function readState(dir: string): CommandRecord {
  return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
}
