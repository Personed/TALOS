import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  MEMORY_COOLDOWN_MS,
  MEMORY_CRITICAL_MIN_BYTES,
  MEMORY_LOW_MIN_BYTES,
  MemoryPressureMonitor,
  memoryPressureLevel,
  parseLinuxMemory,
} from "../../runner/memory-pressure";
import { removeDirs, tempDir } from "./helpers";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const dirs: string[] = [];
const monitors: MemoryPressureMonitor[] = [];

afterEach(() => {
  for (const m of monitors.splice(0)) m.stop();
  removeDirs(dirs);
});

const meminfoText = (totalMib: number, availMib: number) =>
  `MemTotal:       ${totalMib * 1024} kB\nMemFree:        ${Math.floor(availMib * 512)} kB\nMemAvailable:   ${availMib * 1024} kB\n`;

const vmStatText = (freeMb: number, inactiveMb = 0, speculativeMb = 0) => {
  const page = 16384;
  const pages = (mb: number) => Math.floor((mb * MIB) / page);
  return [
    `Mach Virtual Memory Statistics: (page size of ${page} bytes)`,
    `Pages free:                             ${pages(freeMb)}.`,
    `Pages active:                           100000.`,
    `Pages inactive:                         ${pages(inactiveMb)}.`,
    `Pages speculative:                      ${pages(speculativeMb)}.`,
    "",
  ].join("\n");
};

test("thresholds scale with max(fixed floor, percentage of total RAM)", () => {
  // 4 GiB total: low floor = max(768 MiB, 491 MiB) = 768 MiB; critical = max(384 MiB, 245 MiB) = 384 MiB
  expect(memoryPressureLevel(800 * MIB, 4 * GIB)).toBe("ok");
  expect(memoryPressureLevel(MEMORY_LOW_MIN_BYTES - 1, 4 * GIB)).toBe("low");
  expect(memoryPressureLevel(MEMORY_CRITICAL_MIN_BYTES - 1, 4 * GIB)).toBe("critical");

  // 16 GiB total: low floor = 12% = 1966 MiB; critical floor = 6% = 983 MiB
  expect(memoryPressureLevel(2100 * MIB, 16 * GIB)).toBe("ok");
  expect(memoryPressureLevel(1800 * MIB, 16 * GIB)).toBe("low");
  expect(memoryPressureLevel(900 * MIB, 16 * GIB)).toBe("critical");
});

test("Linux sampler combines /proc/meminfo and agents.slice cgroup (saturated slice triggers critical while host is free)", async () => {
  const dir = tempDir("mem-linux-");
  dirs.push(dir);
  const meminfoFile = path.join(dir, "meminfo");
  const cgroupDir = path.join(dir, "agents.slice");
  mkdirSync(cgroupDir, { recursive: true });

  // Host has 12 GiB free of 16 GiB, Unlimited cgroup (`max`) -> ok
  writeFileSync(meminfoFile, meminfoText(16 * 1024, 12 * 1024));
  writeFileSync(path.join(cgroupDir, "memory.max"), "max\n");
  writeFileSync(path.join(cgroupDir, "memory.current"), String(3 * GIB));

  let lowCalls = 0;
  let criticalCalls = 0;
  const mon = new MemoryPressureMonitor({
    platform: "linux",
    meminfoFile,
    cgroupDir,
    onLow: async () => ++lowCalls,
    onCritical: async () => ++criticalCalls,
  });
  monitors.push(mon);

  expect(mon.effectiveMemAvailable()).toBe(12 * GIB);
  expect((await mon.sampleNow())?.level).toBe("ok");
  expect(lowCalls).toBe(0);
  expect(criticalCalls).toBe(0);

  // Numeric cgroup limit (4 GiB) with 3.85 GiB resident -> 153.6 MiB slice room -> critical despite 12 GiB host free!
  writeFileSync(path.join(cgroupDir, "memory.max"), `${4 * GIB}\n`);
  writeFileSync(path.join(cgroupDir, "memory.current"), `${Math.round(3.85 * GIB)}\n`);
  const crit = await mon.sampleNow();
  expect(crit?.level).toBe("critical");
  expect(crit?.totalBytes).toBe(4 * GIB);
  expect(crit?.availableBytes).toBeLessThan(200 * MIB);
  expect(criticalCalls).toBe(1);

  // Reclaimable file cache (`inactive_file` + `active_file / 2`) in memory.stat lifts effective slice headroom back to ok
  writeFileSync(
    path.join(cgroupDir, "memory.stat"),
    `anon ${1 * GIB}\ninactive_file ${2 * GIB}\nactive_file ${1 * GIB}\n`,
  );
  const recovered = await mon.sampleNow();
  expect(recovered?.level).toBe("ok");
  expect(recovered?.availableBytes).toBeGreaterThan(2 * GIB);

  // A small Docker image takes a fresh reading between turns, before the next five-second sample.
  writeFileSync(path.join(cgroupDir, "memory.max"), String(512 * MIB));
  writeFileSync(path.join(cgroupDir, "memory.stat"), "");
  writeFileSync(path.join(cgroupDir, "memory.current"), String(400 * MIB));
  expect(mon.effectiveMemAvailable(true)).toBe(112 * MIB);
  writeFileSync(path.join(cgroupDir, "memory.current"), String(80 * MIB));
  expect(mon.effectiveMemAvailable()).toBe(112 * MIB);
  expect(mon.effectiveMemAvailable(true)).toBe(432 * MIB);

  // Missing cgroup files fall back cleanly to /proc/meminfo
  expect(parseLinuxMemory(meminfoText(8 * 1024, 600), null)?.availableBytes).toBe(600 * MIB);
});

test("macOS async vm_stat populates O(1) cache without blocking; Windows stays a no-op; anti-storm cooldown suppresses empty retries", async () => {
  let clock = 10_000;
  let vmOut = vmStatText(500, 100, 0); // 600 MiB available on 8 GiB Mac -> low (< 983 MiB, >= 491 MiB)
  const lowFreed = 0;
  let critFreed = 0;
  let lowCalls = 0;
  let critCalls = 0;

  const mac = new MemoryPressureMonitor({
    platform: "darwin",
    totalMem: () => 8 * GIB,
    vmStat: async () => vmOut,
    now: () => clock,
    onLow: async () => {
      lowCalls++;
      return lowFreed;
    },
    onCritical: async () => {
      critCalls++;
      return critFreed;
    },
  });
  monitors.push(mac);

  // Before first async sample, macOS cache is null so admit() never blocks on a sync subprocess
  expect(mac.effectiveMemAvailable()).toBeNull();

  const s1 = await mac.sampleNow();
  expect(s1?.level).toBe("low");
  expect(mac.effectiveMemAvailable()).toBe(600 * MIB);
  expect(lowCalls).toBe(1);

  // Returned 0 freed -> anti-storm cooldown suppresses another onLow within 5s
  clock += MEMORY_COOLDOWN_MS - 1_000;
  await mac.sampleNow();
  expect(lowCalls).toBe(1);

  // Escalating to critical fires onCritical immediately even while low was cooling down
  vmOut = vmStatText(200, 50, 0); // 250 MiB < 491 MiB (6% of 8 GiB) -> critical
  const s2 = await mac.sampleNow();
  expect(s2?.level).toBe("critical");
  expect(critCalls).toBe(1);

  // Still 0 freed -> suppressed within 5s, runs again once cooldown expires
  clock += 1_000;
  await mac.sampleNow();
  expect(critCalls).toBe(1);
  clock += MEMORY_COOLDOWN_MS;
  critFreed = 2;
  await mac.sampleNow();
  expect(critCalls).toBe(2);

  // Windows is a clean no-op
  const win = new MemoryPressureMonitor({
    platform: "win32",
    onLow: async () => ++lowCalls,
    onCritical: async () => ++critCalls,
  });
  monitors.push(win);
  expect(win.effectiveMemAvailable()).toBeNull();
  expect(await win.sampleNow()).toBeNull();
  expect(win.level).toBe("ok");
});
