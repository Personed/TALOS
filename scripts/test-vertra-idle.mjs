// Run the bundled runner with a loopback-only server. Record any CLI spawned before an actual turn.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [runner, inventory] = process.argv.slice(2);
const root = mkdtempSync(join(tmpdir(), "on-demand-"));
const expected = await Bun.file(inventory).json();
const machineId = "computer-demo";
const commands = join(root, "commands");
mkdirSync(commands);
for (const bin of ["claude", "codex", "agent", "opencode", "agy", "grok", "devin"]) {
  writeFileSync(join(commands, bin), `#!/bin/sh\necho "$0" >> "${join(root, "probes")}"\nexit 1\n`, {
    mode: 0o755,
  });
}
const wait = Promise.withResolvers();
let greeted = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response(null, { status: 404 });
  },
  websocket: {
    message(ws, raw) {
      const f = JSON.parse(raw);
      try {
        if (f.type === "hello") {
          assert.deepEqual(f.executors, expected);
          greeted++;
          ws.send(JSON.stringify({ type: "welcome", machineId, name: "Test", heartbeatMs: 25_000 }));
          ws.send(
            JSON.stringify({
              type: "request",
              id: "test",
              op: "brain.prewarm",
              agent: { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev", name: "Dev" },
              session: "0193bbbb-bbbb-7ccc-8ddd-eeeeffff0000",
            }),
          );
        } else if (f.type === "result" && f.id === "test") {
          assert.equal(f.ok, true);
          assert.equal(f.data.status, "unknown");
          if (greeted === 1) ws.close();
          else wait.resolve();
        }
      } catch (e) {
        wait.reject(e);
      }
    },
  },
});
const workspace = join(root, "ws");
mkdirSync(workspace);
const config = {
  server: `http://127.0.0.1:${server.port}`,
  machineId,
  token: "local-fixture",
  name: "Test",
  workspace,
  exec: true,
  dedicated: true,
};
writeFileSync(join(root, "config.json"), JSON.stringify(config), { mode: 0o600 });
const p = Bun.spawn([process.execPath, runner, "start", "--home", root, "--image-clis", inventory], {
  env: { ...process.env, HOME: root, PATH: `${commands}:${process.env.PATH}`, TALOS_RUNNER_AUTO_UPDATE: "off" },
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
});
const timer = setTimeout(() => wait.reject(new Error("No second handshake")), 15000);
try {
  await Promise.race([
    wait.promise,
    p.exited.then((code) => {
      throw Error(`Runner exited ${code}`);
    }),
  ]);
  await Bun.sleep(250);
  assert.equal(existsSync(join(root, "probes")), false);
  console.log("Two handshakes, seven installed CLIs, no background launches.");
} finally {
  clearTimeout(timer);
  p.kill("SIGTERM");
  server.stop(true);
  await p.exited;
  rmSync(root, { recursive: true, force: true });
}
