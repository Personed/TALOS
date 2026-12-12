import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RunnerFrame } from "@talos/adapters/machine-protocol";
import { BrainManager } from "../../runner/brain";
import { CodexThreads, handleCodexBrainTurn } from "../../runner/brain-codex";
import { CodexAppServers } from "../../runner/brain-codex-app";
import { routeWithPlan } from "../../runner/brain-route";
import type { McpTaskInfo } from "../../runner/mcp";
import { agentWorkspace } from "../../runner/paths";
import { endProcessGroupOnExit, GROUP_KILL_GRACE_MS, PROVIDER_PROCESS_GROUP } from "../../runner/process-group";
import { TaskManager } from "../../runner/tasks";
import { removeDirs, tempDir, waitFor } from "./helpers";

const posix = process.platform !== "win32";
const FAKE_CLAUDE = path.join(import.meta.dir, "fake-claude.mjs");
const FAKE_CODEX = path.join(import.meta.dir, "fake-codex-app.mjs");
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev" };
const SESSION = "0193aaaa-0000-7000-8000-000000000001";
const RUN = "0193bbbb-0000-7000-8000-000000000001";

const dirs: string[] = [];
const pids: number[] = [];
const closers: (() => void)[] = [];
const SAVED_CODEX_HOME = process.env.CODEX_HOME;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readSpawnedPids(file: string): { cliPid: number; mcpPid: number; devPid: number }[] {
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { cliPid: number; mcpPid: number; devPid: number });
  } catch {
    return [];
  }
}

function spawnedAt(file: string, index: number): { cliPid: number; mcpPid: number; devPid: number } {
  const entry = readSpawnedPids(file)[index];
  if (!entry) throw new Error(`missing spawned entry ${index}`);
  return entry;
}

afterEach(() => {
  delete process.env.FAKE_SPAWN_PIDS;
  delete process.env.FAKE_CODEX_LOG;
  delete process.env.FAKE_CLAUDE_LOG;
  if (SAVED_CODEX_HOME === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = SAVED_CODEX_HOME;
  for (const close of closers.splice(0)) close();
  for (const pid of pids.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  removeDirs(dirs);
});

test("PROVIDER_PROCESS_GROUP matches POSIX and endProcessGroupOnExit is a no-op on win32 or invalid pids", () => {
  expect(PROVIDER_PROCESS_GROUP).toBe(posix);
  expect(GROUP_KILL_GRACE_MS).toBe(2000);
  const fakeEmitter = new EventEmitter();
  const fake = Object.assign(fakeEmitter, {
    pid: 999_999,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcess;
  endProcessGroupOnExit(fake, { platform: "win32" });
  expect(fakeEmitter.listenerCount("exit")).toBe(0);

  const selfEmitter = new EventEmitter();
  const selfPid = Object.assign(selfEmitter, {
    pid: process.pid,
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcess;
  endProcessGroupOnExit(selfPid);
  expect(selfEmitter.listenerCount("exit")).toBe(0);
});

test.if(posix)(
  "endProcessGroupOnExit kills a SIGTERM-ignoring MCP child in the group while sparing a detached dev server",
  async () => {
    const dir = tempDir("pg-unit-");
    dirs.push(dir);
    const pidsFile = path.join(dir, "pids.jsonl");
    const leaderFile = path.join(dir, "leader.mjs");
    writeFileSync(
      leaderFile,
      `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const start = (code, detached) => new Promise((r) => {
        const c = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"], detached });
        c.stdout.once("data", () => { c.stdout.destroy(); c.unref(); r(c.pid); });
      });
      const [mcpPid, devPid] = await Promise.all([
        start('process.on("SIGTERM", () => {}); process.stdout.write("ok"); setInterval(() => {}, 10000);', false),
        start('process.stdout.write("ok"); setInterval(() => {}, 10000);', true),
      ]);
      writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ cliPid: process.pid, mcpPid, devPid }));
      process.exit(0);
    `,
    );
    const child = spawn(process.execPath, [leaderFile], {
      stdio: "ignore",
      detached: true,
    });
    endProcessGroupOnExit(child, { graceMs: 120 });
    await waitFor(() => readSpawnedPids(pidsFile).length === 1);
    const spawned = spawnedAt(pidsFile, 0);
    pids.push(spawned.mcpPid, spawned.devPid);

    await waitFor(() => !isAlive(spawned.mcpPid), 2000);
    expect(isAlive(spawned.devPid)).toBe(true);
  },
);

test.if(posix)(
  "BrainManager (Claude Code): idle close and mid-turn crash kill stubborn MCP children in ≤2.5 s and preserve detached dev servers",
  async () => {
    const root = tempDir("pg-claude-");
    dirs.push(root);
    const ws = path.join(root, "ws");
    const home = path.join(root, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(home, { recursive: true });
    const pidsFile = path.join(root, "pids.jsonl");
    process.env.FAKE_SPAWN_PIDS = pidsFile;

    const brains = new BrainManager({
      root: path.join(home, "brains"),
      claudeCommand: [process.execPath, FAKE_CLAUDE],
      idleMs: 60,
      accounts: { accountDir: () => null },
    });
    closers.push(() => brains.close());

    const folder = await agentWorkspace(ws, AGENT);
    const final = await brains.turn(
      {
        runId: RUN,
        kind: "claude_code",
        session: { id: SESSION, resume: false },
        cwd: "",
        system: "You are dev.",
        prompt: "hello",
        mcp: { token: "agr_testtoken123456789012" },
      },
      { agent: AGENT, folder, emit: () => {} },
    );
    expect(final.type).toBe("done");
    const first = spawnedAt(pidsFile, 0);
    expect(first).toBeDefined();
    pids.push(first.mcpPid, first.devPid);
    expect(isAlive(first.mcpPid)).toBe(true);
    expect(isAlive(first.devPid)).toBe(true);

    // Wait for idle close (60 ms) + SIGKILL escalation (2 s)
    await waitFor(() => brains.size === 0, 2000);
    const closedAt = Date.now();
    await waitFor(() => !isAlive(first.mcpPid), 2600);
    expect(Date.now() - closedAt).toBeLessThanOrEqual(2500);
    expect(isAlive(first.devPid)).toBe(true);

    // Mid-turn crash ("CRASH" exits non-zero, then retries one-shot and finishes)
    process.env.FAKE_CLAUDE_LOG = path.join(root, "claude.log");
    const crashFinal = await brains.turn(
      {
        runId: "0193bbbb-0000-7000-8000-000000000002",
        kind: "claude_code",
        session: { id: "0193aaaa-0000-7000-8000-000000000002", resume: false },
        cwd: "",
        system: "You are dev.",
        prompt: "CRASH",
        mcp: { token: "agr_testtoken123456789012" },
      },
      { agent: AGENT, folder, emit: () => {} },
    );
    expect(crashFinal.type).toBe("done");
    const all = readSpawnedPids(pidsFile);
    expect(all.length).toBeGreaterThanOrEqual(3);
    for (const entry of all.slice(1)) pids.push(entry.mcpPid, entry.devPid);
    await waitFor(() => all.slice(1).every((e) => !isAlive(e.mcpPid)), 2600);
    for (const entry of all.slice(1)) expect(isAlive(entry.devPid)).toBe(true);
  },
);

test.if(posix)(
  "CodexAppServers and codex exec: closing or finishing reaps stubborn MCP children in ≤2.5 s and preserves detached dev servers",
  async () => {
    const root = tempDir("pg-codex-");
    dirs.push(root);
    const ws = path.join(root, "ws");
    const home = path.join(root, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(home, { recursive: true });
    process.env.CODEX_HOME = path.join(root, "codex-home");
    const bin = path.join(root, "codex");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`);
    chmodSync(bin, 0o755);
    const pidsFile = path.join(root, "pids.jsonl");
    process.env.FAKE_SPAWN_PIDS = pidsFile;

    const runs = new Map<string, McpTaskInfo>();
    const app = new CodexAppServers({ runs, idleMs: 60, deltaMs: 5 });
    closers.push(() => app.close());

    const folder = await agentWorkspace(ws, AGENT);
    const events: unknown[] = [];
    await handleCodexBrainTurn(
      {
        folder,
        exec: true,
        runnerHome: home,
        bin,
        codexVersion: () => "codex-cli 0.163.0",
        threads: new CodexThreads(path.join(home, "threads.json")),
        app,
      },
      {
        runId: RUN,
        kind: "codex",
        session: { id: SESSION, resume: false },
        prompt: "hi",
        system: "sys",
        mcp: { token: "tok" },
        agent: AGENT,
      },
      { signal: new AbortController().signal, emit: (e) => events.push(e) },
    );
    expect(events.some((e) => (e as { type?: string }).type === "done")).toBe(true);
    const first = spawnedAt(pidsFile, 0);
    pids.push(first.mcpPid, first.devPid);
    expect(isAlive(first.mcpPid)).toBe(true);

    await waitFor(() => app.size === 0, 2000);
    const closedAt = Date.now();
    await waitFor(() => !isAlive(first.mcpPid), 2600);
    expect(Date.now() - closedAt).toBeLessThanOrEqual(2500);
    expect(isAlive(first.devPid)).toBe(true);

    // One-shot `codex exec` (older CLI version) also cleans up its process group on exit
    const execEvents: unknown[] = [];
    await handleCodexBrainTurn(
      {
        folder,
        exec: true,
        runnerHome: home,
        bin,
        codexVersion: () => "codex-cli 0.100.0",
        threads: new CodexThreads(path.join(home, "threads-exec.json")),
      },
      {
        runId: "0193bbbb-0000-7000-8000-000000000002",
        kind: "codex",
        session: { id: "0193aaaa-0000-7000-8000-000000000002", resume: false },
        prompt: "hi exec",
        system: "sys",
        mcp: { token: "tok" },
        agent: AGENT,
      },
      { signal: new AbortController().signal, emit: (e) => execEvents.push(e) },
    );
    expect(execEvents.some((e) => (e as { type?: string }).type === "done")).toBe(true);
    const second = spawnedAt(pidsFile, 1);
    pids.push(second.mcpPid, second.devPid);
    await waitFor(() => !isAlive(second.mcpPid), 2600);
    expect(isAlive(second.devPid)).toBe(true);
  },
);

test.if(posix)(
  "brain.route and TaskManager (claude vs shell) clean CLI process groups without touching shell servers",
  async () => {
    const root = tempDir("pg-tasks-");
    dirs.push(root);
    const ws = path.join(root, "ws");
    const home = path.join(root, "home");
    const acct = path.join(root, "acct");
    mkdirSync(ws, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(acct, { recursive: true });
    writeFileSync(path.join(acct, ".credentials.json"), "{}");
    const pidsFile = path.join(root, "pids.jsonl");
    process.env.FAKE_SPAWN_PIDS = pidsFile;

    // 1. brain.route
    const routeReply = await routeWithPlan(
      {
        kind: "claude_code",
        account: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0001",
        system: "Route messages.",
        prompt: "hello",
        schema: {
          type: "object",
          properties: {
            needs_agent: { type: "number" },
            scores: {
              type: "array",
              items: {
                type: "object",
                properties: { handle: { type: "string", enum: ["dev"] }, score: { type: "number" } },
              },
            },
            reason: { type: "string" },
          },
        },
      },
      {
        accounts: {
          accountDir: () => acct,
        },
        claudeCommand: [process.execPath, FAKE_CLAUDE],
        tmpDir: root,
      },
    );
    expect("json" in routeReply && (routeReply.json as { scores?: { handle: string }[] }).scores?.[0]?.handle).toBe(
      "dev",
    );
    const routeSpawn = spawnedAt(pidsFile, 0);
    pids.push(routeSpawn.mcpPid, routeSpawn.devPid);
    await waitFor(() => !isAlive(routeSpawn.mcpPid), 2600);
    expect(isAlive(routeSpawn.devPid)).toBe(true);

    // 2. TaskManager with executor: "claude" cleans group, while executor: "shell" leaves background process untouched
    const claudeBin = path.join(root, "claude");
    writeFileSync(claudeBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${root}:${savedPath ?? ""}`;
    const frames: RunnerFrame[] = [];
    const claudeHome = path.join(root, "claude-home");
    mkdirSync(claudeHome, { recursive: true });
    writeFileSync(path.join(claudeHome, ".credentials.json"), "{}");
    const savedHome = process.env.HOME;
    process.env.HOME = root;
    mkdirSync(path.join(root, ".claude"), { recursive: true });
    writeFileSync(path.join(root, ".claude", ".credentials.json"), "{}");
    const tasks = new TaskManager({
      root: path.join(home, "tasks"),
      workspaceReal: ws,
      agentFolder: (agent) => agentWorkspace(ws, agent),
      watchMs: 20,
      eventEveryMs: 0,
      claudeHome,
      caffeinate: false,
    });
    closers.push(() => {
      process.env.PATH = savedPath;
      process.env.HOME = savedHome;
      tasks.close();
    });
    await tasks.init();
    tasks.attach((f) => frames.push(f));

    await tasks.start(AGENT, {
      taskId: "0193cccc-0000-7000-8000-000000000001",
      executor: "claude",
      prompt: "quick task",
    });
    await waitFor(
      () => frames.some((f) => f.type === "task.done" && f.taskId === "0193cccc-0000-7000-8000-000000000001"),
      6000,
    );
    const taskSpawn = spawnedAt(pidsFile, 1);
    pids.push(taskSpawn.mcpPid, taskSpawn.devPid);
    // The leader is done when its frame arrives; a stubborn child can still be inside the group-kill grace period.
    await waitFor(() => !isAlive(taskSpawn.mcpPid), 2600);
    expect(isAlive(taskSpawn.devPid)).toBe(true);

    const shellPidFile = path.join(root, "shell.pid");
    await tasks.start(AGENT, {
      taskId: "0193cccc-0000-7000-8000-000000000002",
      executor: "shell",
      command: `"${process.execPath}" -e 'import("node:fs").then(fs => { fs.writeFileSync(${JSON.stringify(shellPidFile)}, String(process.pid)); }); setInterval(() => {}, 10000);' </dev/null >/dev/null 2>&1 &`,
    });
    await waitFor(
      () => frames.some((f) => f.type === "task.done" && f.taskId === "0193cccc-0000-7000-8000-000000000002"),
      4000,
    );
    await waitFor(() => {
      try {
        return Number(readFileSync(shellPidFile, "utf8")) > 1;
      } catch {
        return false;
      }
    });
    const shellBgPid = Number(readFileSync(shellPidFile, "utf8"));
    pids.push(shellBgPid);
    expect(isAlive(shellBgPid)).toBe(true);
  },
);
