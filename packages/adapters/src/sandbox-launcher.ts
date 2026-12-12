import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * A workspace's computer on this server's own host (`MACHINE_PROVISIONING=server`, docs/adr/doug-0068-agent-as-cli-session.md,
 * addendum 2026-11-27): the same runner people install, the same protocol, started by the server with the workspace's
 * single-use code. Each workspace has its own folder (its runner's home and its agents' folders); the runner gives each
 * agent its own folder and, when it runs as root on Linux, its own OS user (system mode, ADR 0059), and kills a
 * turn's whole process group when it ends.
 */
export interface SandboxLauncher {
  /** Pairs a workspace's runner with `enrollCode` and keeps it running; again for the same workspace: started again. */
  launch(input: { orgId: string; enrollCode: string }): Promise<void>;
  /** Starts a workspace's already paired runner; already running: nothing. */
  start(orgId: string): Promise<void>;
  /** Asks the workspace's runner to stop; not running: nothing. */
  stop(orgId: string): void;
  /** Whether the workspace's runner is running now (started and not exited, nor asked to stop) or being paired. */
  running(orgId: string): boolean;
  /** Stops every runner it started (the server is stopping). */
  stopAll(): void;
}

/** A started process: when it ends, and how to stop it. */
export interface SandboxProcess {
  exited: Promise<number>;
  kill(): void;
}

const bunSpawn = (argv: string[], env: Record<string, string | undefined>): SandboxProcess =>
  Bun.spawn(argv, { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });

// A sandboxed runner is a way into workspace work, not into the server itself: it inherits the host settings it needs
// (path, locale, proxies, certificates, display), never the server's whole environment (`TALOS_SECRET`, database and
// provider keys, operator tokens…). The runner passes this environment on to some of the tools it starts.
const SANDBOX_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "BUN_INSTALL",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "DISPLAY",
  "XAUTHORITY",
]);
const SANDBOX_PROXY = /^(?:https?|all|no)_proxy$/i;

/** The small environment a server-hosted runner may see. `home` is only its fallback home, never a server secret. */
export function sandboxRunnerEnv(base: NodeJS.ProcessEnv, home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (SANDBOX_ENV_KEYS.has(key) || key.startsWith("LC_") || SANDBOX_PROXY.test(key)) env[key] = value;
  }
  env.HOME ??= home;
  env.AGENTES_RUNNER_HOME = home;
  return env;
}

export interface ProcessSandboxOptions {
  /** One folder per workspace under it. */
  root: string;
  /** The server the runners connect to (loopback where the server bind allows it, else `PUBLIC_URL`). */
  serverUrl: string;
  /** The runner command (`SERVER_SANDBOX_RUNNER`), argv[0] and fixed args. */
  command: string[];
  /** Tests: how a process starts (default `Bun.spawn`). */
  spawn?: (argv: string[], env: Record<string, string | undefined>) => SandboxProcess;
  log?: (line: string) => void;
}

const SAFE_ORG = /^[0-9a-f-]{36}$/i;

/** The runner's home and its agents' folder for one workspace. */
export const sandboxPaths = (root: string, orgId: string) => {
  const dir = path.join(root, orgId);
  return { dir, home: path.join(dir, "runner"), workspace: path.join(dir, "agents"), enroll: path.join(dir, "enroll") };
};

export function createProcessSandboxLauncher(opts: ProcessSandboxOptions): SandboxLauncher {
  const run = opts.spawn ?? bunSpawn;
  const live = new Map<string, SandboxProcess>();
  const stopping = new Map<string, Promise<number>>();
  const starting = new Map<string, Promise<void>>();
  const pairing = new Set<string>();
  const log = opts.log ?? (() => {});
  const [bin = "agentes-runner", ...fixed] = opts.command;
  const step = (args: string[], home: string) =>
    run([bin, ...fixed, ...args, "--home", home], sandboxRunnerEnv(process.env, home));
  const checkOrg = (orgId: string) => {
    if (!SAFE_ORG.test(orgId)) throw new Error("not a workspace id");
  };
  const stopRunner = (orgId: string) => {
    const child = live.get(orgId);
    if (!child) return;
    live.delete(orgId);
    const exited = child.exited.catch(() => 0);
    stopping.set(orgId, exited);
    void exited.finally(() => {
      if (stopping.get(orgId) === exited) stopping.delete(orgId);
    });
    child.kill();
  };
  const startRunner = (orgId: string): Promise<void> => {
    const already = starting.get(orgId);
    if (already) return already;
    const work = (async () => {
      checkOrg(orgId);
      await stopping.get(orgId);
      if (live.has(orgId)) return;
      const p = sandboxPaths(opts.root, orgId);
      for (const d of [p.dir, p.home, p.workspace]) mkdirSync(d, { recursive: true, mode: 0o700 });
      const runner = step(["start"], p.home);
      live.set(orgId, runner);
      void runner.exited.then((code) => {
        if (live.get(orgId) === runner) live.delete(orgId);
        log(`sandbox ${orgId.slice(0, 8)}: runner exited (${code})`);
      });
    })();
    starting.set(orgId, work);
    return work.finally(() => {
      if (starting.get(orgId) === work) starting.delete(orgId);
    });
  };
  return {
    async launch({ orgId, enrollCode }) {
      checkOrg(orgId);
      if (pairing.has(orgId)) return;
      pairing.add(orgId);
      try {
        stopRunner(orgId);
        // Never pair its replacement while the old runner still has the sandbox home.
        await stopping.get(orgId);
        const p = sandboxPaths(opts.root, orgId);
        for (const d of [p.dir, p.home, p.workspace]) mkdirSync(d, { recursive: true, mode: 0o700 });
        // The code goes in a file the runner reads once and removes (`--enroll-file`), never in an argument.
        writeFileSync(p.enroll, enrollCode, { mode: 0o600 });
        chmodSync(p.enroll, 0o600);
        const paired = await step(
          ["pair", "--server", opts.serverUrl, "--enroll-file", p.enroll, "--dir", p.workspace],
          p.home,
        ).exited.catch(() => 1);
        // The single-use code never stays on disk after the pairing attempt, whether the runner spent it or not.
        rmSync(p.enroll, { force: true });
        if (paired !== 0) {
          log(`sandbox ${orgId.slice(0, 8)}: pairing failed (${paired})`);
          return;
        }
        await startRunner(orgId);
      } finally {
        pairing.delete(orgId);
      }
    },
    start: startRunner,
    stop(orgId) {
      checkOrg(orgId);
      stopRunner(orgId);
    },
    running: (orgId) => live.has(orgId) || pairing.has(orgId),
    stopAll() {
      for (const orgId of [...live.keys()]) stopRunner(orgId);
    },
  };
}
