import type { PubSub, SandboxLauncher } from "@talos/adapters";
import { and, type Database, eq, isNull, schema } from "@talos/db";
import { issueManagedMachine, listMachineRequests } from "./machine-provisioning";
import { machineActivity, setMachineStandby } from "./machine-wake";

/**
 * A workspace's computer that this server starts itself (`MACHINE_PROVISIONING=server`,
 * docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27), so the CLI engine works for a workspace with no
 * computer of its own. The same requests as `external` (every active workspace without a ready computer, oldest
 * first): for each, the workspace's managed computer and a single-use code (`issueManagedMachine`), and a runner
 * started on this host with it (`SandboxLauncher`). Its first hello makes the computer ready
 * (`onManagedMachineHello`), as for any provisioned computer. A runner already started and still running is left
 * alone; one that failed to pair, or exited, is started again on the next tick with a new code.
 */
export async function provisionServerSandboxes(
  deps: { db: Database; launcher: SandboxLauncher; now?: () => Date },
  limit = 20,
): Promise<{ started: string[] }> {
  const page = await listMachineRequests(deps.db, "server", { limit });
  const started: string[] = [];
  for (const request of page.requests) {
    if (deps.launcher.running(request.orgId)) continue;
    const issued = await issueManagedMachine(
      { db: deps.db, ...(deps.now ? { now: deps.now } : {}) },
      request.orgId,
    ).catch(() => null);
    if (!issued) continue;
    await deps.launcher.launch({ orgId: request.orgId, enrollCode: issued.enrollCode });
    started.push(request.orgId);
  }
  return { started };
}

/** A server-hosted computer with nothing running on it for this long goes to sleep. */
export const SERVER_SANDBOX_IDLE_MS = 5 * 60_000;
/** After its runner exits, the server gives it this long before trying again. */
export const SERVER_SANDBOX_RESTART_MS = 10_000;

// Per server process; a runner that never reaches the socket leaves no close row to back off from.
const startAttempts = new Map<string, number>();

const startRunner = async (
  launcher: SandboxLauncher,
  row: { id: string; orgId: string },
  at: Date,
): Promise<boolean> => {
  const last = startAttempts.get(row.id);
  if (last !== undefined && at.getTime() - last < SERVER_SANDBOX_RESTART_MS) return false;
  if (startAttempts.size >= 10_000) startAttempts.clear();
  startAttempts.set(row.id, at.getTime());
  await launcher.start(row.orgId);
  return true;
};

/**
 * The server's own sleep/wake control for workspace computers it hosts (ADR 0161, automatic in `server` provisioning):
 * a runner whose workspace has no run, task, hold, handoff or direct want for `SERVER_SANDBOX_IDLE_MS` is put in
 * standby and stopped, so it takes no CPU or RAM; one in standby starts again when work or a view wants it. Waking
 * uses the runner's existing pairing in its sandbox home: no new enrollment code or manual setup. Visits to the app
 * alone do not count as use of the computer.
 */
export async function reconcileServerSandboxes(
  deps: {
    db: Database;
    launcher: SandboxLauncher;
    pubsub?: PubSub;
    now?: () => Date;
    idleMs?: number;
  },
  limit = 100,
): Promise<{ slept: string[]; waking: string[]; errors: string[] }> {
  const at = deps.now?.() ?? new Date();
  const idleMs = deps.idleMs ?? SERVER_SANDBOX_IDLE_MS;
  const rows = await deps.db
    .select({
      id: schema.machines.id,
      orgId: schema.machines.orgId,
      standbyAt: schema.machines.standbyAt,
      disconnects: schema.machines.disconnects,
      lastSeenAt: schema.machines.lastSeenAt,
      createdAt: schema.machines.createdAt,
    })
    .from(schema.machines)
    .where(and(eq(schema.machines.kind, "managed"), isNull(schema.machines.deletedAt)))
    .limit(limit);
  const slept: string[] = [];
  const waking: string[] = [];
  const errors: string[] = [];
  const activityOf = (machine: { id: string; orgId: string }) =>
    machineActivity(deps.db, machine, at, { includeVisits: false });
  for (const row of rows) {
    const machine = { id: row.id, orgId: row.orgId };
    try {
      const activity = await activityOf(machine);
      const running = deps.launcher.running(row.orgId);
      if (row.standbyAt) {
        if (activity.busy && !running) {
          if (await startRunner(deps.launcher, row, at)) waking.push(row.orgId);
        } else if (!activity.busy && running) {
          deps.launcher.stop(row.orgId);
        }
        continue;
      }

      // Never helloed: still being set up, never put back to sleep before the agents receive the computer. Once it
      // has, no recorded computer use at all is already idle (a never-used computer does not need five warm minutes).
      const idleFor = activity.lastUsedAt
        ? at.getTime() - activity.lastUsedAt.getTime()
        : row.lastSeenAt
          ? Number.POSITIVE_INFINITY
          : 0;
      if (!activity.busy && idleFor >= idleMs) {
        await setMachineStandby(
          { db: deps.db, ...(deps.pubsub ? { pubsub: deps.pubsub } : {}) },
          row.orgId,
          row.id,
          true,
        );
        // A run or view may have arrived while the standby write was in flight: never stop the runner out from under it.
        const again = await activityOf(machine);
        if (again.busy) {
          await setMachineStandby(
            { db: deps.db, ...(deps.pubsub ? { pubsub: deps.pubsub } : {}) },
            row.orgId,
            row.id,
            false,
          );
          continue;
        }
        deps.launcher.stop(row.orgId);
        slept.push(row.orgId);
        continue;
      }

      // Not in standby means the computer is supposed to be awake. A runner missing from the launcher (this server
      // restarted, or the runner crashed) starts again while the computer still has idle time left; one idle past its
      // time was put in standby above instead. A close in the last few seconds gets a short backoff, not a tight loop.
      const lastClose = row.disconnects[0] ? Date.parse(row.disconnects[0].at) : null;
      const backoff = lastClose !== null && at.getTime() - lastClose < SERVER_SANDBOX_RESTART_MS;
      if (!running && !backoff && (await startRunner(deps.launcher, row, at))) {
        waking.push(row.orgId);
      }
    } catch (error) {
      errors.push(`${row.orgId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { slept, waking, errors };
}
