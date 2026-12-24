import type { PubSub } from "@talos/adapters";
import { and, asc, type Database, eq, inArray, isNull, schema, sql } from "@talos/db";
import { caches } from "./cache";
import { publishOrgEvent } from "./events";
import { servedOrgs } from "./host-computer";
import { type DeviceTokenResult, pollDeviceToken } from "./machine-device";
import { issueDedicatedMachine } from "./machine-provisioning";
import { publishMachineAgentsChanged, sha256Hex } from "./machines";
import { pinnedOwner } from "./organizations";
import { openOrg } from "./standing";

const { agents, organizations, verifications } = schema;
const expired = { ok: false, error: "expired_token" } as const;
const pending = { ok: false, error: "authorization_pending" } as const;

/**
 * Each preallocated computer brings a different high-entropy ticket (ADR 9015).
 * Its digest includes the deadline. A consumed ticket must outlive both the device code
 * and the workspace, so a discarded computer can never silently join another agent.
 */
export async function claimDockerComputer(
  deps: { db: Database; pubsub?: PubSub; hashes: string; now?: () => Date },
  code: string,
): Promise<DeviceTokenResult> {
  const match = /^tdk1_(\d{13})_[a-f0-9]{64}$/.exec(code);
  const now = deps.now?.() ?? new Date();
  const hash = sha256Hex(code);
  if (!match || !deps.hashes.split(",").includes(hash)) return expired;
  const expiresAt = new Date(Number(match[1]));
  if (expiresAt <= now) return expired;
  const id = `docker-enrollment:${hash}`;
  const result = await deps.db.transaction(async (tx) => {
    const [spent] = await tx.select({ id: verifications.id }).from(verifications).where(eq(verifications.id, id));
    if (spent) return expired;
    const owner = await pinnedOwner(tx);
    if (!owner) return pending;
    const orgs = await servedOrgs(tx, owner);
    if (!orgs.length) return pending;
    const [agent] = await tx
      .select({ id: agents.id, name: agents.name, orgId: agents.orgId })
      .from(agents)
      .innerJoin(organizations, eq(organizations.id, agents.orgId))
      .where(
        and(
          openOrg,
          inArray(
            agents.orgId,
            orgs.map((o) => o.id),
          ),
          isNull(agents.machineId),
          isNull(agents.archivedAt),
          isNull(agents.deletedAt),
          // A disconnected, manually unassigned or retired computer still belongs to its original disk.
          sql`not exists (select 1 from machines m where m.org_id = ${agents.orgId} and m.dedicated_agent_id = ${agents.id})`,
        ),
      )
      .orderBy(asc(agents.createdAt), asc(agents.id))
      .limit(1);
    if (!agent) return pending;
    const clock = { db: tx, now: () => now };
    const issued = await issueDedicatedMachine(clock, { orgId: agent.orgId, agent });
    if (!issued) throw new Error("Docker computer assignment changed during enrollment");
    // The ticket, assignment, device grant and its audit row commit together or all roll back.
    await tx.insert(verifications).values({ id, identifier: id, value: "spent", expiresAt });
    const grant = await pollDeviceToken(clock, issued.enrollCode);
    if (!grant.ok || !grant.dedicated) throw new Error("Docker computer enrollment failed");
    return { ...grant, agentId: agent.id };
  });
  if (!result.ok) return result;
  const { agentId, ...grant } = result;
  const orgId = grant.org.id;
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  await publishOrgEvent(deps.pubsub, {
    type: "org.broadcast",
    orgId,
    event: {
      type: "agent.computer",
      agentId,
      target: { kind: "machine", machineId: grant.machineId, name: grant.name, online: false },
    },
  });
  await publishMachineAgentsChanged(deps.pubsub, orgId);
  return grant;
}
