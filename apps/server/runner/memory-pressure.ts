import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { meminfoBytes, vmStatAvailable } from "@talos/adapters/host-stats";
import { AGENTS_CGROUP } from "./service";
import { execFile } from "./spawn";

/**
 * Proactive host and `agents.slice` memory-pressure sampler (`docs/adr/doug-0095-idle-cli-sessions-and-process-cleanup.md` §4).
 *
 * - Linux: reads `/proc/meminfo` (`MemTotal`, `MemAvailable`) and combines with `/sys/fs/cgroup/agents.slice`
 *   (`memory.max`, `memory.current`, `memory.stat` reclaimable file cache) via `min(host, slice)` when `memory.max` is numeric.
 * - macOS: samples `vm_stat` asynchronously (`vmStatAvailable`) and caches the result so `RequestRunner.admit()` can read
 *   available bytes synchronously in O(1) without blocking the event loop.
 * - Windows / unsupported platforms: returns `null` (`level = "ok"`).
 */

const MIB = 1024 * 1024;
export const MEMORY_POLL_MS = 5_000;
export const MEMORY_COOLDOWN_MS = 5_000;
export const MEMORY_LOW_MIN_BYTES = 768 * MIB;
export const MEMORY_LOW_RATIO = 0.12;
export const MEMORY_CRITICAL_MIN_BYTES = 384 * MIB;
export const MEMORY_CRITICAL_RATIO = 0.06;
const VM_STAT_TIMEOUT_MS = 2_000;

export type MemoryPressureLevel = "ok" | "low" | "critical";

export interface MemorySample {
  availableBytes: number;
  totalBytes: number;
  level: MemoryPressureLevel;
}

export function memoryPressureLevel(availableBytes: number, totalBytes: number): MemoryPressureLevel {
  const criticalFloor = Math.max(MEMORY_CRITICAL_MIN_BYTES, Math.round(totalBytes * MEMORY_CRITICAL_RATIO));
  const lowFloor = Math.max(MEMORY_LOW_MIN_BYTES, Math.round(totalBytes * MEMORY_LOW_RATIO));
  if (availableBytes < criticalFloor) return "critical";
  if (availableBytes < lowFloor) return "low";
  return "ok";
}

export function parseLinuxMemory(
  meminfo: string,
  cgroup?: { max?: string | null; current?: string | null; stat?: string | null } | null,
): { availableBytes: number; totalBytes: number } | null {
  const hostTotal = meminfoBytes(meminfo, "MemTotal");
  const hostAvail = meminfoBytes(meminfo, "MemAvailable");
  if (hostTotal === null || hostTotal <= 0 || hostAvail === null || hostAvail < 0) return null;

  const maxRaw = cgroup?.max?.trim() ?? "";
  const curRaw = cgroup?.current?.trim() ?? "";
  if (maxRaw && !/^max$/i.test(maxRaw) && /^\d+$/.test(maxRaw) && curRaw && /^\d+$/.test(curRaw)) {
    const sliceMax = Number(maxRaw);
    const sliceCur = Number(curRaw);
    if (Number.isFinite(sliceMax) && sliceMax > 0 && Number.isFinite(sliceCur) && sliceCur >= 0) {
      const statValue = (key: string) => {
        const m = cgroup?.stat ? new RegExp(`^${key}\\s+(\\d+)\\s*$`, "m").exec(cgroup.stat) : null;
        return m ? Number(m[1]) : 0;
      };
      const reclaimable = statValue("inactive_file") + Math.floor(statValue("active_file") / 2);
      const used = Math.max(0, sliceCur - reclaimable);
      const sliceAvail = Math.max(0, sliceMax - used);
      return {
        totalBytes: Math.min(hostTotal, sliceMax),
        availableBytes: Math.min(hostAvail, sliceAvail),
      };
    }
  }

  return { totalBytes: hostTotal, availableBytes: hostAvail };
}

function readVmStat(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("vm_stat", [], { timeout: VM_STAT_TIMEOUT_MS }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

const readTextAsync = (file: string): Promise<string | null> => readFile(file, "utf8").catch(() => null);
const readTextSync = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export interface MemoryPressureOptions {
  platform?: NodeJS.Platform;
  pollMs?: number;
  cooldownMs?: number;
  meminfoFile?: string;
  cgroupDir?: string;
  vmStat?: () => Promise<string | null>;
  totalMem?: () => number;
  now?: () => number;
  onLow?: () => Promise<number>;
  onCritical?: () => Promise<number>;
  log?: (line: string) => void;
}

export class MemoryPressureMonitor {
  private readonly platform: NodeJS.Platform;
  private readonly pollMs: number;
  private readonly cooldownMs: number;
  private readonly meminfoFile: string;
  private readonly cgroupDir: string;
  private readonly log: (line: string) => void;
  private current: MemorySample | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;
  private sampling = false;
  private lastEmptyLowAt: number | null = null;
  private lastEmptyCriticalAt: number | null = null;

  constructor(private readonly opts: MemoryPressureOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.pollMs = opts.pollMs ?? MEMORY_POLL_MS;
    this.cooldownMs = opts.cooldownMs ?? MEMORY_COOLDOWN_MS;
    this.meminfoFile = opts.meminfoFile ?? "/proc/meminfo";
    this.cgroupDir = opts.cgroupDir ?? AGENTS_CGROUP;
    this.log = opts.log ?? (() => {});
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.platform !== "linux" && this.platform !== "darwin") return;
    void this.sampleNow();
    this.timer = setInterval(() => void this.sampleNow(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get sample(): MemorySample | null {
    return this.current;
  }

  get level(): MemoryPressureLevel {
    return this.current?.level ?? "ok";
  }

  /** On a small Linux computer recheck the cgroup between turns, even if the last sample still includes the last CLI. */
  effectiveMemAvailable(fresh = false): number | null {
    if (this.current !== null && (!fresh || this.platform !== "linux")) return this.current.availableBytes;
    if (this.platform !== "linux") return null;
    const meminfo = readTextSync(this.meminfoFile);
    if (!meminfo) return null;
    const parsed = parseLinuxMemory(meminfo, {
      max: readTextSync(path.join(this.cgroupDir, "memory.max")),
      current: readTextSync(path.join(this.cgroupDir, "memory.current")),
      stat: readTextSync(path.join(this.cgroupDir, "memory.stat")),
    });
    if (!parsed) return null;
    this.current = { ...parsed, level: memoryPressureLevel(parsed.availableBytes, parsed.totalBytes) };
    return parsed.availableBytes;
  }

  private async readRaw(): Promise<{ availableBytes: number; totalBytes: number } | null> {
    if (this.platform === "linux") {
      const [meminfo, max, current, stat] = await Promise.all([
        readTextAsync(this.meminfoFile),
        readTextAsync(path.join(this.cgroupDir, "memory.max")),
        readTextAsync(path.join(this.cgroupDir, "memory.current")),
        readTextAsync(path.join(this.cgroupDir, "memory.stat")),
      ]);
      return meminfo ? parseLinuxMemory(meminfo, { max, current, stat }) : null;
    }
    if (this.platform === "darwin") {
      const totalBytes = (this.opts.totalMem ?? os.totalmem)();
      if (!(totalBytes > 0)) return null;
      const out = await (this.opts.vmStat ?? readVmStat)();
      const availableBytes = out ? vmStatAvailable(out) : null;
      return availableBytes !== null && availableBytes >= 0 ? { availableBytes, totalBytes } : null;
    }
    return null;
  }

  async sampleNow(): Promise<MemorySample | null> {
    if (this.stopped || this.sampling) return this.current;
    this.sampling = true;
    try {
      const raw = await this.readRaw();
      if (!raw) return this.current;
      const level = memoryPressureLevel(raw.availableBytes, raw.totalBytes);
      const sample: MemorySample = { ...raw, level };
      this.current = sample;
      if (this.stopped) return sample;

      const now = this.now();
      if (level === "ok") {
        this.lastEmptyLowAt = null;
        this.lastEmptyCriticalAt = null;
        return sample;
      }
      if (level === "low") {
        this.lastEmptyCriticalAt = null;
        if (this.opts.onLow && (this.lastEmptyLowAt === null || now - this.lastEmptyLowAt >= this.cooldownMs)) {
          const freed = await this.opts.onLow().catch(() => 0);
          if (freed > 0) {
            this.lastEmptyLowAt = null;
            this.log(
              `memory low (${Math.round(sample.availableBytes / MIB)} MiB free): released ${freed} quiet session(s)`,
            );
          } else {
            this.lastEmptyLowAt = this.now();
          }
        }
        return sample;
      }
      if (
        this.opts.onCritical &&
        (this.lastEmptyCriticalAt === null || now - this.lastEmptyCriticalAt >= this.cooldownMs)
      ) {
        const freed = await this.opts.onCritical().catch(() => 0);
        if (freed > 0) {
          this.lastEmptyCriticalAt = null;
          this.log(
            `memory critical (${Math.round(sample.availableBytes / MIB)} MiB free): released ${freed} idle resource(s)`,
          );
        } else {
          this.lastEmptyCriticalAt = this.now();
        }
      }
      return sample;
    } finally {
      this.sampling = false;
    }
  }
}
