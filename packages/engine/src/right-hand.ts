import { LOCKED_BRAIN_PROTOCOL, type PlanUsage } from "@talos/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, ne, type SQL, schema, sql } from "@talos/db";
import { appLocale } from "@talos/i18n/locale";
import { serverText } from "@talos/i18n/server";
import { AUTO_MODEL, isAutoModel, isCustomModel } from "@talos/providers";
import { randomBoopConfig } from "@talos/tokens/look";
import { policyViolation, readAgentBrainChain, usedPercentOf } from "./account-policy";
import type { Agent } from "./agents";
import { recordAudit } from "./audit";
import { accountablePerson, fedByRoutine, fromApp, personOfMessage, runAuthorityById } from "./authority";
import type { BrainUnavailability, ModelScope } from "./brains/select";
import { loadEndpointModels } from "./endpoints";
import { ForbiddenError } from "./errors";
import type { ModelGateway } from "./gateway";
import {
  aiSourceBlockedReason,
  DEFAULT_GUARDRAILS,
  getGuardrailsConfig,
  isFreeApiModel,
  isFreeComputerBrain,
} from "./guardrails";
import type { MachineStatus } from "./machine-hub";
import type { NoAiCardReason } from "./no-ai";
import { personBehindCall } from "./requester";
import { routineRoomKey } from "./routine-brief";
import { runnerUpdateWay } from "./runner-update";
import { type AgentRun, isCliFailure } from "./runs";
import { scrubSignIns } from "./tool-detail";
import { onceInListing } from "./tools/listing-memo";
import type { ToolContext } from "./tools/types";

const {
  agents,
  agentBudgetPeriods,
  channelMembers,
  channels,
  machineAccounts,
  messages,
  organizationMembers,
  organizations,
  users,
} = schema;

/**
 * The team's right hand (ADR 0137): one built-in agent per workspace that sets the team up and changes it, through
 * cards applied by whoever clicks, with the permissions of the person talking to it. Its row is an ordinary agent
 * (`agents.builtin`), so DMs, runs, the gateway's budget and accounting work as for any agent.
 */
export const RIGHT_HAND = "right_hand" as const;

export const isRightHand = (a: { builtin?: string | null } | null | undefined) => a?.builtin === RIGHT_HAND;

/** What it starts with. The name is the same in every language; admins may rename it and change its look. */
export const RIGHT_HAND_DEFAULTS = {
  // TALOS: the right hand is Talos, the team's chief.
  name: "Talos",
  handle: "talos",
  model: AUTO_MODEL,
  appearance: { color: "teal", eyes: "happy", accessory: "headset" },
} as const;

/** What "Automático" reads of it (`chooseAutoModel`): small work first, so it starts on the cheap tier. */
export const RIGHT_HAND_AUTO = {
  role: "Workspace assistant",
  instructions:
    "Coordinates the team: reads what people ask, decides who does it, hands the work over with everything it needs, follows it and reports what came of it. A greeting or a thanks: the smallest tier. A status or a short question it answers itself: the medium tier. Handing work to agents, coordinating several of them, planning, following up work in progress or anything in several steps: the large tier.",
} as const;

/**
 * What it holds whatever its grant rows say (`loadScopeKeys` adds the rows on top: apps, mailboxes, databases, a
 * tool turned off): every built-in scope an agent can be given but a computer's, and the setup cards. A computer's
 * (`sandbox:run`, `browser:use`, `desktop:use`) are rows like any agent's, given when it is made
 * (`RIGHT_HAND_COMPUTER_GRANTS`, ADR 0175), so an admin turns them off on its page. One row answers everyone, so what
 * is one person's stays in that person's own DM with it (`rightHandReader`): their Vault items, their mailbox, their
 * tasks, what it remembers for them, and their seat on the workspace's computer (`right-hand-seats.ts`).
 */
export const RIGHT_HAND_GRANTS: readonly string[] = [
  "setup:write",
  "context:read",
  "memory:write",
  "drive:read",
  "drive:write",
  "issues:read",
  "issues:write",
  "calendar:read",
  "calendar:write",
  "skills:read",
  "wiki:read",
  "wiki:write",
  "schedule:write",
  "vault:read",
  "vault:write",
];

/**
 * Tools it is never offered, whatever its grants: each acts on a computer under the agent's own id, which reaches
 * none (ADR 0175 §2), so offering it would only end in a refusal. A folder outside its own, its browser's own hand-off
 * (its browser shows on the seat's desktop, asked for there), missions, and keeping something running after the run.
 */
export const RIGHT_HAND_NOT_OFFERED: ReadonlySet<string> = new Set([
  "browser_ask_person",
  "propose_mission",
  "keep_running",
]);

/** The grant rows it is made with: its computer's scopes, used in a seat there, a person's own or the shared one (ADR 0175). */
export const RIGHT_HAND_COMPUTER_GRANTS = ["sandbox:run", "browser:use", "desktop:use"] as const;

/**
 * Its owner (the person accountable for it) is the workspace's longest-standing owner who can still sign in: set
 * again whenever the one it has is no longer an owner (a role change, leaving, an account deleted).
 */
export async function followOwner(db: Executor, orgId: string) {
  await db.execute(sql`update ${agents} a set owner_user_id = (
      select om.user_id from ${organizationMembers} om join ${users} u on u.id = om.user_id
      where om.org_id = ${orgId}::uuid and om.role = 'owner'
      order by u.blocked_at is not null or u.deletion_due_at is not null, om.created_at limit 1)
    where a.org_id = ${orgId}::uuid and a.builtin = ${RIGHT_HAND}
      and not exists (select 1 from ${organizationMembers} om join ${users} u on u.id = om.user_id
        where om.org_id = a.org_id and om.user_id = a.owner_user_id and om.role = 'owner'
          and u.blocked_at is null and u.deletion_due_at is null)`);
}

/**
 * Gives the workspace its right hand unless it has one (idempotent: the partial unique index decides between two at
 * once). The handle is `lodi`, or the first free one after it. Its budget is the workspace's default. No audit row: it
 * comes with the workspace, as the workspace itself does.
 */
export async function ensureRightHand(db: Executor, orgId: string): Promise<string | null> {
  const [had] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.builtin, RIGHT_HAND)));
  if (had) return null;
  const { freeHandle, takenHandles } = await import("./agents");
  const { FIRST_RUN_SETUP } = await import("./setup-checklist");
  const { workspaceApprovalsLevel } = await import("./workspace-approvals");
  const [taken, [other], approvalsLevel] = await Promise.all([
    takenHandles(db, orgId),
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .limit(1),
    workspaceApprovalsLevel(db, orgId),
  ]);
  const handle = taken.has(RIGHT_HAND_DEFAULTS.handle)
    ? freeHandle(RIGHT_HAND_DEFAULTS.handle, taken)
    : RIGHT_HAND_DEFAULTS.handle;
  const [made] = await db
    .insert(agents)
    .values({
      orgId,
      builtin: RIGHT_HAND,
      name: RIGHT_HAND_DEFAULTS.name,
      handle,
      model: RIGHT_HAND_DEFAULTS.model,
      brainModel: AUTO_MODEL,
      brainEffort: AUTO_MODEL,
      appearance: { ...RIGHT_HAND_DEFAULTS.appearance, boop: randomBoopConfig() },
      approvalsLevel,
      // A workspace with no agent yet opens on its first-run checklist (ADR 0155 §6).
      ...(other ? {} : { setup: FIRST_RUN_SETUP }),
    })
    .onConflictDoNothing()
    .returning({ id: agents.id });
  if (!made) return null;
  await followOwner(db, orgId);
  await db
    .insert(agentBudgetPeriods)
    // The month's counter exists from the start, as for any new agent (`resyncBudgetCounter`): nothing spent yet.
    .values({ orgId, agentId: made.id, periodStart: sql`date_trunc('month', now() at time zone 'utc')::date` })
    .onConflictDoNothing();
  await db
    .insert(schema.agentScopes)
    .values(RIGHT_HAND_COMPUTER_GRANTS.map((scope) => ({ orgId, agentId: made.id, connectionId: null, scope })))
    .onConflictDoNothing();
  return made.id;
}

/** The workspace's right hand, where it opens after its onboarding: null once archived or deleted. */
export function rightHandId(db: Executor, orgId: string): Promise<string | null> {
  return onceInListing(`right-hand-id:${orgId}`, () => readRightHandId(db, orgId));
}

async function readRightHandId(db: Executor, orgId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.orgId, orgId), eq(agents.builtin, RIGHT_HAND), isNull(agents.archivedAt), isNull(agents.deletedAt)),
    );
  return row?.id ?? null;
}

export interface RightHandComputerGrantsReport {
  /** Right hands found (every workspace's, archived ones included: they are brought back). */
  hands: number;
  /** Rows changed: denies removed, grants inserted, right hands unarchived. */
  changed: number;
  /** Per right hand, the computer grants present after the restore, read back from the database. */
  grants: { orgId: string; agentId: string; scopes: string[] }[];
}

/**
 * Single-agent servers (`ALLOW_AGENT_CREATION=false`) keep the right hand's computer grants on at boot: a right
 * hand made before `RIGHT_HAND_COMPUTER_GRANTS` existed (or with a screen tool denied since) gets its rows back,
 * so its screen and browser open without an admin turning them on by hand. Idempotent. The report is read back
 * after writing, so a boot log of it proves what the database holds, not what the insert hoped.
 */
export async function ensureRightHandComputerGrants(db: Database): Promise<RightHandComputerGrantsReport> {
  const hands = await db
    .select({ orgId: agents.orgId, id: agents.id, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.builtin, RIGHT_HAND), isNull(agents.deletedAt)));
  if (hands.length === 0) return { hands: 0, changed: 0, grants: [] };
  // The one agent a single-agent server keeps is never the archived one.
  const unarchived = hands.some((h) => h.archivedAt)
    ? await db
        .update(agents)
        .set({ archivedAt: null, updatedAt: new Date() })
        .where(
          and(
            inArray(
              agents.id,
              hands.filter((h) => h.archivedAt).map((h) => h.id),
            ),
            eq(agents.builtin, RIGHT_HAND),
          ),
        )
        .returning({ id: agents.id })
    : [];
  const denied = await db
    .delete(schema.agentScopes)
    .where(
      and(
        inArray(
          schema.agentScopes.agentId,
          hands.map((h) => h.id),
        ),
        isNull(schema.agentScopes.connectionId),
        inArray(schema.agentScopes.scope, ["deny:browser_open", "deny:desktop_do", "deny:run_code"]),
      ),
    )
    .returning({ id: schema.agentScopes.id });
  const granted = await db
    .insert(schema.agentScopes)
    .values(
      hands.flatMap((h) =>
        RIGHT_HAND_COMPUTER_GRANTS.map((scope) => ({ orgId: h.orgId, agentId: h.id, connectionId: null, scope })),
      ),
    )
    .onConflictDoNothing()
    .returning({ id: schema.agentScopes.id });
  const present = await db
    .select({ orgId: schema.agentScopes.orgId, agentId: schema.agentScopes.agentId, scope: schema.agentScopes.scope })
    .from(schema.agentScopes)
    .where(
      and(
        inArray(
          schema.agentScopes.agentId,
          hands.map((h) => h.id),
        ),
        isNull(schema.agentScopes.connectionId),
        inArray(schema.agentScopes.scope, [...RIGHT_HAND_COMPUTER_GRANTS]),
      ),
    );
  return {
    hands: hands.length,
    changed: unarchived.length + denied.length + granted.length,
    grants: hands.map((h) => ({
      orgId: h.orgId,
      agentId: h.id,
      scopes: present
        .filter((r) => r.agentId === h.id && r.orgId === h.orgId)
        .map((r) => r.scope)
        .sort(),
    })),
  };
}

/**
 * Every workspace without a right hand gets one (boot): one query finds none once they all have it. Not one being
 * deleted, which nobody uses again.
 */
export async function ensureRightHands(db: Database, batch = 200): Promise<number> {
  let made = 0;
  for (;;) {
    const rows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          isNull(organizations.deletionDueAt),
          sql`not exists (select 1 from ${agents} a where a.org_id = ${organizations.id} and a.builtin = ${RIGHT_HAND})`,
        ),
      )
      .limit(batch);
    for (const org of rows) if (await db.transaction((tx) => ensureRightHand(tx, org.id))) made++;
    if (rows.length < batch) return made;
  }
}

/** 403 `agent.right_hand_permanent`: it is part of the workspace, as its Settings say. */
export const rightHandPermanent = (what: string) =>
  new ForbiddenError(`The team's right hand can't be ${what}`, "agent.right_hand_permanent");

/** What admins may change on it (ADR 0137): its name and handle, AI and model, budget, how much it asks. Look and audience have their own calls. */
export const RIGHT_HAND_EDITABLE: ReadonlySet<string> = new Set([
  "name",
  "handle",
  "model",
  "credentialId",
  "monthlyBudgetNanoUsd",
  "approvalsLevel",
  "busyMessageMode",
]);

/** Whether `agentId` is the workspace's right hand, for a caller that holds only its id. */
export function isRightHandId(db: Executor, orgId: string, agentId: string): Promise<boolean> {
  return onceInListing(`right-hand:${orgId}:${agentId}`, async () => {
    const [row] = await db
      .select({ builtin: agents.builtin })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
    return isRightHand(row);
  });
}

/** Refuses `what` for the right hand: archived, deleted. */
export async function refuseRightHand(db: Executor, orgId: string, agentId: string, what: string) {
  if (await isRightHandId(db, orgId, agentId)) throw rightHandPermanent(what);
}

/**
 * In a channel the right hand isn't a member of, an @mention reaches it all the same (ADR 0137), never in a DM between
 * people. Where it is a member it answers like any agent (addendum 2026-11-15). Read wherever a run needs the agent in the conversation (the mention lookups, `eligibleChannelAgents`).
 */
export const rightHandReaches = (agent: SQL, channelId: SQL) =>
  sql`(${agent}.builtin = ${RIGHT_HAND} and exists (select 1 from ${schema.channels} rhc
    where rhc.id = ${channelId} and rhc.kind = 'channel' and rhc.archived_at is null and rhc.deleted_at is null))`;

/**
 * Its reply before it is posted (ADR 0137 §4): a sign-in or a key in it (`scrubSignIns`) becomes a note in the language
 * of the person behind the run, and the audit log says how many were taken out, never what. On a Codex or Cursor
 * plan a command could read the plan's own sign-in before the runner kills the turn: this is the last line.
 */
export async function scrubRightHandReply(
  db: Executor,
  run: Pick<AgentRun, "orgId" | "id" | "agentId" | "channelId" | "triggerMessageId">,
  text: string,
): Promise<string> {
  if (scrubSignIns(text, "").found === 0) return text;
  const personId = await personBehindCall({
    db,
    orgId: run.orgId,
    runId: run.id,
    triggerMessageId: run.triggerMessageId,
  }).catch(() => null);
  const [person] = personId ? await db.select({ locale: users.locale }).from(users).where(eq(users.id, personId)) : [];
  const out = scrubSignIns(text, serverText(appLocale([person?.locale], true) ?? "en", "chat.body.redacted"));
  await recordAudit(db, {
    orgId: run.orgId,
    actor: { type: "agent", id: run.agentId },
    action: "right_hand.reply_redacted",
    target: { type: "agent", id: run.agentId },
    details: { found: out.found },
    runId: run.id,
    channelId: run.channelId,
    onBehalfOfUserId: personId,
  });
  return out.text;
}

/**
 * Who a run of the right hand reads for (ADR 0137 §13): the person behind it, in their own DM with it. A routine's own
 * run reads for its creator when what it says reaches only them: it works in the routine's room, which nobody reads,
 * and reports in their own DM with it (ADR 9005 §1; a widget's or a Drive document's never). Only they set what it
 * does (`updateRoutine`), and only they read what it says. Null anywhere else, since others read a reply in a
 * channel, and for any other agent.
 */
export async function rightHandReader(
  ctx: Pick<ToolContext, "orgId" | "agentId" | "channelId" | "runId" | "triggerMessageId"> & { db: Executor },
): Promise<string | null> {
  if (!(await isRightHandId(ctx.db, ctx.orgId, ctx.agentId))) return null;
  const behind = await personBehindCall(ctx);
  const authority = !behind && ctx.runId ? await runAuthorityById(ctx.db, ctx.orgId, ctx.runId) : null;
  const person = behind ?? (authority ? accountablePerson(authority) : null);
  if (!person) return null;
  if (await readsAlone(ctx.db, ctx.channelId, person, ctx.agentId)) return person;
  const brief = authority?.kind === "routine" ? authority.brief : null;
  if (!brief || brief.creatorUserId !== person || brief.widget || brief.toDrive) return null;
  const [room] = await ctx.db
    .select({ dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, ctx.orgId), eq(channels.id, ctx.channelId)));
  if (room?.dmKey !== routineRoomKey(ctx.agentId, brief.routineId)) return null;
  return (await readsAlone(ctx.db, brief.deliverTo.channelId, person, ctx.agentId)) ? person : null;
}

/**
 * The one person who reads `channelId`: their own DM with an agent, where nobody else reads a reply. Null where no
 * person or more than one reads, and with `agentId` where another agent is in it too.
 */
export async function soleReader(db: Executor, channelId: string, agentId?: string): Promise<string | null> {
  const members = await db
    .select({ userId: channelMembers.userId, agentId: channelMembers.agentId })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(and(eq(channelMembers.channelId, channelId), eq(channels.kind, "dm")));
  const people = members.filter((m) => m.userId);
  const alone = people.length === 1 && (!agentId || members.every((m) => !m.agentId || m.agentId === agentId));
  return alone ? (people[0]?.userId ?? null) : null;
}

/** Whether `person` is the one person who reads `channelId` (`soleReader`). */
export const readsAlone = async (db: Executor, channelId: string, person: string, agentId?: string) =>
  (await soleReader(db, channelId, agentId)) === person;

/** The right hand anywhere but a person's own DM with it: what only reads or writes for that person stays out. */
export async function rightHandAway(
  ctx: Pick<ToolContext, "orgId" | "agentId" | "channelId" | "runId" | "triggerMessageId"> & { db: Executor },
) {
  return (await isRightHandId(ctx.db, ctx.orgId, ctx.agentId)) && !(await rightHandReader(ctx));
}

/** `rightHandAway` for a caller that holds only the run's id (the Vault): a run that is gone reads as away. */
export async function rightHandAwayRun(db: Executor, run: { orgId: string; agentId: string; runId: string }) {
  if (!(await isRightHandId(db, run.orgId, run.agentId))) return false;
  const [row] = /^[0-9a-f-]{36}$/i.test(run.runId)
    ? await db
        .select({ channelId: schema.agentRuns.channelId, triggerMessageId: schema.agentRuns.triggerMessageId })
        .from(schema.agentRuns)
        .where(and(eq(schema.agentRuns.orgId, run.orgId), eq(schema.agentRuns.id, run.runId)))
    : [];
  return !row || !(await rightHandReader({ db, ...run, ...row }));
}

/** Its computer turns' permission profile: the runner's locked-down `chat` (`LOCKED_BRAIN_PROTOCOL`). */
export const RIGHT_HAND_TURN = { mode: "chat" } as const;

/**
 * Whether a computer turn is locked to TALOS's tools (`RIGHT_HAND_TURN`): the right hand's, and one of a run an
 * integration app's message started (ADR 0252), where the CLI's own shell and files would read the computer, unasked,
 * for someone outside.
 */
export async function locksTurn(
  db: Executor,
  agent: Parameters<typeof isRightHand>[0],
  turn: { orgId: string; runId: string },
): Promise<boolean> {
  return isRightHand(agent) || fromApp(await runAuthorityById(db, turn.orgId, turn.runId));
}

type ThinkingAgent = Pick<Agent, "orgId" | "brainAccountId" | "machineId"> &
  Partial<Pick<Agent, "builtin" | "ownerUserId" | "brain" | "brainModel" | "brainEffort" | "brainAccountLentBy">> &
  Partial<Pick<Agent, "planForOthers" | "credentialId">>;

/** A person's own AI for the right hand (§11): their row, null when their DM thinks with the workspace's. */
export async function personalBrain(db: Executor, orgId: string, userId: string) {
  const [row] = await db
    .select()
    .from(schema.rightHandBrains)
    .where(and(eq(schema.rightHandBrains.orgId, orgId), eq(schema.rightHandBrains.userId, userId)));
  return row ?? null;
}

/**
 * The plan that thinks for `person` when they chose none and the workspace's AI can't answer them (ADR 0059 §3): a
 * model with no key of the workspace's, a plan with no account (a computer's own sign-in, which it never thinks with),
 * or a plan that serves only someone else. A signed-in plan that serves them (`servingPlans`). `person` null: work nobody is behind, which only a plan that serves everyone answers. Null when
 * there is none, or none is needed.
 */
export async function servingPlanFor(
  db: Executor,
  agent: Pick<Agent, "orgId"> & Partial<Pick<Agent, "brain" | "credentialId" | "brainAccountId">>,
  person: string | null,
) {
  if ((agent.brain ?? "model") === "model") {
    if (agent.credentialId) return null;
    const [key] = await db
      .select({ id: schema.providerCredentials.id })
      .from(schema.providerCredentials)
      .where(and(eq(schema.providerCredentials.orgId, agent.orgId), isNull(schema.providerCredentials.revokedAt)))
      .limit(1);
    if (key) return null;
  } else if (agent.brainAccountId) {
    const [workspace] = await db
      .select({ serves: machineAccounts.serves, ownerId: machineAccounts.createdBy })
      .from(machineAccounts)
      .where(and(eq(machineAccounts.orgId, agent.orgId), eq(machineAccounts.id, agent.brainAccountId)));
    if (!workspace || workspace.serves === "everyone" || (person && workspace.ownerId === person)) return null;
  }
  const [best] = await servingPlans(db, agent.orgId, person);
  return best ? planBrain(best) : null;
}

const planBrain = (p: { kind: string; id: string }) => ({
  brain: p.kind,
  brainModel: AUTO_MODEL,
  brainEffort: null,
  brainAccountId: p.id,
  brainAccountLentBy: null,
});

/**
 * The signed-in plans that may think for `person` (null: for work nobody is behind, those that serve everyone), best
 * first: on the workspace's own computer (in Cloud the always-on one, so a plan signed in there thinks for the Doug
 * without anyone choosing it), then on a computer online now, then their own (in their order of use,
 * `machine_accounts.use_order`, the one order ADR doug-0003's addendum of 2026-11-20 keeps), then the most room left in
 * its tightest window. Where it thinks is picked here; on that computer, at 90% or at the limit, the order of use goes
 * on (`chainStandIn`, `nextAccountPlan`). `exclude`: a plan that can't think now; `room`: only those with room left (`online`: and whose
 * computer says it is online).
 */
export async function servingPlans(
  db: Executor,
  orgId: string,
  person: string | null,
  options: { exclude?: string | null; room?: boolean; online?: boolean; queueOnly?: boolean } = {},
) {
  const { machines } = schema;
  const { workspaceHomeId } = await import("./agents");
  const { machineOnline } = await import("./machines");
  const { planRoom } = await import("./machine-accounts");
  const [rows, home] = await Promise.all([
    db
      .select({
        id: machineAccounts.id,
        kind: machineAccounts.kind,
        label: machineAccounts.label,
        usage: machineAccounts.usage,
        ownerId: machineAccounts.createdBy,
        useOrder: machineAccounts.useOrder,
        accountRole: machineAccounts.accountRole,
        policy: machineAccounts.policy,
        machineId: machineAccounts.machineId,
        online: machines.online,
        lastSeenAt: machines.lastSeenAt,
        deletedAt: machines.deletedAt,
      })
      .from(machineAccounts)
      .innerJoin(
        organizationMembers,
        and(
          eq(organizationMembers.orgId, machineAccounts.orgId),
          eq(organizationMembers.userId, machineAccounts.createdBy),
        ),
      )
      .innerJoin(
        machines,
        and(
          eq(machines.orgId, machineAccounts.orgId),
          eq(machines.id, machineAccounts.machineId),
          isNull(machines.deletedAt),
        ),
      )
      .where(
        and(
          eq(machineAccounts.orgId, orgId),
          eq(machineAccounts.status, "active"),
          options.queueOnly ? eq(machineAccounts.accountRole, "queue") : ne(machineAccounts.accountRole, "paused"),
          person
            ? sql`(${machineAccounts.serves} = 'everyone' or ${machineAccounts.createdBy} = ${person})`
            : eq(machineAccounts.serves, "everyone"),
          options.exclude ? sql`${machineAccounts.id} <> ${options.exclude}::uuid` : undefined,
          // A login made for one agent thinks for that one only (as `setPersonalBrain` keeps it).
          sql`(${machineAccounts.shared} or not exists (select 1 from ${agents} where ${agents.orgId} = ${machineAccounts.orgId} and ${agents.brainAccountId} = ${machineAccounts.id} and ${agents.archivedAt} is null and ${agents.builtin} is distinct from ${RIGHT_HAND}))`,
        ),
      )
      .orderBy(machineAccounts.createdAt),
    workspaceHomeId(db, orgId),
  ]);
  const now = Date.now();
  return rows
    .map((r) => ({
      ...r,
      home: r.machineId === home,
      online: machineOnline(r, new Date(now)),
      mine: person !== null && r.ownerId === person,
      room: planRoom(r.usage as Parameters<typeof planRoom>[0], now),
    }))
    .filter((r) => (!options.room || r.room > 0) && (!options.online || r.online))
    .sort(
      (a, b) =>
        Number(b.home) - Number(a.home) ||
        Number(b.online) - Number(a.online) ||
        Number(b.mine) - Number(a.mine) ||
        (a.mine ? (a.useOrder ?? Number.MAX_SAFE_INTEGER) - (b.useOrder ?? Number.MAX_SAFE_INTEGER) : 0) ||
        b.room - a.room,
    );
}

/**
 * What thinks for the Doug while its own plan can't (ADR 0137 §7, amended 2026-11-15; ADR doug-0003, addendum
 * 2026-11-20, item 7), in this order: another plan that serves the person, with room, on a computer online now
 * (`servingPlans`, their own in their order of use), else the workspace's API key (`modelReady`, the key the API brain
 * would pick, `autoLine`'s order), else the house AI where the workspace has it on (docs/adr/doug-0047-house-ai.md).
 * The Doug never stays without an AI while one can think. `via` names what answered
 * and `plan` the plan that couldn't, for the line under the reply (`postStandInLine`); `code` is why. `keyOnly`:
 * mid-turn or in a mission's turn, where only the key can take over the same transcript. Null: nothing can, and the run
 * fails `no_ai` with its card, which offers the cheapest way out first (`noAiCheapest`).
 */
export interface RightHandStandIn {
  brain: string;
  brainAccountId?: string;
  machineId?: string;
  ownerUserId?: string | null;
  via: string;
  plan: string;
  code: string;
  /** The house AI answers (docs/adr/doug-0047-house-ai.md): the run thinks with `houseThinker`. */
  house?: true;
}

export async function rightHandStandIn(
  deps: {
    db: Executor;
    /** The API key's check; absent: no key stands in. */
    gateway?: Pick<ModelGateway, "hasModelCredential">;
    /** The computers' live status; absent: what their rows last said. */
    machines?: { status(machineId: string): Promise<MachineStatus | null> } | null;
  },
  agent: Pick<Agent, "orgId" | "brainAccountId"> &
    Partial<Pick<Agent, "id" | "brain" | "model" | "credentialId" | "brainChain">>,
  person: string | null,
  code: string,
  options: { keyOnly?: boolean; skipKey?: boolean; skipHouse?: boolean } = {},
): Promise<RightHandStandIn | null> {
  const { db } = deps;
  const { aiSources } = await getGuardrailsConfig(db, agent.orgId).catch(() => DEFAULT_GUARDRAILS);
  const chain = readAgentBrainChain(agent.brainChain);
  // Explicit end-of-chain stop (`docs/adr/doug-0171-surgical-plan-control.md`): never silently spend paid API keys or house AI.
  const stopBeforeApi = chain?.end === "stop";
  if (chain?.mode === "custom" && stopBeforeApi) return null;
  const [failing] = agent.brainAccountId
    ? await db
        .select({ label: machineAccounts.label })
        .from(machineAccounts)
        .where(and(eq(machineAccounts.orgId, agent.orgId), eq(machineAccounts.id, agent.brainAccountId)))
    : [];
  const { planName } = await import("./brains/types");
  const plan = failing?.label ?? planName((agent.brain ?? "claude_code") as Parameters<typeof planName>[0]);
  if (!options.keyOnly) {
    const plans = await servingPlans(db, agent.orgId, person, {
      exclude: agent.brainAccountId,
      room: true,
      online: !deps.machines,
      queueOnly: true,
    });
    const nowMs = Date.now();
    for (const p of plans) {
      const freePlan = isFreeComputerBrain(p.kind, { account: {} });
      if (aiSourceBlockedReason(aiSources, freePlan ? "free_model" : "subscription") !== null) {
        continue;
      }
      if (
        policyViolation(
          p,
          { ...(agent.id ? { agentId: agent.id } : {}) },
          usedPercentOf(p.usage as PlanUsage | null, nowMs, p.kind),
        ) !== null
      ) {
        continue;
      }
      const status = deps.machines ? await deps.machines.status(p.machineId).catch(() => null) : null;
      if (deps.machines && (!status?.online || status.paused)) continue;
      return {
        brain: p.kind,
        brainAccountId: p.id,
        machineId: p.machineId,
        ownerUserId: p.ownerId,
        via: p.label,
        plan,
        code,
      };
    }
  }
  if (stopBeforeApi || !deps.gateway || (agent.brain ?? "model") === "model") return null;
  if (!options.skipKey) {
    const targetModel = agent.model ?? AUTO_MODEL;
    if (isCustomModel(targetModel)) await loadEndpointModels(db, agent.orgId).catch(() => {});
    const freeKeyModel = !isAutoModel(targetModel) && isFreeApiModel(agent.orgId, targetModel);
    const keyBlocked = aiSourceBlockedReason(aiSources, freeKeyModel ? "free_model" : "paid_api");
    if (!keyBlocked) {
      const { modelReady } = await import("./ai-status");
      const asKey = {
        ...agent,
        brain: "model",
        model: targetModel,
        credentialId: agent.credentialId ?? null,
      };
      if (await modelReady({ db, gateway: deps.gateway }, asKey as never).catch(() => false))
        return { brain: "model", via: await keyLabel(db, asKey), plan, code };
    }
  }
  // Last, the house AI, where the workspace turned it on and pays for it (docs/adr/doug-0047-house-ai.md).
  if (!options.skipHouse && !aiSources.blockPaidApis) {
    const { HOUSE_AI_CREDENTIAL, HOUSE_AI_LABEL, HOUSE_AI_MODEL } = await import("./house-ai");
    const house = { orgId: agent.orgId, model: HOUSE_AI_MODEL, credentialId: HOUSE_AI_CREDENTIAL };
    if (await deps.gateway.hasModelCredential(house).catch(() => false))
      return { brain: "model", via: HOUSE_AI_LABEL, plan, code, house: true };
  }
  return null;
}

/** The key the API answers with, by its name ("Acme OpenAI"), else its maker's ("Claude"). */
async function keyLabel(db: Executor, agent: Pick<Agent, "orgId" | "credentialId">) {
  const { providerCredentials } = schema;
  const { autoProvider } = await import("./auto-model");
  const provider = await autoProvider(db, agent).catch(() => "anthropic");
  const [key] = await db
    .select({ label: providerCredentials.label })
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.orgId, agent.orgId),
        isNull(providerCredentials.revokedAt),
        agent.credentialId
          ? eq(providerCredentials.id, agent.credentialId)
          : eq(providerCredentials.provider, provider),
      ),
    )
    .limit(1);
  const { PROVIDERS, isKnownProvider } = await import("@talos/providers");
  return key?.label ?? (isKnownProvider(provider) ? PROVIDERS[provider].label : "Claude");
}

/** The line a stand-in's reason takes (`chat.standIn.*`): why the right hand's own plan didn't answer. */
export type StandInWhy = "needsComputer" | "away" | "notShared" | "limit" | "cant";

export function standInWhy(code: string): StandInWhy {
  if (code === "machine_offline" || code === "machine_paused") return "away";
  if (code === "plan_limit") return "limit";
  if (code === "plan_not_shared" || code === "plan_not_owner" || code === "plan_unattended") return "notShared";
  if (code === "no_computer" || code === "no_session" || code === "not_logged_in" || code === "no_key")
    return "needsComputer";
  return code === "cli_missing" || code.endsWith("_missing") ? "needsComputer" : "cant";
}

/**
 * The model a person's own AI thinks with: theirs, else the right hand's when it is saved for that same brain (a model
 * saved for one brain means nothing to another, and the API brain's `auto` would pick tiers on their plan).
 */
export function personalModel(
  own: { brain: string; brainModel: string | null },
  agent: { brain?: string | null; brainModel?: string | null },
): string | null {
  return own.brainModel ?? (own.brain === agent.brain ? (agent.brainModel ?? null) : null);
}

/**
 * The right hand with `person`'s own AI (§11) in place of the workspace's brain, when they chose one, else a plan that
 * serves them while the workspace's AI can't think (`servingPlanFor`).
 */
export async function withPersonalBrain<T extends ThinkingAgent>(
  db: Executor,
  agent: T,
  person: string | null | undefined,
): Promise<{ agent: T; own: boolean }> {
  const own = isRightHand(agent)
    ? ((person ? await personalBrain(db, agent.orgId, person) : null) ??
      (await servingPlanFor(db, agent, person ?? null)))
    : null;
  if (!own) return { agent, own: false };
  return {
    agent: {
      ...agent,
      brain: own.brain,
      brainModel: personalModel(own, agent),
      brainEffort: own.brainEffort,
      brainAccountId: own.brainAccountId,
      brainAccountLentBy: own.brainAccountLentBy,
    },
    own: true,
  };
}

/**
 * An agent as its brain sees it. The right hand is on no computer and its owner is the workspace's (`followOwner`):
 * on a plan it thinks on the computer where that plan's account is signed in, and the plan is its owner's (who pays,
 * as for any agent, ADR 0059 §3). With no account it has no computer. `person`: whose DM the run answers; their own
 * AI (§11) thinks for them in place of the workspace's. A plan thinks for someone else's DM (`planForOthers`) while it
 * serves everyone in the workspace (`machine_accounts.serves`). Every other agent is itself.
 */
export async function thinkingAgent<T extends ThinkingAgent>(
  db: Executor,
  agent: T,
  person?: string | null,
): Promise<T> {
  if (!isRightHand(agent)) return agent;
  const { agent: base, own } = await withPersonalBrain(db, agent, person);
  const [plan] = base.brainAccountId
    ? await db
        .select({
          machineId: machineAccounts.machineId,
          ownerId: machineAccounts.createdBy,
          serves: machineAccounts.serves,
        })
        .from(machineAccounts)
        .where(and(eq(machineAccounts.orgId, agent.orgId), eq(machineAccounts.id, base.brainAccountId)))
    : [];
  const ownerUserId = plan?.ownerId ?? null;
  const everyone = plan?.serves === "everyone";
  return {
    ...base,
    machineId: plan?.machineId ?? null,
    ownerUserId,
    ...(own ? { planForOthers: everyone || ownerUserId === person } : plan ? { planForOthers: everyone } : {}),
  };
}

/** Those of `people` still in the workspace, each once, in the order given. */
export async function membersAmong(db: Executor, orgId: string, people: readonly (string | null | undefined)[]) {
  const named = [...new Set(people.filter((p): p is string => !!p))];
  if (named.length === 0) return named;
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, named)));
  const members = new Set(rows.map((r) => r.userId));
  return named.filter((p) => members.has(p));
}

/**
 * Whose AI work nobody is behind thinks with (§11) where nothing can tell whose AI can think now (`rightHandWorkAi`
 * does, when the work fires): of the people who set it up still in the workspace, the first who chose their own AI,
 * else the first of them (the workspace's AI then answers them as it would in their DM), else nobody.
 */
export async function ownAiPerson(db: Executor, orgId: string, people: readonly (string | null | undefined)[]) {
  const named = await membersAmong(db, orgId, people);
  for (const person of named) if (await personalBrain(db, orgId, person)) return person;
  return named[0] ?? null;
}

/**
 * The person a right hand's run thinks for: who is behind it, else for a run a routine started or its report woke,
 * whoever that firing picked (`RoutineBrief.aiUserId`: of who set the work up, the first whose AI could think). A
 * brief with no pick: its widget's creator, then the routine's (`ownAiPerson`). Null: the workspace's AI, for nobody.
 */
async function thinksFor(db: Executor, run: Pick<AgentRun, "orgId" | "id" | "triggerMessageId">) {
  const authority = await runAuthorityById(db, run.orgId, run.id);
  if (authority.personId) return authority.personId;
  // A run with no row yet reads as an agent's: the person behind its message, as `personBehindCall` says it.
  if (authority.kind === "unattended" && authority.reason === "agent") {
    const fromMsg = run.triggerMessageId ? await personOfMessage(db, run.orgId, run.triggerMessageId) : null;
    if (fromMsg) return fromMsg;
    if (run.triggerMessageId) {
      const [m] = await db
        .select({ meta: messages.meta })
        .from(messages)
        .where(and(eq(messages.orgId, run.orgId), eq(messages.id, run.triggerMessageId)));
      const notice = m?.meta?.notice as { kind?: unknown; refs?: Record<string, unknown> } | undefined;
      const accountable = notice?.kind === "team_incident" ? notice.refs?.accountableUserId : undefined;
      if (typeof accountable === "string" && accountable.trim()) {
        const valid = await membersAmong(db, run.orgId, [accountable]);
        if (valid[0]) return valid[0];
      }
    }
    return null;
  }
  const brief = authority.kind !== "person" && fedByRoutine(authority) ? authority.brief : null;
  if (!brief) return null;
  if (brief.aiUserId !== undefined) return brief.aiUserId;
  const [widget] = brief.widget
    ? await db
        .select({ creator: schema.dashboardWidgets.createdByUserId })
        .from(schema.dashboardWidgets)
        .where(and(eq(schema.dashboardWidgets.orgId, run.orgId), eq(schema.dashboardWidgets.id, brief.widget.widgetId)))
    : [];
  return ownAiPerson(db, run.orgId, [widget?.creator, brief.creatorUserId]);
}

/** The person whose own AI a right hand's run thinks with (`thinkingAgent`, `thinksFor`); null for any other agent's run. */
export async function rightHandPerson(
  db: Executor,
  agent: { builtin?: string | null },
  run: Pick<AgentRun, "orgId" | "id" | "triggerMessageId">,
): Promise<string | null> {
  if (!isRightHand(agent)) return null;
  return thinksFor(db, run).catch(() => null);
}

/**
 * Why its turn can't think on the plan now, beyond what any computer brain checks (null: it can): a runner that
 * can't lock the CLI down, or while "Atende outras pessoas" is off someone else's DM (`plan_not_shared`: their own
 * plan answers them) or a run nobody is behind (`plan_unattended`: no person's plan can answer it). `agent` is
 * `thinkingAgent`'s.
 */
export async function rightHandPlanRefusal(
  db: Executor,
  agent: Pick<Agent, "name" | "ownerUserId" | "planForOthers">,
  run: Pick<AgentRun, "orgId" | "id" | "triggerMessageId">,
  status: Pick<MachineStatus, "name" | "protocol" | "kind" | "executors"> | null,
): Promise<BrainUnavailability | null> {
  if (!agent.planForOthers) {
    const person = await thinksFor(db, run);
    if (!person) {
      return {
        code: "plan_unattended",
        message: `${agent.name} thinks with a plan that answers only its owner, and no person asked for this.`,
      };
    }
    if (person !== agent.ownerUserId) {
      return { code: "plan_not_shared", message: `${agent.name} thinks with a plan that answers only its owner.` };
    }
  }
  if (status && status.protocol < LOCKED_BRAIN_PROTOCOL) {
    return {
      code: "runner_outdated",
      message: `The runner on ${status.name} is too old for ${agent.name} to think there. ${runnerUpdateWay(status)}`,
    };
  }
  return null;
}

/**
 * The line its DM shows when its plan can't think (ADR 0137 §7): it never falls back to an API key, nor waits with a
 * spinner. Its computer asleep or paused, the plan at its limit (or only its model's, the region that model needs, or
 * that model switched off for the key: `scope`), a plan that answers only its owner (to someone else, or to a run no
 * person asked for), a program to update or turned off there, the plan's CLI not installed, or what any agent says.
 */
export function rightHandNoAiReason(code: string, scope?: ModelScope): NoAiCardReason {
  if (code === "machine_offline" || code === "machine_paused") return "computer_away";
  if (code === "plan_limit")
    return scope === "region"
      ? "model_region"
      : scope === "inactive"
        ? "plan_inactive"
        : scope === "off"
          ? "model_off"
          : scope === "model"
            ? "model_limit"
            : "plan_limit";
  if (code === "plan_not_shared" || code === "plan_not_owner") return "plan_not_shared";
  if (code === "plan_unattended") return "plan_unattended";
  if (code === "runner_outdated" || code === "codex_too_old") return "runner_outdated";
  if (code === "exec_disabled" || code === "tool_off") return "commands_off";
  if (code === "tools_not_locked") return "plan_tools";
  if (code === "no_computer" || code === "no_session") return "no_computer";
  if (code === "not_logged_in") return "not_signed_in";
  if (code === "cli_missing" || code.endsWith("_missing")) return "cli_missing";
  // Only a failure that may pass is left (a retryable one): its card offers "Responder agora" once it can think. The
  // plan's CLI failing is its own, not its computer's.
  return isCliFailure(code) ? "cli_failed" : "computer_failed";
}
