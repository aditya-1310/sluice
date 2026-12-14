import { execFileSync } from "node:child_process";
import os from "node:os";

/** What a reader needs to judge or repeat a benchmark run. Stored inside every result file. */
export interface EnvInfo {
  nodeVersion: string;
  v8Version: string;
  platform: string;
  arch: string;
  kernel: string;
  cpuModel: string;
  /** Logical CPUs in the machine. */
  cpuCount: number;
  /** CPUs this process may run on. Lower than cpuCount when the run was pinned with taskset. */
  cpusAllowed: number;
  memTotalMb: number;
  /** Full commit hash of the code that ran, or "unknown" outside a git checkout. */
  commit: string;
  /** True when the working tree had uncommitted changes, which makes the run unrepeatable. */
  dirty: boolean;
}

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return undefined;
  }
}

export function captureEnv(): EnvInfo {
  const head = git(["rev-parse", "HEAD"]);
  const inRepo = head !== undefined && /^[0-9a-f]{40}$/.test(head);
  return {
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    cpuModel: os.cpus()[0]?.model.trim() || "unknown",
    cpuCount: os.cpus().length,
    cpusAllowed: os.availableParallelism(),
    memTotalMb: Math.round(os.totalmem() / 2 ** 20),
    commit: inRepo ? head : "unknown",
    // Result files are output, not code: writing them must not mark the run as dirty.
    dirty: inRepo && git(["status", "--porcelain", "--", ":(top)", ":(top,exclude)results"]) !== "",
  };
}
