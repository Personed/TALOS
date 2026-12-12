import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createProcessSandboxLauncher,
  type SandboxProcess,
  sandboxPaths,
  sandboxRunnerEnv,
} from "../src/sandbox-launcher";

/** The runner a server starts for a workspace (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27). */

const ORG = "0193aaaa-0000-7000-8000-000000000001";

function fakeSpawn(pairCode: number) {
  const calls: { argv: string[]; home: string | undefined; enroll: string | null }[] = [];
  let release: (code: number) => void = () => {};
  const spawn = (argv: string[], env: Record<string, string | undefined>): SandboxProcess => {
    const file = argv[argv.indexOf("--enroll-file") + 1];
    calls.push({
      argv,
      home: env.AGENTES_RUNNER_HOME,
      enroll: argv.includes("--enroll-file") && file ? readFileSync(file, "utf8") : null,
    });
    if (argv.includes("pair")) return { exited: Promise.resolve(pairCode), kill() {} };
    return {
      exited: new Promise<number>((resolve) => {
        release = resolve;
      }),
      kill: () => release(143),
    };
  };
  return { spawn, calls, exit: (code: number) => release(code) };
}

test("pairs with the code from a private file, then keeps the runner running in the workspace's own folder", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sandbox-"));
  const fake = fakeSpawn(0);
  const launcher = createProcessSandboxLauncher({
    root,
    serverUrl: "https://talos.example",
    command: ["agentes-runner"],
    spawn: fake.spawn,
  });
  await launcher.launch({ orgId: ORG, enrollCode: "code-123" });
  const p = sandboxPaths(root, ORG);
  expect(fake.calls[0]?.argv).toEqual([
    "agentes-runner",
    "pair",
    "--server",
    "https://talos.example",
    "--enroll-file",
    p.enroll,
    "--dir",
    p.workspace,
    "--home",
    p.home,
  ]);
  expect(fake.calls[0]?.enroll).toBe("code-123");
  expect(fake.calls[0]?.argv.join(" ")).not.toContain("code-123");
  expect(statSync(p.dir).mode & 0o777).toBe(0o700);
  expect(fake.calls[1]?.argv.slice(0, 2)).toEqual(["agentes-runner", "start"]);
  expect(fake.calls[1]?.home).toBe(p.home);
  expect(launcher.running(ORG)).toBe(true);
  expect(existsSync(p.enroll)).toBe(false);
  fake.exit(1);
  await Bun.sleep(0);
  expect(launcher.running(ORG)).toBe(false);
  expect(existsSync(p.workspace)).toBe(true);
});

test("the runner inherits host settings, never the server's secrets", () => {
  const env = sandboxRunnerEnv(
    {
      PATH: "/usr/bin",
      HOME: "/server-home",
      HTTP_PROXY: "http://proxy.example",
      LC_TIME: "pt_BR.UTF-8",
      TALOS_SECRET: "server-secret",
      WHATSAPP_GATEWAY_KEY: "gateway-secret",
      OPERATOR_API_TOKEN: "operator-secret",
    },
    "/runner-home",
  );
  expect(env).toMatchObject({
    PATH: "/usr/bin",
    HOME: "/server-home",
    HTTP_PROXY: "http://proxy.example",
    LC_TIME: "pt_BR.UTF-8",
    AGENTES_RUNNER_HOME: "/runner-home",
  });
  expect(env.TALOS_SECRET).toBeUndefined();
  expect(env.WHATSAPP_GATEWAY_KEY).toBeUndefined();
  expect(env.OPERATOR_API_TOKEN).toBeUndefined();
  expect(sandboxRunnerEnv({}, "/runner-home").HOME).toBe("/runner-home");
});

test("a failed pairing starts no runner; a bad workspace id is refused", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sandbox-"));
  const fake = fakeSpawn(1);
  const launcher = createProcessSandboxLauncher({ root, serverUrl: "https://x", command: ["r"], spawn: fake.spawn });
  await launcher.launch({ orgId: ORG, enrollCode: "c" });
  expect(fake.calls).toHaveLength(1);
  expect(launcher.running(ORG)).toBe(false);
  await expect(launcher.launch({ orgId: "../etc", enrollCode: "c" })).rejects.toThrow();
});

test("stops a paired runner and starts it again without pairing again or overlapping the old process", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sandbox-"));
  const fake = fakeSpawn(0);
  const launcher = createProcessSandboxLauncher({ root, serverUrl: "https://x", command: ["r"], spawn: fake.spawn });
  await launcher.launch({ orgId: ORG, enrollCode: "c" });
  expect(fake.calls.map((c) => c.argv[1])).toEqual(["pair", "start"]);

  launcher.stop(ORG);
  expect(launcher.running(ORG)).toBe(false);
  await Promise.all([launcher.start(ORG), launcher.start(ORG)]);
  expect(launcher.running(ORG)).toBe(true);
  expect(fake.calls.map((c) => c.argv[1])).toEqual(["pair", "start", "start"]);
  expect(fake.calls.filter((c) => c.argv[1] === "pair")).toHaveLength(1);
});

test("a workspace counts as running while its pairing is in flight, so no second runner starts early", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "sandbox-"));
  let releasePair: (code: number) => void = () => {};
  const spawn = (argv: string[]): SandboxProcess => {
    if (argv.includes("pair"))
      return {
        exited: new Promise<number>((resolve) => {
          releasePair = resolve;
        }),
        kill() {},
      };
    return { exited: new Promise<number>(() => {}), kill() {} };
  };
  const launcher = createProcessSandboxLauncher({ root, serverUrl: "https://x", command: ["r"], spawn });
  const launched = launcher.launch({ orgId: ORG, enrollCode: "c" });
  await Bun.sleep(0);
  expect(launcher.running(ORG)).toBe(true);
  releasePair(0);
  await launched;
  expect(launcher.running(ORG)).toBe(true);
});
