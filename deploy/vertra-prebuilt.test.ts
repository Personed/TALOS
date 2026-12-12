import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const script = resolve(root, "scripts/vertra-build.sh");

function prebuiltArchive(temp: string): string {
  const payload = join(temp, "payload");
  mkdirSync(join(payload, "apps/web/dist"), { recursive: true });
  writeFileSync(join(payload, "talos-server"), "#!/bin/sh\necho prebuilt-server\n");
  writeFileSync(join(payload, "whatsmeow-gateway"), "#!/bin/sh\necho prebuilt-gateway\n");
  writeFileSync(join(payload, "apps/web/dist/index.html"), "<html>prebuilt web</html>\n");
  mkdirSync(join(payload, "apps/web/dist/runner"), { recursive: true });
  writeFileSync(join(payload, "apps/web/dist/runner/agentes-runner.mjs"), "// prebuilt runner\n");
  chmodSync(join(payload, "talos-server"), 0o755);
  chmodSync(join(payload, "whatsmeow-gateway"), 0o755);

  const archive = join(temp, "talos-vertra-prebuilt-linux-x64.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", payload, "."]);
  const sha256 = execFileSync("sha256sum", [archive], { encoding: "utf8" }).split(/\s+/)[0];
  writeFileSync(`${archive}.sha256`, `${sha256}  talos-vertra-prebuilt-linux-x64.tar.gz\n`);
  return archive;
}

function runPrebuilt(url: string, cwd: string, serverOut: string, gatewayOut: string) {
  return spawnSync("sh", [script, serverOut, gatewayOut], {
    cwd,
    env: { ...process.env, TALOS_PREBUILT_URL: url },
    encoding: "utf8",
  });
}

describe("Vertra prebuilt build path", () => {
  test("downloads, verifies and installs the tarball without compiling locally", () => {
    const temp = mkdtempSync(join(tmpdir(), "talos-vertra-prebuilt-test-"));
    try {
      const archive = prebuiltArchive(temp);
      const run = join(temp, "run");
      mkdirSync(run);
      const serverOut = join(temp, "out/talos-server");
      const gatewayOut = join(temp, "out/whatsmeow-gateway");

      const result = runPrebuilt(`file://${archive}`, run, serverOut, gatewayOut);
      if (result.status !== 0) throw new Error(`vertra-build.sh failed:\n${result.stderr}`);

      expect(readFileSync(serverOut, "utf8")).toContain("prebuilt-server");
      expect(readFileSync(gatewayOut, "utf8")).toContain("prebuilt-gateway");
      expect(readFileSync(join(run, "apps/web/dist/index.html"), "utf8")).toContain("prebuilt web");
      expect(readFileSync(join(run, "apps/web/dist/runner/agentes-runner.mjs"), "utf8")).toContain("prebuilt runner");
      expect(statSync(serverOut).mode & 0o111).not.toBe(0);
      expect(statSync(gatewayOut).mode & 0o111).not.toBe(0);
      expect(result.stderr).toContain("installed verified Vertra prebuilt binaries");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("refuses a tarball whose sha256 does not match", () => {
    const temp = mkdtempSync(join(tmpdir(), "talos-vertra-prebuilt-bad-sha-"));
    try {
      const archive = prebuiltArchive(temp);
      writeFileSync(`${archive}.sha256`, `${"0".repeat(64)}  talos-vertra-prebuilt-linux-x64.tar.gz\n`);
      const run = join(temp, "run");
      mkdirSync(run);

      const result = runPrebuilt(`file://${archive}`, run, join(temp, "server"), join(temp, "gateway"));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("does not match its SHA-256 checksum");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("refuses a tarball with parent-directory entries even when its checksum matches", () => {
    const temp = mkdtempSync(join(tmpdir(), "talos-vertra-prebuilt-unsafe-"));
    try {
      const payload = join(temp, "payload");
      mkdirSync(payload);
      writeFileSync(join(payload, "evil"), "unsafe\n");
      const archive = join(temp, "malicious.tar.gz");
      execFileSync("tar", ["-czf", archive, "-C", payload, "--transform", "s|^|../|", "evil"]);
      const sha256 = execFileSync("sha256sum", [archive], { encoding: "utf8" }).split(/\s+/)[0];
      writeFileSync(`${archive}.sha256`, `${sha256}  malicious.tar.gz\n`);
      const run = join(temp, "run");
      mkdirSync(run);

      const result = runPrebuilt(`file://${archive}`, run, join(temp, "server"), join(temp, "gateway"));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unsafe path");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("refuses a checksummed tarball that contains a symlink", () => {
    const temp = mkdtempSync(join(tmpdir(), "talos-vertra-prebuilt-link-"));
    try {
      const payload = join(temp, "payload");
      mkdirSync(payload);
      symlinkSync("/tmp", join(payload, "link"));
      const archive = join(temp, "linked.tar.gz");
      execFileSync("tar", ["-czf", archive, "-C", payload, "link"]);
      const sha256 = execFileSync("sha256sum", [archive], { encoding: "utf8" }).split(/\s+/)[0];
      writeFileSync(`${archive}.sha256`, `${sha256}  linked.tar.gz\n`);
      const run = join(temp, "run");
      mkdirSync(run);

      const result = runPrebuilt(`file://${archive}`, run, join(temp, "server"), join(temp, "gateway"));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("link or special file");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
