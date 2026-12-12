import { afterEach, expect, test } from "bun:test";
import type { SandboxLauncher } from "@talos/adapters";
import { eq, schema } from "@talos/db";
import { issueManagedMachine, machineActivity, reconcileServerSandboxes } from "../src";
import { type Fixture, setup } from "./fixtures";

/** Server-hosted workspace computers sleep when idle and start again from the first sign of work. */

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

function fakeLauncher(runningOrgs: string[] = []) {
  const running = new Set(runningOrgs);
  const started: string[] = [];
  const stopped: string[] = [];
  const launcher: SandboxLauncher = {
    async launch(input) {
      running.add(input.orgId);
    },
    async start(orgId) {
      started.push(orgId);
      running.add(orgId);
    },
    stop(orgId) {
      stopped.push(orgId);
      running.delete(orgId);
    },
    running: (orgId) => running.has(orgId),
    stopAll: () => running.clear(),
  };
  return { launcher, running, started, stopped };
}

async function managedMachine() {
  const issued = await issueManagedMachine({ db: f.db }, f.org.id);
  if (!issued) throw new Error("no managed machine");
  return issued.machineId;
}

const machineRow = async (machineId: string) => {
  const [row] = await f.db.select().from(schema.machines).where(eq(schema.machines.id, machineId));
  if (!row) throw new Error("no machine");
  return row;
};

test("an idle running server computer is marked in standby and its runner stops; only computer use counts", async () => {
  f = await setup();
  const machineId = await managedMachine();
  await f.db.update(schema.machines).set({ lastSeenAt: new Date() }).where(eq(schema.machines.id, machineId));
  const { launcher, stopped } = fakeLauncher([f.org.id]);

  // People active elsewhere in the app do not keep a computer awake by themselves.
  await f.db
    .update(schema.organizationMembers)
    .set({ lastSeenAt: new Date() })
    .where(eq(schema.organizationMembers.orgId, f.org.id));
  const activity = await machineActivity(f.db, { id: machineId, orgId: f.org.id }, new Date(), {
    includeVisits: false,
  });
  expect(activity.lastUsedAt).toBeNull();

  const result = await reconcileServerSandboxes({ db: f.db, launcher, idleMs: 0 });
  expect(result).toEqual({ slept: [f.org.id], waking: [], errors: [] });
  expect(stopped).toEqual([f.org.id]);
  expect(launcher.running(f.org.id)).toBe(false);
  expect((await machineRow(machineId)).standbyAt).toBeInstanceOf(Date);
});

test("a wanted sleeping server computer starts its already paired runner, whose hello will clear standby", async () => {
  f = await setup();
  const machineId = await managedMachine();
  const { launcher, started } = fakeLauncher();
  await f.db
    .update(schema.machines)
    .set({ standbyAt: new Date(), wantedAt: new Date() })
    .where(eq(schema.machines.id, machineId));

  const result = await reconcileServerSandboxes({ db: f.db, launcher });
  expect(result).toEqual({ slept: [], waking: [f.org.id], errors: [] });
  expect(started).toEqual([f.org.id]);
  expect(launcher.running(f.org.id)).toBe(true);
  // Only the runner's real hello clears standby; starting the process is not yet proof that it is back.
  expect((await machineRow(machineId)).standbyAt).toBeInstanceOf(Date);
});

test("recent use keeps a server computer awake", async () => {
  f = await setup();
  const machineId = await managedMachine();
  const { launcher, stopped } = fakeLauncher([f.org.id]);
  await f.db.update(schema.machines).set({ wantedAt: new Date() }).where(eq(schema.machines.id, machineId));

  const result = await reconcileServerSandboxes({ db: f.db, launcher, idleMs: 0 });
  expect(result).toEqual({ slept: [], waking: [], errors: [] });
  expect(stopped).toEqual([]);
  expect((await machineRow(machineId)).standbyAt).toBeNull();
});

test("a computer supposed to be awake starts again after its launcher loses the runner", async () => {
  f = await setup();
  await managedMachine();
  const { launcher, started } = fakeLauncher();

  const result = await reconcileServerSandboxes({ db: f.db, launcher });
  expect(result).toEqual({ slept: [], waking: [f.org.id], errors: [] });
  expect(started).toEqual([f.org.id]);
});

test("a runner start failure is not retried in a tight loop", async () => {
  f = await setup();
  await managedMachine();
  const { launcher, started } = fakeLauncher();
  launcher.start = async (orgId) => {
    started.push(orgId);
    throw new Error("runner command missing");
  };

  const first = await reconcileServerSandboxes({ db: f.db, launcher });
  const second = await reconcileServerSandboxes({ db: f.db, launcher });
  expect(started).toEqual([f.org.id]);
  expect(first.errors).toHaveLength(1);
  expect(second).toEqual({ slept: [], waking: [], errors: [] });
});
