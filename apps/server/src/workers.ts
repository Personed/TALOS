import type {
  ApprovalPortal,
  ErrorReporter,
  KeyWrapper,
  LiveActivitySender,
  PubSub,
  SandboxLauncher,
} from "@talos/adapters";
import { autovacuum, type Database, ensureMessagePartitions, schema } from "@talos/db";
import { enqueueAccountContacts } from "@talos/engine/account-contacts";
import { expireAgentProposalAsks } from "@talos/engine/agent-proposals";
import { autoLinkTwins, syncAllTwins } from "@talos/engine/agent-twins";
import { aiGovernanceTick } from "@talos/engine/ai-governance/index";
import { backfillPortalTaskStatusesOnce, portalTasksTick } from "@talos/engine/approval-portal-tasks";
import { expireApprovals } from "@talos/engine/approvals";
import { purgeApps } from "@talos/engine/apps/grants";
import { purgeMcpSessions } from "@talos/engine/apps/mcp-sessions";
import { type ArtifactDeps, purgeDeletedArtifacts, trashExpiredDrafts } from "@talos/engine/artifacts";
import {
  type AuditCause,
  type AuditCheckpointSink,
  runAutomatically,
  signCheckpoints,
} from "@talos/engine/audit-chain";
import { enqueueAutonomyReport } from "@talos/engine/autonomy-report";
import { postAutonomyDigests } from "@talos/engine/brakes";
import { expireBrowserHandoffs } from "@talos/engine/browser/handoff";
import type { BrowserLive } from "@talos/engine/browser/live";
import { listenForRunCancels } from "@talos/engine/cancel";
import type { CarryDeps } from "@talos/engine/carry";
import { unloadIdleSessions } from "@talos/engine/cli-session/bindings";
import { sweepCompanyRequests } from "@talos/engine/company-requests";
import { reconcileComposioConnectors } from "@talos/engine/connectors/composio";
import { type ConnectorDeps, refreshNativeTokens } from "@talos/engine/connectors/connections";
import { createMcpEventManager } from "@talos/engine/connectors/mcp-events";
import { pollTelegramBots } from "@talos/engine/connectors/native/index";
import { purgeTelegramUpdates } from "@talos/engine/connectors/native/telegram";
import { expireConsultations } from "@talos/engine/consultations";
import { consolidateRunAt, enqueueIdleReflections } from "@talos/engine/context/consolidate";
import { enqueueIdleMemoryReviews } from "@talos/engine/context/memory-review";
import type { ContextDeps } from "@talos/engine/context/summaries";
import { sweepWidgetDrafts } from "@talos/engine/dashboards/service";
import type { DesktopControl } from "@talos/engine/desktop";
import { claimStuckPhoneSetups } from "@talos/engine/devices";
import { queueApprovalDigests } from "@talos/engine/email";
import { pruneEmailChanges } from "@talos/engine/email-change";
import { type FeedbackFileDeps, sweepFeedbackFiles } from "@talos/engine/feedback";
import { type HouseAi, settleHouseAiCharges } from "@talos/engine/house-ai";
import { sweepInstinctCheckIns } from "@talos/engine/instinct-check-in";
import { pruneJoinRequests } from "@talos/engine/invite-requests";
import { labelRoutingOutcomes, purgeJudgments } from "@talos/engine/jev-outcomes";
import { labelJudgmentTruths, refreshTunedBars, tuneThresholds } from "@talos/engine/jev-tuning";
import { purgeLiveActivities, syncLiveActivities } from "@talos/engine/live-activities";
import { recheckStuckPlans } from "@talos/engine/machine-accounts";
import type { MachineCaller } from "@talos/engine/machine-hub";
import type { MailDeps } from "@talos/engine/mail/accounts";
import { pollMailWatches, reconcileComposioAccounts, renewGoogleMailWatches } from "@talos/engine/mail/inbound";
import { type MarketplaceFeedSource, refreshMarketplaceFeed } from "@talos/engine/marketplace/feed-client";
import { pruneMessageClientIds } from "@talos/engine/messages";
import { wakeSnoozedNotifications } from "@talos/engine/notifications";
import { pruneOperatorEvents } from "@talos/engine/operator-events";
import {
  clearOldOutboxPayloads,
  createOutboxPump,
  enqueue,
  isHandback,
  type JobHandlers,
  LANE_SLOW_FOR_MS,
  LANE_SLOW_MS,
  type Lane,
  type LaneLimits,
  LOOP_LATE_MS,
  type OutboxJob,
  releaseJobs,
} from "@talos/engine/outbox";
import { refreshPlanModels } from "@talos/engine/plan-models";
import { sendForgottenMarks } from "@talos/engine/portal-client-page";
import { backfillListWeeks } from "@talos/engine/portal-list-weeks";
import { sweepProactiveRoutineEvents } from "@talos/engine/proactive-events";
import { expireQuestions } from "@talos/engine/questions";
import { recoverStaleRuns } from "@talos/engine/recovery";
import { ensureRightHandSkills } from "@talos/engine/right-hand-defaults";
import { enqueueRightHandChecks } from "@talos/engine/right-hand-lanes";
import { ensureRightHandRondas } from "@talos/engine/ronda";
import { startCooledRoutineRuns } from "@talos/engine/routine-events";
import { pruneRoutineHookCalls } from "@talos/engine/routine-hooks";
import { reapRoutineRuns } from "@talos/engine/routine-ledger";
import { fireDueRoutines } from "@talos/engine/routines";
import { sweepEndedInboxes } from "@talos/engine/run-inbox";
import { expireSecretRequests } from "@talos/engine/secrets";
import { provisionServerSandboxes, reconcileServerSandboxes } from "@talos/engine/server-sandbox";
import { enqueueSkillUpdates } from "@talos/engine/skill-updates";
import { sweepStalledRuns } from "@talos/engine/team-incidents";
import { enqueueVaultSyncs } from "@talos/engine/vault/sync";
import { sweepExpiredVoice, type VoiceDeps } from "@talos/engine/voice";
import { enqueueWaitlistContacts } from "@talos/engine/waitlist";
import type { WalletCharges } from "@talos/engine/wallet/charges";
import { forgetUnusedWalletRelayRegistrations } from "@talos/engine/wallet/relay";
import { purgeDeletedWikiPages } from "@talos/engine/wiki";
import { revisitOpenWork } from "@talos/engine/work-recovery";
import { reconcileWorks } from "@talos/engine/works";
import {
  enqueueOverdueAccountDeletions,
  enqueueOverdueDeletions,
  pruneDeletionCodes,
} from "@talos/engine/workspace-deletion";
import { enqueueWaitingResets } from "@talos/engine/workspace-reset";
import { isExpectedError } from "./http/errors";
import type { Logger } from "./logger";

/** What each lane's jobs are, as an alarm says it. */
const LANE_WORDS: Record<Lane, string> = {
  quick: "Quick jobs (messages' routing, notifications, emails)",
  long: "Agents' runs",
  background: "Routines",
};

/**
 * The alarm of a lane whose jobs kept waiting for a slot (`laneAlarm`): which lane, and what to do. A worker process
 * shares a PostgreSQL database; the built-in one belongs to one process.
 */
export function slowLaneMessage(lane: Lane, builtInDatabase = false) {
  const ms = LANE_SLOW_MS[lane];
  const wait = ms >= 60_000 ? `${ms / 60_000} minutes` : `${ms / 1000} s`;
  const what = builtInDatabase
    ? "raise OUTBOX_MAX_IN_FLIGHT, or move to PostgreSQL to add worker processes"
    : "add a worker process (SERVER_ROLE=worker) on the same database";
  return `${LANE_WORDS[lane]} waited over ${wait} for a slot for ${LANE_SLOW_FOR_MS / 60_000} minutes: ${what}`;
}

/** An id from a job's payload, never the rest of it (it can hold people's text). */
const idOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/**
 * A failed attempt of an outbox job, as an error line (so reported, with its kind and attempt) unless it is a worker
 * stopping, a refusal the engine expects, or a failure its code calls transient that will be tried again: one that
 * runs out of attempts is reported too.
 */
export function logJobFailure(log: Logger, job: OutboxJob, error: unknown, outcome: "retry" | "failed") {
  const transient = (error as { retryable?: unknown } | null)?.retryable === true && outcome === "retry";
  const quiet = isHandback(error) || isExpectedError(error) || transient;
  (quiet ? log.warn : log.error)("outbox job failed", {
    kind: job.kind,
    jobId: job.id,
    attempt: job.attempts,
    outcome,
    orgId: job.orgId ?? undefined,
    runId: idOf(job.payload.runId),
    agentId: idOf(job.payload.agentId),
    machineId: idOf(job.payload.machineId),
    error,
  });
}

export interface WorkerDeps {
  db: Database;
  /** Where the Marketplace's catalog over the internet comes from (docs/adr/doug-0151-marketplace-feed.md); null: none. */
  marketplaceFeed?: MarketplaceFeedSource | null;
  /**
   * `MACHINE_PROVISIONING=server`: starts each waiting workspace's runner on this host (docs/adr/doug-0068, addendum
   * 2026-11-27); absent otherwise.
   */
  sandboxes?: SandboxLauncher;
  handlers: JobHandlers;
  pubsub: PubSub;
  /** Memory jobs (idle reflection, nightly consolidation). */
  context?: ContextDeps;
  /** Drive files (purging deleted ones after 30 days). */
  artifacts?: ArtifactDeps;
  /** Feedback's pictures and videos (ADR 0160): the sweep under their purge jobs. */
  feedbackFiles?: FeedbackFileDeps;
  /** Voice recordings (deleting them past their retention, ADR 0100). */
  voice?: VoiceDeps;
  /** The house AI (docs/adr/doug-0047-house-ai.md): its calls the wallet didn't take are charged again. */
  house?: HouseAi | null;
  /** Doug Wallet's metered calls not yet charged (docs/adr/doug-0135-doug-wallet.md §6); null: not a direct server. */
  walletCharges?: WalletCharges | null;
  /** The voice sessions the wallet relay carries: the ones a restart lost, and charges not yet taken (§8.2, §8.3). */
  walletRelayVoice?: { sweep(): Promise<number> } | null;
  /** This server runs the wallet relay: registrations never used are forgotten after a day (§5). */
  walletRelayServe?: boolean;
  /** Approval reminder emails. */
  approvalDigest?: { publicUrl: string; afterHours: number };
  /** People's mailboxes (ADR 0038): IMAP polling for routines, and Composio account checks. */
  mail?: { deps: MailDeps; pollSeconds: number };
  /** The approval portal (ADR 9001): its cards and their tasks are kept in step; absent: no portal. */
  approvalPortal?: ApprovalPortal;
  /** The portal is this server's own (docs/adr/doug-0031): a workspace with no client has nothing put in step. */
  approvalPortalEmbedded?: boolean;
  /** Connectors of our own (ADR 0170): Telegram bots without a webhook are polled. */
  connectors?: ConnectorDeps;
  /** The agent browser's live view (ADR 0040): expired handoffs are told to its viewers. */
  browserLive?: BrowserLive;
  /** Connected computers: plans stuck at their limit are read again there (`recheckStuckPlans`). */
  machines?: Pick<MachineCaller, "call" | "status">;
  /** Agents' desktops (ADR 0058): the ones with an open handoff stay up. */
  desktops?: Pick<DesktopControl, "keepAlive">;
  /** The daily stall-and-noise report (`OPS_REPORT_EMAIL`); absent: none. */
  opsReport?: { to: string[]; publicUrl: string };
  /**
   * Job slots (`OUTBOX_MAX_IN_FLIGHT`, `OUTBOX_QUICK_SLOTS`), how far they grow (`laneLimits`) and the kinds left to
   * the app (a worker process: `APP_JOB_KINDS`); absent: the pump's own.
   */
  outbox?: { maxInFlight: number; quickSlots: number; limits?: LaneLimits; memoryBytes?: number; skipKinds?: string[] };
  /** While true, no long job is claimed here: a restart was announced (ADR doug-0005). */
  holdLong?: () => boolean;
  /** Error reports (ADR 0104): phones whose setup stays stuck on one step go there, one each. */
  errors?: ErrorReporter;
  /** The database is the built-in one (one process): the alarms advise what fits it. */
  builtInDatabase?: boolean;
  /**
   * Days a company's request from the page is kept after the team last moved it, when it never became an invitation
   * or a client (`COMPANY_REQUESTS_RETENTION_DAYS`); absent or 0: kept forever.
   */
  companyRequestsRetentionDays?: number;
  /**
   * What brings a connection or a skill into a workspace for a copy of an agent there (ADR doug-0013); absent, the
   * copies still sync, and what would need bringing is listed as missing.
   */
  carry?: CarryDeps;
  /** Live Activities straight to Apple (docs/adr/doug-0021-lock-screen.md); absent: none to keep up. */
  liveActivities?: LiveActivitySender | null;
  /**
   * The audit trail's daily checkpoints (docs/adr/doug-0152-auditable-ai-governance.md): the keys that seal the
   * server's signing key, and where a checkpoint also goes (`AUDIT_CHECKPOINT_SINK_URL`); absent: none signed.
   */
  auditCheckpoints?: {
    keys: { keyWrapper: KeyWrapper; keyWrappers: KeyWrapper[] };
    sink?: AuditCheckpointSink | null;
  };
  log: Logger;
  workerId?: string;
}

/** What a tick's audit rows say set them off, where it isn't a plain job (docs/adr/doug-0152-auditable-ai-governance.md). */
const TICK_CAUSES: Record<string, AuditCause> = {
  agentTwins: { type: "sync", id: "agent-twins" },
  routines: { type: "routine", id: null },
};

/** Pub/sub topic that wakes every instance's outbox worker (cross-replica, over LISTEN/NOTIFY). */
export const WAKE_TOPIC = "system:outbox-wake";

/** How often each background job runs. */
export const WORKER_INTERVALS_MS = {
  outbox: 1_000,
  /** The job slots follow what each lane waited since the last look (`OutboxPump.tune`). */
  outboxTune: 30_000,
  /** The beat that counts how often the process's timers fire late (`OutboxPump.tune`'s `lateBeats`). */
  loopBeat: 100,
  partitions: 24 * 3600_000,
  /**
   * The built-in database's tables past autovacuum's thresholds are vacuumed and analyzed: autovacuum's own
   * `autovacuum_naptime` (docs/adr/doug-0144-built-in-database-analyzes-its-tables.md,
   * docs/adr/doug-0145-built-in-database-vacuums-its-tables.md).
   */
  autovacuum: 60_000,
  approvals: 60_000,
  approvalDigest: 15 * 60_000,
  reflections: 10 * 60_000,
  consolidation: 24 * 3600_000,
  /** Often enough that the routines of one minute fire as the ramp their offsets make (`fireDueRoutines`). */
  routines: 5_000,
  /** Snoozed notifications whose time came back to the inbox. */
  notifications: 30_000,
  /** Runs whose worker died (deploy, crash): also once at boot. */
  recovery: 60_000,
  /** Ended runs still holding unread messages (safety net: they get a run of their own); routine runs left open. */
  inboxes: 30_000,
  /** Deleted files past 30 days lose their contents. */
  artifactPurge: 6 * 3600_000,
  /** Drafts past their time go to the trash (docs/adr/doug-0036-drive-folders.md). */
  drafts: 3600_000,
  /**
   * Whether the Marketplace feed is due (docs/adr/doug-0151-marketplace-feed.md): one UPDATE; the read itself is hourly,
   * sooner after a review on the server that serves it.
   */
  marketplaceFeed: 60_000,
  /**
   * Schedule lists made before a list held its own week take it once (`backfillListWeeks`): right after boot, never in
   * it; each list is marked, so once all are, the pass reads nothing.
   */
  listWeeks: 6 * 3600_000,
  /** House AI calls the wallet didn't take when made (docs/adr/doug-0047-house-ai.md). */
  houseAiCharges: 10 * 60_000,
  /** Doug Wallet's metered calls, summed per wallet and service into one charge (docs/adr/doug-0135-doug-wallet.md §6). */
  walletCharges: 20_000,
  walletRelayVoice: 60_000,
  walletRelayRegistrations: 3600_000,
  /** CLI sessions idle past their time read `unloaded` (docs/adr/doug-0068-agent-as-cli-session.md §2). */
  cliSessions: 60_000,
  /** Workspaces waiting for the computer this server starts for them (`MACHINE_PROVISIONING=server`). */
  serverSandboxes: 30_000,
  /** Server-hosted workspace computers wake quickly when wanted and sleep once idle. */
  serverSandboxSleep: 2_000,
  /** Feedback files their purge job missed (it failed for good, or its row went first). */
  feedbackFiles: 6 * 3600_000,
  /** Wiki pages in the trash past 30 days are removed with their history. */
  wikiPurge: 6 * 3600_000,
  voiceExpiry: 24 * 3600_000,
  /** How often watched folders (IMAP and native Gmail history) are looked at (`MAIL_POLL_SECONDS`). */
  mailPoll: 30_000,
  /** Gmail Pub/Sub watch renewal (watches expire after 7 days). */
  googleWatchRenew: 6 * 3600_000,
  /** The approval portal's cards and their tasks (ADR 9001 §11): a change on either side is on the other by then. */
  portalTasks: 20_000,
  /** Telegram bots on a server the internet doesn't reach: `getUpdates` (ADR 0170 §5). */
  telegramPoll: 30_000,
  /** MCP servers' event streams kept open and their leases renewed, and due polls run (docs/adr/doug-0159). */
  mcpEvents: 10_000,
  /** Long-lived tokens of our own connectors renewed before they end (Threads). */
  connectorTokens: 12 * 3600_000,
  /** What Telegram bots heard past 30 days. */
  telegramPurge: 6 * 3600_000,
  /** Composio accounts' state: mailboxes (expired → "Reconnect") and connectors marked to reconnect (working again → active). */
  mailReconcile: 15 * 60_000,
  /** Workspaces past their deletion's date that nothing keeps any more (a hold lifted, a job lost): also at boot. */
  deletions: 3600_000,
  /** The right hand's ronda for people who have none yet (ADR 9005 §6): who joined or came back. Also at boot. */
  rightHandRondas: 3600_000,
  /** Instinct mode's check-ins on questions left unanswered (docs/adr/doug-0080-instinct-mode.md). */
  instinctCheckIns: 3600_000,
  /** Access reviews due on their cadence, impact assessments asked for and overdue (docs/adr/doug-0152-auditable-ai-governance.md, part 2). */
  aiGovernance: 3600_000,
  /** Routing decisions' outcomes once their window passed, and judgments past 30 days (docs/adr/doug-0135-jev-outcomes.md). */
  jevOutcomes: 5 * 60_000,
  /** Time-based proactive routine events (calendar starting/ended, overdue tasks, stale/due-soon cards, unanswered WhatsApp). */
  proactiveEvents: 5 * 60_000,
  /** Yesterday's stall-and-noise report, queued for an hour after the UTC day ended (once per day: its dedupe key). */
  opsReport: 3600_000,
  /** AI apps' expired requests, tokens and unused registrations (ADR 0119). */
  apps: 3600_000,
  /** Alerts the autonomy brakes held as noise, posted as one digest per agent and conversation (ADR 0131 §5). */
  autonomyDigest: 10 * 60_000,
  /** Widget tests nobody confirmed within a day go, with their routines (ADR 0135 §16). */
  widgetDrafts: 3600_000,
  /** Skills that update by themselves: each workspace queued once a day (the date in the job's dedupe key). */
  skillUpdates: 3600_000,
  /** Vault connections last read over 10 minutes ago, queued once per 10-minute window (ADR 0144). */
  vaultSyncs: 5 * 60_000,
  /**
   * What the right hand does by itself: the day's and the week's cards of whoever's slot just passed (ADR 0137 §9; one
   * per person and day or week: its dedupe key), then each of its lanes' sweeps.
   */
  rightHand: 10 * 60_000,
  /** The coding plans' public lists of models, each replica for itself: also at boot. */
  planModels: 3600_000,
  /** Plans stuck at their limit, read again on their computers (each at most every 5 or 10 minutes). */
  planRechecks: 60_000,
  /** Phones whose setup sat on one step for 10 minutes, each reported once (`claimStuckPhoneSetups`). */
  phoneSetups: 60_000,
  /**
   * The copies of one agent across workspaces (ADR doug-0013): what trains one reaches the others by then. Only groups
   * with something new are synced; the owner's agents of the same handle are joined every tenth tick.
   */
  agentTwins: 60_000,
  /** Company requests the team never made a client, past their retention (LGPD, `COMPANY_REQUESTS_RETENTION_DAYS`). */
  companyRequests: 24 * 3600_000,
  /** Live Activities follow their runs (docs/adr/doug-0021-lock-screen.md): a change is on the lock screen by then. */
  liveActivities: 5_000,
  liveActivityPurge: 3600_000,
  /** Each workspace's audit chain head signed once a day, rows not yet chained chained first (docs/adr/doug-0152). */
  auditCheckpoints: 3600_000,
};

/**
 * Background jobs inside the server process (docs/adr/0005-postgres-outbox.md):
 * no separate worker deployment, no Redis. Every job is safe on several
 * replicas at once (outbox rows are claimed with SKIP LOCKED + lease;
 * partition creation takes an advisory lock).
 */
export function startWorkers(deps: WorkerDeps) {
  const { db, log } = deps;
  const workerId = deps.workerId ?? `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const timers: Timer[] = [];
  const ticks = new Map<string, () => Promise<void>>();
  let stopped = false;

  /** Runs `job` every `ms`, never overlapping with itself, logging failures. */
  const every = (name: string, ms: number, job: () => Promise<void>) => {
    let running = false;
    let again = false;
    const tick = async () => {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        // A tick is automatic work: its audit rows never name a person as the actor (docs/adr/doug-0152).
        await runAutomatically({ cause: TICK_CAUSES[name] ?? { type: "job", id: `tick:${name}` } }, job);
      } catch (error) {
        log.error("background job failed", { job: name, error });
      } finally {
        running = false;
        if (again) {
          again = false;
          void tick();
        }
      }
    };
    ticks.set(name, tick);
    timers.push(setInterval(tick, ms));
    void tick();
  };

  // A pool, not batches: a slow job (a long agent run) doesn't hold back the ones claimed after it, and quick jobs
  // keep slots of their own.
  const outboxPump = createOutboxPump(db, deps.handlers, {
    ...deps.outbox,
    ...(deps.holdLong ? { holdLong: deps.holdLong } : {}),
    workerId,
    onSlotFree: () => void ticks.get("outbox")?.(),
    onError: (job, error, outcome) => logJobFailure(log, job, error, outcome),
    // How long each job waited to be claimed (ADR 0053 §10): a person's run should never queue behind routines.
    onTiming: (name, ms, attrs) => log.debug(name, { ms, ...attrs }),
  });
  every("outbox", WORKER_INTERVALS_MS.outbox, async () => {
    while (!stopped && (await outboxPump.pump()) > 0) {}
  });
  // Beats that fired late since the last look at the slots, each beat a long block swallowed included: a busy
  // processor keeps them from growing. A count, so one pause (a full collection) doesn't hold them for a step.
  let lateBeats = 0;
  let beat = performance.now();
  timers.push(
    setInterval(() => {
      const now = performance.now();
      lateBeats += Math.floor(Math.max(0, now - beat - WORKER_INTERVALS_MS.loopBeat) / LOOP_LATE_MS);
      beat = now;
    }, WORKER_INTERVALS_MS.loopBeat),
  );
  every("outboxTune", WORKER_INTERVALS_MS.outboxTune, async () => {
    const t = await outboxPump.tune({ lateBeats });
    const lanes = { quick: t.quick, long: t.long, waits: t.waits, braked: t.braked, lateBeats };
    lateBeats = 0;
    if (t.resized) {
      log.info("job slots resized", lanes);
      void ticks.get("outbox")?.();
    }
    for (const lane of t.slow) {
      const message = slowLaneMessage(lane, deps.builtInDatabase);
      log.error(message, { job: "outbox", lane, ...lanes, error: new Error(message) });
    }
  });

  // With the apps' sessions on `/mcp` past their end (doug-0159).
  every("apps", WORKER_INTERVALS_MS.apps, async () => {
    await purgeApps(db);
    await purgeMcpSessions(db);
  });
  const errors = deps.errors;
  if (errors) {
    every("phoneSetups", WORKER_INTERVALS_MS.phoneSetups, async () => {
      const now = Date.now();
      for (const p of await claimStuckPhoneSetups(db)) {
        // One issue per platform and step: never the phone's name or serial.
        errors.capture(new Error(`Device setup stuck: ${p.platform} ${p.reason ?? p.state}`), {
          org_id: p.orgId,
          machine_id: p.machineId,
          phone_state: p.state,
          os_version: p.osVersion,
          waited_s: Math.round((now - p.stateSince.getTime()) / 1000),
        });
      }
    });
  }
  every("planModels", WORKER_INTERVALS_MS.planModels, () => refreshPlanModels());
  const machines = deps.machines;
  if (machines)
    every("planRechecks", WORKER_INTERVALS_MS.planRechecks, async () => {
      await recheckStuckPlans({ db, hub: machines });
    });
  let twinTicks = 0;
  every("agentTwins", WORKER_INTERVALS_MS.agentTwins, async () => {
    if (twinTicks++ % 10 === 0) {
      const joined = await autoLinkTwins(db);
      if (joined > 0) log.info("agents joined across workspaces", { groups: joined });
    }
    const synced = await syncAllTwins({ db, pubsub: deps.pubsub, carry: deps.carry });
    if (synced > 0) log.info("agent copies synced", { groups: synced });
  });
  every("skillUpdates", WORKER_INTERVALS_MS.skillUpdates, async () => {
    if ((await enqueueSkillUpdates(db)) > 0) void ticks.get("outbox")?.();
  });
  every("vaultSyncs", WORKER_INTERVALS_MS.vaultSyncs, async () => {
    if ((await enqueueVaultSyncs(db)) > 0) void ticks.get("outbox")?.();
  });
  every("partitions", WORKER_INTERVALS_MS.partitions, async () => {
    const created = await ensureMessagePartitions(db);
    if (created > 0) log.info("created message partitions", { created });
    // Old send ids (idempotent resends) are no longer needed.
    const pruned = await pruneMessageClientIds(db);
    if (pruned > 0) log.info("pruned message client ids", { pruned });
    const events = await pruneOperatorEvents(db);
    if (events > 0) log.info("pruned operator events", { pruned: events });
    const cleared = await clearOldOutboxPayloads(db);
    if (cleared > 0) log.info("cleared old job contents", { cleared });
    const calls = await pruneRoutineHookCalls(db);
    if (calls > 0) log.info("pruned webhook calls", { pruned: calls });
    // Requests to join answered or run out 90 days ago go; notices with nothing left waiting close (ADR 0068).
    const requests = await pruneJoinRequests({ db, pubsub: deps.pubsub });
    if (requests > 0) log.info("pruned join requests", { pruned: requests });
  });

  // No autovacuum runs in the built-in database (PGlite): its vacuum and analyze run here, as Postgres's autovacuum
  // decides them (docs/adr/doug-0144-built-in-database-analyzes-its-tables.md,
  // docs/adr/doug-0145-built-in-database-vacuums-its-tables.md). A Postgres server's own autovacuum does it there.
  if (deps.builtInDatabase)
    every("autovacuum", WORKER_INTERVALS_MS.autovacuum, async () => {
      const round = await autovacuum(db);
      if (round.retargeted.length + round.vacuumed.length + round.analyzed.length > 0)
        log.debug("autovacuum", { ...round });
    });

  every("deletions", WORKER_INTERVALS_MS.deletions, async () => {
    await pruneDeletionCodes(db);
    await pruneEmailChanges(db);
    const accounts = await enqueueOverdueAccountDeletions(db);
    const due = await enqueueOverdueDeletions(db);
    const resets = await enqueueWaitingResets(db);
    if (due + accounts + resets > 0) {
      log.info("workspace deletions due", { due, accounts, resets });
      void ticks.get("outbox")?.();
    }
  });

  // The LGPD's retention of the page's company requests: the ones the team never invited or made a client. The
  // address' confirmation is part of it: a request nobody confirmed goes once its link has expired.
  every("companyRequests", WORKER_INTERVALS_MS.companyRequests, async () => {
    const { swept } = await sweepCompanyRequests(db, deps.companyRequestsRetentionDays ?? 0);
    if (swept > 0) log.info("old company requests deleted", { swept });
  });

  every("listWeeks", WORKER_INTERVALS_MS.listWeeks, async () => {
    // A batch at a time until every list is marked.
    let looked = 0;
    for (let n = await backfillListWeeks(db); n > 0 && !stopped; n = await backfillListWeeks(db)) looked += n;
    if (looked > 0) log.info("schedule lists given their week", { lists: looked });
  });

  every("rightHandRondas", WORKER_INTERVALS_MS.rightHandRondas, async () => {
    const made = await ensureRightHandRondas(db);
    if (made > 0) log.info("right hand rondas on", { made });
    // Its house skills, once per right hand (docs/adr/doug-0041-doug-defaults.md).
    const given = await ensureRightHandSkills(db);
    if (given > 0) log.info("right hand house skills given", { given });
  });

  every("instinctCheckIns", WORKER_INTERVALS_MS.instinctCheckIns, async () => {
    const sent = await sweepInstinctCheckIns({ db, pubsub: deps.pubsub });
    if (sent > 0) log.info("instinct check-ins sent", { sent });
  });

  every("aiGovernance", WORKER_INTERVALS_MS.aiGovernance, async () => {
    const done = await aiGovernanceTick({ db, pubsub: deps.pubsub });
    if (done.opened > 0 || done.asked > 0 || done.overdue > 0) log.info("ai governance", done);
  });

  every("jevOutcomes", WORKER_INTERVALS_MS.jevOutcomes, async () => {
    const labeled = await labelRoutingOutcomes(db);
    const truths = await labelJudgmentTruths(db);
    const purged = await purgeJudgments(db);
    if (labeled > 0 || truths > 0 || purged > 0) log.info("jev outcomes", { labeled, truths, purged });
    // Each kind's bar, tuned once a week from its truths, and read into this replica on every tick.
    for (const t of await tuneThresholds(db))
      log.info("jev bar tuned", {
        kind: t.kind,
        from: t.from,
        to: t.to,
        suggested: t.suggestion.bar,
        labeled: t.suggestion.labeled,
      });
    await refreshTunedBars(db);
  });

  every("approvals", WORKER_INTERVALS_MS.approvals, async () => {
    const expired = await expireApprovals({ db, pubsub: deps.pubsub });
    if (expired > 0) log.info("approvals expired", { expired });
  });

  every("questions", WORKER_INTERVALS_MS.approvals, async () => {
    const expired = await expireQuestions({ db, pubsub: deps.pubsub });
    if (expired > 0) log.info("agent questions expired", { expired });
  });

  every("browserHandoffs", WORKER_INTERVALS_MS.approvals, async () => {
    const expired = await expireBrowserHandoffs(deps.browserLive?.handoffDeps ?? { db, pubsub: deps.pubsub });
    if (expired > 0) log.info("browser handoffs expired", { expired });
    // A page or a desktop a person was asked to work in stays open past the runner's idle shutdown.
    await deps.browserLive?.keepAlive();
    await deps.desktops?.keepAlive();
  });

  every("consultations", WORKER_INTERVALS_MS.approvals, async () => {
    const expired = await expireConsultations({ db, pubsub: deps.pubsub });
    if (expired > 0) log.info("agent consultations expired", { expired });
    const asks = await expireAgentProposalAsks({ db, pubsub: deps.pubsub });
    if (asks > 0) log.info("expired agent proposals left the inbox", { asks });
  });

  every("secrets", WORKER_INTERVALS_MS.approvals, async () => {
    const expired = await expireSecretRequests({ db, pubsub: deps.pubsub });
    if (expired > 0) log.info("secret requests expired", { expired });
  });

  let bootRecoveryPending = true;
  every("recovery", WORKER_INTERVALS_MS.recovery, async () => {
    const r = await recoverStaleRuns(
      { db, pubsub: deps.pubsub },
      { onError: (runId, error) => log.warn("a stale run couldn't be recovered", { runId, error: String(error) }) },
    );
    if (r.resumed.length + r.failed.length + r.requeued.length > 0) log.info("stale runs recovered", r);
    // Revisit open/interrupted works & runs left behind by a restart/deploy or computer drop (ADR 0121 addendum).
    const trigger = bootRecoveryPending ? "boot" : "sweep";
    bootRecoveryPending = false;
    const rev = await revisitOpenWork({ db, pubsub: deps.pubsub }, { trigger });
    if (
      rev.resumedRuns.length +
        rev.continuedRuns.length +
        rev.reopenedWorks.length +
        rev.kickedWorks.length +
        rev.kickedWakes.length >
      0
    ) {
      log.info("open works revisited by recovery sweep", { trigger, ...rev });
    }
    // Long work whose run ended without closing it (a crash between the two) gets its end, once (ADR 0121 §7).
    const closed = await reconcileWorks({ db, pubsub: deps.pubsub });
    if (closed > 0) log.warn("background works closed by the sweep", { works: closed });
    // Active non-background runs idle past 20 minutes fail as stalled and alert Doug cleanly.
    const { stalled } = await sweepStalledRuns({ db, pubsub: deps.pubsub });
    if (stalled.length > 0) log.warn("stalled runs failed and reported", { stalled });
  });

  every("inboxes", WORKER_INTERVALS_MS.inboxes, async () => {
    const swept = await sweepEndedInboxes({ db, pubsub: deps.pubsub });
    if (swept > 0) log.warn("unread messages of ended runs handed on", { runs: swept });
    // Routine runs left open by an ending that didn't close them, or whose job died (ADR 0053 §5).
    const reaped = await reapRoutineRuns({ db, pubsub: deps.pubsub });
    if (reaped > 0) log.warn("routine runs closed by the reaper", { runs: reaped });
  });

  const house = deps.house;
  if (house) {
    every("houseAiCharges", WORKER_INTERVALS_MS.houseAiCharges, async () => {
      const charged = await settleHouseAiCharges(db, house);
      if (charged > 0) log.info("house AI calls charged late", { calls: charged });
    });
  }

  const walletCharges = deps.walletCharges;
  if (walletCharges) {
    every("walletCharges", WORKER_INTERVALS_MS.walletCharges, async () => {
      const sent = await walletCharges.settle();
      if (sent.batches > 0) log.info("Doug Wallet charges sent", sent);
    });
  }

  const relayVoice = deps.walletRelayVoice;
  if (relayVoice) {
    every("walletRelayVoice", WORKER_INTERVALS_MS.walletRelayVoice, async () => {
      const settled = await relayVoice.sweep();
      if (settled > 0) log.info("wallet relay voice sessions settled late", { sessions: settled });
    });
  }

  if (deps.walletRelayServe) {
    every("walletRelayRegistrations", WORKER_INTERVALS_MS.walletRelayRegistrations, async () => {
      const gone = await forgetUnusedWalletRelayRegistrations(db);
      if (gone > 0) log.info("wallet relay: registrations never used forgotten", { installations: gone });
    });
  }

  const sandboxes = deps.sandboxes;
  if (sandboxes) {
    every("serverSandboxes", WORKER_INTERVALS_MS.serverSandboxes, async () => {
      const { started } = await provisionServerSandboxes({ db, launcher: sandboxes });
      if (started.length > 0) log.info("workspace computers started on this server", { workspaces: started.length });
    });
    every("serverSandboxSleep", WORKER_INTERVALS_MS.serverSandboxSleep, async () => {
      const { slept, waking, errors } = await reconcileServerSandboxes({
        db,
        launcher: sandboxes,
        pubsub: deps.pubsub,
      });
      if (slept.length > 0) log.info("idle workspace computers put to sleep", { workspaces: slept.length });
      if (waking.length > 0) log.info("workspace computers waking", { workspaces: waking.length });
      for (const error of errors) log.warn("workspace computer sleep/wake failed", { error });
    });
  }

  every("cliSessions", WORKER_INTERVALS_MS.cliSessions, async () => {
    const unloaded = await unloadIdleSessions(db);
    if (unloaded.length > 0) log.info("idle CLI sessions unloaded", { sessions: unloaded.length });
  });

  const files = deps.artifacts;
  if (files) {
    every("artifactPurge", WORKER_INTERVALS_MS.artifactPurge, async () => {
      const purged = await purgeDeletedArtifacts(files);
      if (purged > 0) log.info("deleted files purged", { versions: purged });
    });
    every("drafts", WORKER_INTERVALS_MS.drafts, async () => {
      const trashed = await trashExpiredDrafts(files);
      if (trashed > 0) log.info("drafts past their time trashed", { files: trashed });
    });
    const feed = deps.marketplaceFeed;
    if (feed) {
      every("marketplaceFeed", WORKER_INTERVALS_MS.marketplaceFeed, async () => {
        const read = await refreshMarketplaceFeed({ db, blobs: files.blobs, pubsub: deps.pubsub }, feed);
        if (read.outcome === "updated") log.info("marketplace feed read", read);
        else if (read.outcome !== "not_due" && read.outcome !== "unchanged")
          log.warn("marketplace feed not read", read);
      });
    }
  }

  const feedbackFiles = deps.feedbackFiles;
  if (feedbackFiles) {
    every("feedbackFiles", WORKER_INTERVALS_MS.feedbackFiles, async () => {
      const swept = await sweepFeedbackFiles(feedbackFiles);
      if (swept > 0) log.info("feedback files past their time swept", { files: swept });
    });
  }

  const liveSender = deps.liveActivities;
  if (liveSender) {
    every("liveActivities", WORKER_INTERVALS_MS.liveActivities, async () => {
      await syncLiveActivities({ db, sender: liveSender });
    });
    every("liveActivityPurge", WORKER_INTERVALS_MS.liveActivityPurge, () => purgeLiveActivities(db));
  }
  const connectors = deps.connectors;
  if (connectors) {
    every("telegramPoll", WORKER_INTERVALS_MS.telegramPoll, async () => {
      const fired = await pollTelegramBots(connectors);
      if (fired > 0) void ticks.get("outbox")?.();
    });
  }
  if (connectors) {
    // Threads' 60-day tokens no call renewed in time (ADR 0170 §3).
    every("connectorTokens", WORKER_INTERVALS_MS.connectorTokens, async () => {
      const renewed = await refreshNativeTokens(connectors);
      if (renewed > 0) log.info("connector tokens renewed", { renewed });
    });
  }
  every("telegramPurge", WORKER_INTERVALS_MS.telegramPurge, () => purgeTelegramUpdates(db));
  const checkpoints = deps.auditCheckpoints;
  if (checkpoints) {
    every("auditCheckpoints", WORKER_INTERVALS_MS.auditCheckpoints, async () => {
      await signCheckpoints(db, { ...checkpoints, log: (line, data) => log.warn(line, data) });
    });
  }
  // Connected MCP servers' notifications for the routines listening to them (docs/adr/doug-0159-mcp-events.md): each
  // stream held by one replica under a lease renewed here, and the polls that are due.
  const mcpEvents = connectors
    ? createMcpEventManager({
        ...connectors,
        owner: `mcp-events-${workerId}`,
        log,
        onEvent: () => void ticks.get("outbox")?.(),
      })
    : null;
  if (mcpEvents) every("mcpEvents", WORKER_INTERVALS_MS.mcpEvents, async () => void (await mcpEvents.tick()));

  every("wikiPurge", WORKER_INTERVALS_MS.wikiPurge, async () => {
    const purged = await purgeDeletedWikiPages(db);
    if (purged > 0) log.info("wiki pages past the trash purged", { pages: purged });
  });

  every("widgetDrafts", WORKER_INTERVALS_MS.widgetDrafts, async () => {
    const swept = await sweepWidgetDrafts({ db, pubsub: deps.pubsub });
    if (swept > 0) log.info("unconfirmed widget tests deleted", { swept });
  });

  every("autonomyDigest", WORKER_INTERVALS_MS.autonomyDigest, async () => {
    const posted = await postAutonomyDigests({ db, pubsub: deps.pubsub });
    if (posted > 0) log.info("noise digests posted", { posted });
  });

  const voice = deps.voice;
  if (voice) {
    every("voiceExpiry", WORKER_INTERVALS_MS.voiceExpiry, async () => {
      const { swept, failed } = await sweepExpiredVoice(voice);
      if (swept + failed > 0) log.info("expired voice recordings deleted", { swept, failed });
    });
  }

  every("notifications", WORKER_INTERVALS_MS.notifications, async () => {
    const woke = await wakeSnoozedNotifications({ db, pubsub: deps.pubsub });
    if (woke > 0) log.info("snoozed notifications back", { woke });
  });

  every("rightHand", WORKER_INTERVALS_MS.rightHand, async () => {
    if ((await enqueueRightHandChecks(db)) > 0) void ticks.get("outbox")?.();
  });

  every("routines", WORKER_INTERVALS_MS.routines, async () => {
    const fired = await fireDueRoutines({ db, pubsub: deps.pubsub });
    // Events a routine gathered during its cooldown, once it is over (docs/adr/doug-0128-finite-routines-and-cooldown.md).
    const cooled = await startCooledRoutineRuns({ db });
    if (fired + cooled > 0) log.info("routines fired", { fired, cooled });
  });

  every("proactiveEvents", WORKER_INTERVALS_MS.proactiveEvents, async () => {
    const r = await sweepProactiveRoutineEvents({ db });
    const total =
      r.calendarStartingSoon +
      r.calendarEnded +
      r.issueOverdue +
      r.kanbanDueSoon +
      r.kanbanStale +
      r.whatsappUnanswered;
    if (total > 0) {
      log.info("proactive routine events fired", { ...r, total });
      void ticks.get("outbox")?.();
    }
  });

  const mail = deps.mail;
  if (mail?.deps.mail?.imap || mail?.deps.mail?.google) {
    every("mailPoll", Math.min(WORKER_INTERVALS_MS.mailPoll, mail.pollSeconds * 1000), async () => {
      const r = await pollMailWatches(mail.deps, { intervalMs: mail.pollSeconds * 1000, concurrency: 5 });
      if (r.fired > 0) {
        log.info("mail routines fired", r);
        void ticks.get("outbox")?.();
      } else if (r.failed > 0) log.warn("mail polls failed", r);
    });
  }
  const pubsubTopic = mail?.deps.pubsubTopic;
  if (mail && pubsubTopic && mail.deps.mail?.google?.watch) {
    every("googleWatchRenew", WORKER_INTERVALS_MS.googleWatchRenew, async () => {
      const r = await renewGoogleMailWatches(mail.deps, pubsubTopic);
      if (r.failed > 0) log.warn("google gmail watch renewal failed", r);
    });
  }
  const composio = mail?.deps.mail?.composio;
  if (mail && composio) {
    every("mailReconcile", WORKER_INTERVALS_MS.mailReconcile, async () => {
      const r = await reconcileComposioAccounts(mail.deps);
      for (const failure of r.failed) log.warn("mail account check failed", failure);
      const connectors = await reconcileComposioConnectors(db, composio.client);
      if (connectors.healed > 0) log.info("connectors working again at Composio", { healed: connectors.healed });
      for (const failure of connectors.failed) log.warn("connector account check failed", failure);
    });
  }

  const portal = deps.approvalPortal;
  if (portal) {
    // One-off idempotent backfill after boot: logs dry-run counts first, then aligns existing portal task statuses
    // without blocking boot (docs/adr/doug-0102-portal-task-status-sync.md).
    void backfillPortalTaskStatusesOnce(
      { db, pubsub: deps.pubsub, log, embedded: Boolean(deps.approvalPortalEmbedded) },
      portal,
    ).catch((error) => log.warn("approval portal: task status backfill failed", { error: String(error) }));
    every("portalTasks", WORKER_INTERVALS_MS.portalTasks, async () => {
      const r = await portalTasksTick(
        { db, pubsub: deps.pubsub, log, embedded: Boolean(deps.approvalPortalEmbedded) },
        portal,
      );
      if (r && r.created + r.toTasks + r.toCards + r.changes.length > 0) {
        log.info("approval portal: cards and tasks put in step", {
          created: r.created,
          toTasks: r.toTasks,
          toCards: r.toCards,
          stages: r.changes.length,
        });
        void ticks.get("outbox")?.();
      }
    });
    if (deps.approvalPortalEmbedded) {
      // Marks a client left unsent go by themselves (docs/adr/doug-0105-client-portal-loop.md §4).
      every("portalDrafts", WORKER_INTERVALS_MS.portalTasks, async () => {
        const sent = await sendForgottenMarks({ db, wake: () => void ticks.get("portalTasks")?.() });
        if (sent > 0) log.info("approval portal: a client's unsent marks went by themselves", { posts: sent });
      });
    }
  }

  const ops = deps.opsReport;
  if (ops) every("opsReport", WORKER_INTERVALS_MS.opsReport, () => enqueueAutonomyReport(db, ops));

  const digest = deps.approvalDigest;
  if (digest) {
    every("approvalDigest", WORKER_INTERVALS_MS.approvalDigest, async () => {
      const queued = await queueApprovalDigests(db, digest.publicUrl, digest.afterHours);
      if (queued > 0) log.info("approval reminder emails queued", { queued });
    });
  }

  const context = deps.context;
  if (context) {
    every("reflections", WORKER_INTERVALS_MS.reflections, async () => {
      const queued = await enqueueIdleReflections(context);
      if (queued > 0) log.info("idle threads queued for reflection", { queued });
      const reviews = await enqueueIdleMemoryReviews(context);
      if (reviews > 0) log.info("idle conversations queued for memory review", { reviews });
    });
    // One consolidation job per organization per day (dedupe key = org + date: replicas don't double it), spread
    // over hours: they share the long lane with agent runs.
    every("consolidation", WORKER_INTERVALS_MS.consolidation, async () => {
      const now = new Date();
      const day = now.toISOString().slice(0, 10);
      for (const org of await db.select({ id: schema.organizations.id }).from(schema.organizations)) {
        await enqueue(db, {
          orgId: org.id,
          kind: "context.consolidate",
          payload: {},
          dedupeKey: `context.consolidate:${org.id}:${day}`,
          runAt: consolidateRunAt(org.id, now),
        });
      }
    });
  }

  // Confirmed waiting list entries from before contacts were synced (no-op for the rest: dedupe key).
  void enqueueWaitlistContacts(db).catch((error) =>
    log.error("background job failed", { job: "waitlistContacts", error }),
  );
  // Accounts from before contacts were synced (no-op for the rest: dedupe key).
  void enqueueAccountContacts(db).catch((error) =>
    log.error("background job failed", { job: "accountContacts", error }),
  );

  const offWake = deps.pubsub.subscribe(WAKE_TOPIC, () => void ticks.get("outbox")?.());
  // A person canceled a run: the instance executing it aborts it.
  const offCancel = listenForRunCancels(deps.pubsub);

  return {
    /** Process the outbox now instead of waiting for the next interval. */
    wake() {
      void ticks.get("outbox")?.();
    },
    /** Wake this instance and every other one (after a commit that enqueued work). */
    wakeAll() {
      void ticks.get("outbox")?.();
      void deps.pubsub.publish(WAKE_TOPIC, { type: "wake" }).catch(() => {});
    },
    stop() {
      stopped = true;
      offWake();
      offCancel();
      for (const timer of timers) clearInterval(timer);
      void mcpEvents?.stop().catch(() => {});
    },
    /** Long jobs (agents' runs, routines…) running here now. */
    longInFlight: () => outboxPump.longInFlight(),
    /**
     * After `stop`: waits for the jobs running here to finish, until `until` settles, then hands the rest back to
     * the queue, due at once for the next instance. Returns how many went back.
     */
    async drain(until: Promise<unknown>) {
      await Promise.race([outboxPump.idle(), until]);
      return releaseJobs(db, workerId);
    },
  };
}
