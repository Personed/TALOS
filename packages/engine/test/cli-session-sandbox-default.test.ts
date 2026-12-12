import { afterEach, expect, test } from "bun:test";
import type { SandboxLauncher } from "@talos/adapters";
import { and, eq, schema } from "@talos/db";
import {
  createAgent,
  getCliSessionDefault,
  provisionServerSandboxes,
  setCliSessionDefault,
  setCliSessionDefaultFor,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * A workspace with no computer of its own, and new agents as CLI sessions (docs/adr/doug-0068-agent-as-cli-session.md,
 * addendum 2026-11-27).
 */

let f: Fixture;
afterEach(async () => {
  setCliSessionDefault(false);
  await f?.close();
});

function fakeLauncher() {
  const launched: { orgId: string; enrollCode: string }[] = [];
  const running = new Set<string>();
  const launcher: SandboxLauncher = {
    async launch(input) {
      launched.push(input);
      running.add(input.orgId);
    },
    async start(orgId) {
      running.add(orgId);
    },
    stop: (orgId) => running.delete(orgId),
    running: (orgId) => running.has(orgId),
    stopAll: () => running.clear(),
  };
  return { launcher, launched, running };
}

test("server sandbox: a waiting workspace gets its managed computer and a runner started with its code, once", async () => {
  f = await setup();
  const { launcher, launched, running } = fakeLauncher();
  const first = await provisionServerSandboxes({ db: f.db, launcher });
  expect(first.started).toContain(f.org.id);
  const mine = launched.find((l) => l.orgId === f.org.id);
  expect(mine?.enrollCode.length).toBeGreaterThan(20);
  const [machine] = await f.db
    .select()
    .from(schema.machines)
    .where(and(eq(schema.machines.orgId, f.org.id), eq(schema.machines.kind, "managed")));
  expect(machine).toBeTruthy();

  // Still starting: left alone.
  expect((await provisionServerSandboxes({ db: f.db, launcher })).started).not.toContain(f.org.id);
  // Its runner exited before saying hello: started again, with a new code.
  running.delete(f.org.id);
  expect((await provisionServerSandboxes({ db: f.db, launcher })).started).toContain(f.org.id);
  const codes = launched.filter((l) => l.orgId === f.org.id).map((l) => l.enrollCode);
  expect(new Set(codes).size).toBe(2);
});

test("new agents start as CLI sessions only with the server's flag on and the workspace not refusing it", async () => {
  f = await setup();
  const make = async (handle: string) =>
    (
      await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: handle, handle, role: "x", credentialId: f.credential.id },
        { model: "claude-sonnet-5-5" },
      )
    ).cliSession;
  expect(await make("ana")).toBe(false);
  expect((await getCliSessionDefault(f.db, f.owner.id, f.org.id)).newAgents).toBe(false);

  setCliSessionDefault(true);
  expect(await make("bia")).toBe(true);
  expect(await getCliSessionDefault(f.db, f.owner.id, f.org.id)).toEqual({
    server: true,
    workspace: null,
    newAgents: true,
  });

  expect((await setCliSessionDefaultFor(f.db, f.owner.id, f.org.id, false)).newAgents).toBe(false);
  expect(await make("caio")).toBe(false);
  // Existing agents never change.
  const [bia] = await f.db.select().from(schema.agents).where(eq(schema.agents.handle, "bia"));
  expect(bia?.cliSession).toBe(true);
  expect(
    (await f.db.select().from(schema.auditLog)).some((a) => a.action === "organization.cli_session_default_changed"),
  ).toBe(true);
});
