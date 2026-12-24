import { afterEach, describe, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@talos/adapters";
import { and, desc, eq, schema } from "@talos/db";
import {
  addRunStep,
  type Brain,
  type BrainEvent,
  type BrainTurn,
  clearPlanLimits,
  createAgent,
  createJobHandlers,
  drainOutbox,
  endWork,
  insertMessage,
  listMessages,
  type MachineStatus,
  moveToBackground,
  postPersonMessage,
  postWorkUpdate,
  revisitOpenWork,
  WORK_RECOVERY_STALE_MS,
  workView,
} from "../src";
import { decideTurnEnd, hasUnrecoveredFailure, type RunStepSummary, type TurnEnd } from "../src/continuation";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`Expected ${label} to be defined`);
  return value;
}

let f: Fixture | null = null;
afterEach(async () => {
  clearPlanLimits();
  if (f) {
    await f.close();
    f = null;
  }
});

const RUNNER = {
  hostname: "maus-rbx",
  os: "linux" as const,
  arch: "x64",
  version: "0.8.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/home/agent/work",
};

const statusOf = (machineId: string, over: Partial<MachineStatus> = {}): MachineStatus => ({
  id: machineId,
  orgId: "org",
  name: "maus-rbx",
  online: true,
  execAllowed: true,
  os: "linux",
  protocol: MACHINE_PROTOCOL_VERSION,
  executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
  ...over,
});

async function computerAgent(fx: Fixture, agentId = fx.agent.id) {
  const deps = { db: fx.db, pubsub: fx.pubsub, publicUrl: "https://agentes.chat" };
  const paired = await pairMachine(deps, fx.owner.id, fx.org.id, { name: "maus-rbx", ...RUNNER, exec: true });
  await fx.db
    .update(schema.agents)
    .set({ machineId: paired.machineId, brain: "claude_code" })
    .where(eq(schema.agents.id, agentId));
  return paired.machineId;
}

function scriptedComputerBrain(script: (n: number, turn: BrainTurn) => AsyncIterable<BrainEvent> | BrainEvent[]) {
  const seen: BrainTurn[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      const n = seen.length;
      seen.push({ ...turn, system: "", messages: [] });
      yield* script(n, turn) as AsyncIterable<BrainEvent>;
    },
  };
  return { brain, seen };
}

const post = (fx: Fixture, body: string) =>
  postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, { body });

const timeline = (fx: Fixture) => listMessages(fx.db, fx.owner.id, fx.org.id, fx.general.id);

describe("continuation controller: nothing_to_judge after failures (ADR 0097 / ADR 0121)", () => {
  const baseTurn = (over: Partial<TurnEnd> = {}): TurnEnd => ({
    state: { count: 0 },
    kind: "conversation",
    executed: 0,
    bound: null,
    quiet: false,
    decided: null,
    unanswered: false,
    unreached: "",
    judged: "",
    mission: false,
    wakesLater: async () => false,
    verdict: async () => "done",
    ...over,
  });

  test("reproduces the exact production step sequence: 3x brain_dropped + 2x brain_unavailable + empty end_turn NEVER ends done", async () => {
    const productionSteps: RunStepSummary[] = [
      { kind: "tool_call", data: { name: "Bash", input: { command: "python3 render.py" } } },
      {
        kind: "error",
        data: { code: "machine_offline", reason: "brain_dropped", executed: ["Bash (python3 render.py)"] },
      },
      {
        kind: "error",
        data: { code: "machine_offline", reason: "brain_dropped", executed: ["Bash (python3 render.py)"] },
      },
      {
        kind: "error",
        data: { code: "machine_offline", reason: "brain_dropped", executed: ["Bash (python3 render.py)"] },
      },
      {
        kind: "error",
        data: { code: "machine_offline", reason: "brain_unavailable", message: "Claude Code on maus-rbx is offline." },
      },
      {
        kind: "error",
        data: { code: "machine_offline", reason: "brain_unavailable", message: "Claude Code on maus-rbx is offline." },
      },
      { kind: "model_call", data: { turn: 1, stopReason: "end_turn" } },
    ];

    expect(hasUnrecoveredFailure(productionSteps)).toBe(true);
    const decision = await decideTurnEnd(baseTurn({ recentSteps: productionSteps }));
    expect(decision).toEqual({ outcome: "interrupted", rule: "failed_after_error" });
    expect(decision.outcome).not.toBe("done");
    expect(decision.rule).not.toBe("nothing_to_judge");

    // Even when no judge is configured (`verdict: null`), it still never ends `done` / `no_judge`.
    const withoutJudge = await decideTurnEnd(baseTurn({ verdict: null, recentSteps: productionSteps }));
    expect(withoutJudge).toEqual({ outcome: "interrupted", rule: "failed_after_error" });
  });

  test("clean empty turn with no prior error keeps nothing_to_judge, and a real reply clears earlier errors", async () => {
    expect(hasUnrecoveredFailure([{ kind: "model_call", data: { turn: 1, stopReason: "end_turn" } }])).toBe(false);
    expect(await decideTurnEnd(baseTurn())).toEqual({ outcome: "done", rule: "nothing_to_judge" });

    const recoveredSteps: RunStepSummary[] = [
      { kind: "error", data: { code: "machine_offline", reason: "brain_dropped", executed: ["Bash"] } },
      { kind: "message", data: { messageId: "m-1" } },
    ];
    expect(hasUnrecoveredFailure(recoveredSteps)).toBe(false);
  });
});

describe("executor + background work: computer drops never close work as Concluído", () => {
  test("exact production sequence: drops + offline + empty end_turn pauses work as waiting_computer, posts honest drop/resume notices once, then finishes", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    let online = true;
    const offline = {
      type: "error" as const,
      code: "machine_offline",
      message: "Claude Code on maus-rbx is offline.",
      retryable: true,
    };

    const { brain, seen } = scriptedComputerBrain(async function* (n) {
      if (n === 0) {
        // Move run to background work on first turn, do work, then drop!
        const [run] = await fx.db.select().from(schema.agentRuns);
        await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, must(run, "run").id, {
          how: "agent",
          title: "Gerar relatório mensal",
          say: "Vou cuidar disso.",
        });
        yield {
          type: "tool_call",
          id: "t-1",
          name: "Bash",
          input: { command: "python3 build_report.py" },
          executed: { content: "step 1 ok" },
        };
        online = false;
        yield offline;
        return;
      }
      if (n === 1 || n === 2) {
        // Drops 2 and 3.
        online = false;
        yield offline;
        return;
      }
      if (n === 3) {
        // Empty end_turn after errors — the exact production bug trigger!
        yield { type: "done", text: "" };
        return;
      }
      // After recovery: produces the real final result.
      yield { type: "done", text: "Relatório pronto e revisado." };
    });

    const handlers = createJobHandlers({
      ...fx.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { online }) },
      computerDropGraceMs: 0,
      computerBlipWaitMs: 0,
      workRecoveryBackoffMs: [0, 0, 0, 0, 0],
    });

    await post(fx, "@dev gere o relatório mensal");
    await drainOutbox(fx.db, handlers);

    // Machine is offline after turn 0 drop -> drop grace runs -> brainUnavailable runs -> posts honest drop notice once!
    const [work1] = await fx.db.select().from(schema.agentWorks);
    expect(work1?.status).toBe("live");
    expect(work1?.finishedAt).toBeNull();

    const viewWhileOffline = await workView(fx.db, fx.org.id, must(work1, "work1").id);
    expect(viewWhileOffline?.state).toBe("waiting_computer");
    expect(viewWhileOffline?.retrying).toBe(true);

    // Reconnect and let turns 1, 2 (more drops) and turn 3 (empty end_turn after drops!) run.
    online = true;
    await revisitOpenWork({ db: f.db, pubsub: f.pubsub }, { machineId, trigger: "reconnect" });
    await drainOutbox(f.db, handlers, { maxBatches: 1 }); // turn 1 drops (online=false)
    await drainOutbox(f.db, handlers); // drop_grace sees offline

    online = true;
    await revisitOpenWork({ db: f.db, pubsub: f.pubsub }, { machineId, trigger: "reconnect" });
    await drainOutbox(f.db, handlers, { maxBatches: 1 }); // turn 2 drops (online=false)
    await drainOutbox(f.db, handlers); // drop_grace sees offline

    // Reconnect again: turn 3 returns EMPTY end_turn!
    // Must NEVER end as `done` or post `work_end_done` ("Concluído")!
    online = true;
    await revisitOpenWork({ db: f.db, pubsub: f.pubsub }, { machineId, trigger: "reconnect" });
    await drainOutbox(f.db, handlers, { maxBatches: 1 }); // turn 3 empty end_turn -> pauses work for recovery!

    const [workAfterEmpty] = await f.db.select().from(schema.agentWorks);
    expect(workAfterEmpty?.status).toBe("live");
    expect(workAfterEmpty?.finishedAt).toBeNull();
    const msgsAfterEmpty = await timeline(f);
    expect(msgsAfterEmpty.some((m) => m.meta.bodyCode === "work_end_done")).toBe(false);
    // Honest drop notice posted ONCE (no spam across repeated drops/reconnects).
    expect(msgsAfterEmpty.filter((m) => m.meta.bodyCode === "work_computer_dropped")).toHaveLength(1);

    // Continuation step recorded `interrupted` / `failed_after_error`, NOT `done` / `nothing_to_judge`.
    const steps = await f.db.select().from(schema.agentRunSteps);
    const contSteps = steps.filter((s) => s.kind === "context" && s.data.continuation);
    expect(contSteps.some((s) => (s.data.continuation as { rule?: string }).rule === "failed_after_error")).toBe(true);
    expect(contSteps.some((s) => (s.data.continuation as { rule?: string }).rule === "nothing_to_judge")).toBe(false);

    // Now let the scheduled backoff retry finish turn 4 with the real result!
    await drainOutbox(f.db, handlers);
    const [workDone] = await f.db.select().from(schema.agentWorks);
    expect(workDone?.status).toBe("done");
    const finalMsgs = await timeline(f);
    expect(finalMsgs.some((m) => m.body === "Relatório pronto e revisado.")).toBe(true);
    expect(finalMsgs.some((m) => m.meta.bodyCode === "work_end_done")).toBe(false);
    // Resume notice posted ONCE (no spam).
    expect(finalMsgs.filter((m) => m.meta.bodyCode === "work_computer_resumed")).toHaveLength(1);
    expect(seen.length).toBe(5);
  });

  test("a restart of ours cuts the turn: it resumes as the computer reconnects, not when the grace ends, and an empty turn with the computer online says nothing about it being gone", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    let online = true;
    const { brain, seen } = scriptedComputerBrain(async function* (n) {
      if (n === 0) {
        const [run] = await fx.db.select().from(schema.agentRuns);
        await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, must(run, "run").id, {
          how: "agent",
          title: "Renderizar o vídeo",
          say: "Vou cuidar disso.",
        });
        yield {
          type: "tool_call",
          id: "t-1",
          name: "Bash",
          input: { command: "blender -b cena.blend" },
          executed: { content: "quadro 46" },
        };
        online = false;
        yield {
          type: "error",
          code: "machine_offline",
          message: "The connection to maus-rbx dropped.",
          retryable: true,
          serverStop: true,
        };
        return;
      }
      yield { type: "done", text: n === 1 ? "" : "Vídeo pronto." };
    });
    const handlers = createJobHandlers({
      ...fx.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { online, lastSeenAt: new Date().toISOString() }) },
      workRecoveryBackoffMs: [0, 0, 0, 0, 0],
    });
    await post(fx, "@dev renderize o vídeo");
    await drainOutbox(fx.db, handlers);
    expect(seen).toHaveLength(1);

    // The check at the end of the grace is minutes away. A duplicate reconnect must not queue a second turn.
    const [pending] = await fx.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.kind, "agent_run.execute"), eq(schema.outbox.status, "pending")));
    const grace = must(pending, "pending drop check");
    expect(grace.dedupeKey).toContain(":drop_grace:");
    expect(grace.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    online = true;
    const reconnect = () => revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { machineId, trigger: "reconnect" });
    expect((await reconnect()).resumedRuns).toHaveLength(1);
    expect((await reconnect()).resumedRuns).toHaveLength(0);
    await drainOutbox(fx.db, handlers);
    expect(seen).toHaveLength(3);

    // When that old check finally runs, its wait is over. It must not repeat a completed delivery.
    await fx.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(schema.outbox.id, grace.id));
    await drainOutbox(fx.db, handlers);
    expect(seen).toHaveLength(3);

    const [work] = await fx.db.select().from(schema.agentWorks);
    expect(work?.status).toBe("done");
    const msgs = await timeline(fx);
    expect(msgs.filter((m) => m.body === "Vídeo pronto.")).toHaveLength(1);
    expect(msgs.filter((m) => String(m.meta.bodyCode).startsWith("work_computer_"))).toEqual([]);
  });

  test("endWork belt-and-suspenders: never closes work as done when run ended done with no report after error steps", async () => {
    const fx = await setup();
    f = fx;
    const ask = await post(fx, "@dev analise os dados");
    const [runRow] = await fx.db.select().from(schema.agentRuns);
    const run = must(runRow, "run");
    const moved = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, run.id, {
        how: "agent",
        title: "Análise de dados",
        say: "Vou analisar.",
      }),
      "moved",
    );
    await addRunStep(fx.db, run, "error", { code: "machine_offline", reason: "brain_dropped", executed: ["Bash"] });
    await addRunStep(fx.db, run, "model_call", { turn: 1, stopReason: "end_turn" });

    const closed = await endWork(
      { db: fx.db, pubsub: fx.pubsub },
      { ...run, workId: moved.work.id, replyMessageId: null },
      "done",
    );
    expect(closed?.status).toBe("failed");
    const msgs = await timeline(fx);
    expect(msgs.some((m) => m.meta.bodyCode === "work_end_done")).toBe(false);
    expect(msgs.some((m) => m.meta.bodyCode === "work_end_failed")).toBe(true);
    expect(ask.id).toBeTruthy();
  });
});

describe("general revisitOpenWork recovery sweep (reconnect & server boot)", () => {
  test("reconnect sweep: reopens a work wrongly closed as done after brain_dropped, builds progress brief, notifies once, audits, and finishes", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    await fx.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));

    // Seed the exact broken production state: work marked `done` with `work_end_done` placeholder and no real result.
    const ask = await post(fx, "@dev monte a planilha de custos da campanha");
    const [origRunRow] = await fx.db.select().from(schema.agentRuns);
    const origRun = must(origRunRow, "origRun");
    const moved = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, origRun.id, {
        how: "agent",
        title: "Planilha de custos",
        say: "Vou montar a planilha.",
        plan: [
          { id: "s1", text: "Coletar notas fiscais", state: "done" },
          { id: "s2", text: "Consolidar planilha", state: "doing" },
        ],
      }),
      "moved",
    );
    await postWorkUpdate({ db: fx.db, pubsub: fx.pubsub }, origRun.id, {
      text: "Notas coletadas; consolidando totais.",
    });
    // Record tool calls + artifact + exact production error steps + empty end_turn.
    await addRunStep(fx.db, origRun, "tool_result", { name: "read_sheet", isError: false });
    await addRunStep(fx.db, origRun, "error", {
      code: "machine_offline",
      reason: "brain_dropped",
      executed: ["Bash (python3 parse.py)"],
    });
    await addRunStep(fx.db, origRun, "error", {
      code: "machine_offline",
      reason: "brain_unavailable",
      message: "Claude Code on maus-rbx is offline.",
    });
    await addRunStep(fx.db, origRun, "model_call", { turn: 1, stopReason: "end_turn" });
    await addRunStep(fx.db, origRun, "context", { continuation: { rule: "nothing_to_judge", outcome: "done" } });

    const fakeEnd = await insertMessage(fx.db, {
      orgId: fx.org.id,
      channelId: fx.general.id,
      threadId: null,
      author: { type: "agent", agentId: fx.agent.id, runId: origRun.id, hop: 1 },
      body: "Concluído (24 min).",
      meta: { bodyCode: "work_end_done", workEnd: { id: moved.work.id, status: "done", minutes: 24 } },
    });
    const now = new Date();
    await fx.db
      .update(schema.agentRuns)
      .set({
        status: "done",
        replyMessageId: null,
        finishedAt: now,
        transcript: {
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text: ask.body }] }],
          postedUpTo: 0,
          postedCount: 1,
          request: ask.body,
          interruptedTurn: { prompt: ask.body, executed: ["Bash (python3 parse.py)"], drops: 3 },
        },
      })
      .where(eq(schema.agentRuns.id, origRun.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "done", finishedAt: now, resultMessageId: fakeEnd.id })
      .where(eq(schema.agentWorks.id, moved.work.id));
    // Clear the original outbox job so only the recovery job runs.
    await fx.db.update(schema.outbox).set({ status: "done" });

    // Computer reconnects!
    const swept = await revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { machineId, trigger: "reconnect" });
    expect(swept.reopenedWorks).toEqual([moved.work.id]);
    expect(swept.continuedRuns).toHaveLength(1);

    // Work is reopened to `live` and linked issue is back to `in_progress` with recovery history!
    const [reopenedWork] = await fx.db.select().from(schema.agentWorks).where(eq(schema.agentWorks.id, moved.work.id));
    expect(reopenedWork?.status).toBe("live");
    expect(reopenedWork?.finishedAt).toBeNull();
    expect(reopenedWork?.resultMessageId).toBeNull();

    // Honest resume notice posted once in the origin conversation.
    const msgs = await timeline(fx);
    expect(msgs.filter((m) => m.meta.bodyCode === "work_computer_resumed")).toHaveLength(1);

    // Audit log recorded `run.recovered`.
    const audits = await fx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, fx.org.id), eq(schema.auditLog.action, "run.recovered")));
    expect(audits).toHaveLength(1);

    // Drain outbox with fake computer brain and verify the brief & final result!
    const { brain, seen } = scriptedComputerBrain(() => [{ type: "done", text: "Planilha finalizada com sucesso." }]);
    const handlers = createJobHandlers({
      ...fx.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id, { online: true }) },
    });
    await drainOutbox(fx.db, handlers);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.trigger).toContain("Planilha de custos");
    expect(seen[0]?.trigger).toContain("Bash (python3 parse.py)");
    expect(seen[0]?.trigger).toContain("read_sheet");
    expect(seen[0]?.trigger).toContain("Notas coletadas; consolidando totais.");

    const [finishedWork] = await fx.db.select().from(schema.agentWorks).where(eq(schema.agentWorks.id, moved.work.id));
    expect(finishedWork?.status).toBe("done");
    expect((await timeline(fx)).some((m) => m.body === "Planilha finalizada com sucesso.")).toBe(true);
  });

  test("server-boot sweep: recovers interrupted standalone run, overdue live work, and skips stale (>6h) and person-canceled works", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    await fx.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));
    const now = new Date();

    // (A) Standalone run that failed with machine_offline and produced no reply (Category 1).
    const ask1 = await post(fx, "@dev cheque o servidor");
    const [standaloneRunRow] = await fx.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, ask1.id));
    const standaloneRun = must(standaloneRunRow, "standaloneRun");
    await addRunStep(fx.db, standaloneRun, "error", {
      code: "machine_offline",
      reason: "brain_unavailable",
      message: "offline",
    });
    await fx.db
      .update(schema.agentRuns)
      .set({
        status: "failed",
        error: "brain_unavailable: offline",
        replyMessageId: null,
        finishedAt: now,
        transcript: { system: [], messages: [], postedUpTo: 0, postedCount: 0, request: ask1.body },
      })
      .where(eq(schema.agentRuns.id, standaloneRun.id));

    // (B) Live work whose next_update_at passed 45 min ago with no live job (Category 3).
    const ask2 = await post(fx, "@dev processe os videos");
    const [overdueRunRow] = await fx.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, ask2.id));
    const overdueRun = must(overdueRunRow, "overdueRun");
    const movedOverdue = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, overdueRun.id, {
        how: "agent",
        title: "Processar vídeos",
        say: "Vou processar.",
      }),
      "movedOverdue",
    );
    await fx.db
      .update(schema.agentWorks)
      .set({ nextUpdateAt: new Date(now.getTime() - 45 * 60_000) })
      .where(eq(schema.agentWorks.id, movedOverdue.work.id));
    await fx.db
      .update(schema.agentRuns)
      .set({ status: "running", heartbeatAt: new Date(now.getTime() - 45 * 60_000) })
      .where(eq(schema.agentRuns.id, overdueRun.id));

    // (C) Stale work (> 6 hours old): must NOT be reopened!
    const ask3 = await post(fx, "@dev tarefa antiga");
    const [staleRunRow] = await fx.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, ask3.id));
    const staleRun = must(staleRunRow, "staleRun");
    const movedStale = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, staleRun.id, {
        how: "agent",
        title: "Tarefa antiga",
        say: "Antiga.",
      }),
      "movedStale",
    );
    const oldTime = new Date(now.getTime() - WORK_RECOVERY_STALE_MS - 60_000);
    await fx.db
      .update(schema.agentRuns)
      .set({ status: "failed", error: "brain_unavailable: offline", updatedAt: oldTime, createdAt: oldTime })
      .where(eq(schema.agentRuns.id, staleRun.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "failed", startedAt: oldTime, finishedAt: oldTime })
      .where(eq(schema.agentWorks.id, movedStale.work.id));

    // (D) Person-canceled work: must NEVER be reopened!
    const ask4 = await post(fx, "@dev tarefa cancelada");
    const [canceledRunRow] = await fx.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.triggerMessageId, ask4.id));
    const canceledRun = must(canceledRunRow, "canceledRun");
    const movedCanceled = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, canceledRun.id, {
        how: "agent",
        title: "Tarefa cancelada",
        say: "Cancelada.",
      }),
      "movedCanceled",
    );
    await fx.db
      .update(schema.agentRuns)
      .set({ status: "canceled", error: `canceled_by:${fx.owner.id}` })
      .where(eq(schema.agentRuns.id, canceledRun.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "canceled", finishedAt: now })
      .where(eq(schema.agentWorks.id, movedCanceled.work.id));

    // Clear all pending outbox jobs to simulate fresh server boot.
    await fx.db.update(schema.outbox).set({ status: "done" });

    const boot = await revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { trigger: "boot", now });
    expect(boot.continuedRuns).toHaveLength(1);
    expect(boot.kickedWorks).toEqual([movedOverdue.work.id]);
    expect(boot.reopenedWorks).not.toContain(movedStale.work.id);
    expect(boot.reopenedWorks).not.toContain(movedCanceled.work.id);

    const [staleAfter] = await fx.db
      .select()
      .from(schema.agentWorks)
      .where(eq(schema.agentWorks.id, movedStale.work.id));
    expect(staleAfter?.status).toBe("failed");
    const [canceledAfter] = await fx.db
      .select()
      .from(schema.agentWorks)
      .where(eq(schema.agentWorks.id, movedCanceled.work.id));
    expect(canceledAfter?.status).toBe("canceled");
  });

  test("dedupe across concurrent and back-to-back sweeps: two replicas never double-start a work", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    await fx.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));

    const ask = await post(fx, "@dev suba o relatório");
    const [origRunRow] = await fx.db.select().from(schema.agentRuns);
    const origRun = must(origRunRow, "origRun");
    const moved = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, origRun.id, {
        how: "agent",
        title: "Subir relatório",
        say: "Subindo.",
      }),
      "moved",
    );
    await addRunStep(fx.db, origRun, "error", { code: "machine_offline", reason: "brain_dropped", executed: ["Bash"] });
    await fx.db
      .update(schema.agentRuns)
      .set({
        status: "failed",
        error: "brain_unavailable: offline",
        transcript: { system: [], messages: [], postedUpTo: 0, postedCount: 0, request: ask.body },
      })
      .where(eq(schema.agentRuns.id, origRun.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "failed", finishedAt: new Date() })
      .where(eq(schema.agentWorks.id, moved.work.id));
    await fx.db.update(schema.outbox).set({ status: "done" });

    // Run two concurrent sweeps + one sequential follow-up sweep.
    const [r1, r2] = await Promise.all([
      revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { machineId, trigger: "reconnect" }),
      revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { machineId, trigger: "reconnect" }),
    ]);
    const r3 = await revisitOpenWork({ db: fx.db, pubsub: fx.pubsub }, { machineId, trigger: "reconnect" });

    const totalContinued = r1.continuedRuns.length + r2.continuedRuns.length + r3.continuedRuns.length;
    const totalReopened = r1.reopenedWorks.length + r2.reopenedWorks.length + r3.reopenedWorks.length;
    expect(totalContinued).toBe(1);
    expect(totalReopened).toBe(1);

    // Exactly one resume message and two total runs (original + 1 continuation).
    const runs = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.workId, moved.work.id));
    expect(runs).toHaveLength(2);
    expect((await timeline(fx)).filter((m) => m.meta.bodyCode === "work_computer_resumed")).toHaveLength(1);
  });

  test("rate-limiting per agent and per computer: staggers excess resumes instead of starting many runs at once", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    await fx.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));

    // Create a second agent on the same computer.
    const agent2 = await createAgent(
      fx.db,
      fx.owner.id,
      fx.org.id,
      {
        name: "Bia",
        handle: "bia",
        role: "Analista",
        instructions: "Ajude o time.",
        model: "claude-sonnet-5-5",
      },
      { model: "claude-sonnet-5-5" },
    );
    await fx.db.update(schema.agents).set({ machineId, brain: "claude_code" }).where(eq(schema.agents.id, agent2.id));

    const now = new Date();
    const makeFailedWork = async (agentId: string, idx: number) => {
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        threadId: null,
        author: { type: "person", userId: fx.owner.id },
        body: `Tarefa ${idx}`,
      });
      const [runRow] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId,
          channelId: fx.general.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "mention",
          hop: 1,
          status: "running",
          transcript: { system: [], messages: [], postedUpTo: 0, postedCount: 0, request: `Tarefa ${idx}` },
        })
        .returning();
      const run = must(runRow, "run");
      const moved = must(
        await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, run.id, {
          how: "agent",
          title: `Trabalho ${idx}`,
          say: `Iniciando ${idx}.`,
        }),
        "moved",
      );
      await addRunStep(fx.db, run, "error", { code: "machine_offline", reason: "brain_dropped", executed: [] });
      await fx.db
        .update(schema.agentRuns)
        .set({ status: "failed", error: "brain_unavailable: offline", finishedAt: now })
        .where(eq(schema.agentRuns.id, run.id));
      await fx.db
        .update(schema.agentWorks)
        .set({ status: "failed", finishedAt: now })
        .where(eq(schema.agentWorks.id, moved.work.id));
    };

    // 3 works on agent 1 + 2 works on agent 2 = 5 interrupted works on the same computer.
    await makeFailedWork(fx.agent.id, 1);
    await makeFailedWork(fx.agent.id, 2);
    await makeFailedWork(fx.agent.id, 3);
    await makeFailedWork(agent2.id, 4);
    await makeFailedWork(agent2.id, 5);
    await fx.db.update(schema.outbox).set({ status: "done" });

    const swept = await revisitOpenWork(
      { db: fx.db, pubsub: fx.pubsub },
      {
        machineId,
        trigger: "reconnect",
        now,
        maxImmediatePerAgent: 1,
        maxImmediatePerMachine: 2,
        staggerMs: 30_000,
      },
    );

    expect(swept.continuedRuns).toHaveLength(5);
    expect(swept.staggered).toBe(3); // 1 immediate for agent 1, 1 immediate for agent 2 -> 3 staggered!

    const recoveryJobs = await fx.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.kind, "agent_run.execute"), eq(schema.outbox.status, "pending")))
      .orderBy(desc(schema.outbox.nextAttemptAt));
    expect(recoveryJobs).toHaveLength(5);
    const immediate = recoveryJobs.filter((j) => j.nextAttemptAt.getTime() <= now.getTime());
    const delayed = recoveryJobs.filter((j) => j.nextAttemptAt.getTime() > now.getTime());
    expect(immediate).toHaveLength(2);
    expect(delayed).toHaveLength(3);
  });

  test("bounded retries: work that already exhausted maxRetries is not resumed again", async () => {
    const fx = await setup();
    f = fx;
    const machineId = await computerAgent(fx);
    await fx.db.update(schema.machines).set({ online: true }).where(eq(schema.machines.id, machineId));

    const ask = await post(fx, "@dev faça o deploy");
    const [origRunRow] = await fx.db.select().from(schema.agentRuns);
    const origRun = must(origRunRow, "origRun");
    const moved = must(
      await moveToBackground({ db: fx.db, pubsub: fx.pubsub }, origRun.id, {
        how: "agent",
        title: "Deploy",
        say: "Fazendo deploy.",
      }),
      "moved",
    );
    await addRunStep(fx.db, origRun, "error", { code: "machine_offline", reason: "brain_dropped", executed: [] });
    await fx.db
      .update(schema.agentRuns)
      .set({
        status: "failed",
        error: "brain_unavailable: offline",
        transcript: {
          system: [],
          messages: [],
          postedUpTo: 0,
          postedCount: 0,
          request: ask.body,
          workRecovery: { attempts: 5, machineId, since: Date.now(), reason: "machine_offline" },
        },
      })
      .where(eq(schema.agentRuns.id, origRun.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "failed", finishedAt: new Date() })
      .where(eq(schema.agentWorks.id, moved.work.id));
    await fx.db.update(schema.outbox).set({ status: "done" });

    const swept = await revisitOpenWork(
      { db: fx.db, pubsub: fx.pubsub },
      { machineId, trigger: "reconnect", maxRetries: 5 },
    );
    expect(swept.continuedRuns).toEqual([]);
    expect(swept.reopenedWorks).toEqual([]);
  });
});
