import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq, schema } from "@talos/db";
import { type ModelRequest, systemText } from "@talos/providers";
import {
  CONSULTATION_TTL_MS,
  createAgent,
  createFakeJudge,
  drainOutbox,
  insertMessage,
  listMessages,
  MAX_TOKENS_ERROR,
  onConsultedRunFinished,
  openAgentDm,
  postPersonMessage,
  runErrorDetail,
  startOrJoinRun,
  type ToolSource,
  TRUNCATED_ANSWER_NOTE,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;

afterEach(async () => {
  await f?.close();
});

const youAre = (req: ModelRequest, name: string) => systemText(req.system).includes(`You are ${name}`);
const lastText = (req: ModelRequest) => {
  const m = req.messages.at(-1);
  if (!m) return "";
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
};

function createReadDocsTool(): ToolSource {
  return {
    name: "read-docs-test",
    tools: async () => [
      {
        name: "read_docs",
        description: "Reads a documentation page.",
        scope: "",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        async execute(input) {
          return { content: `Doc(${String(input.path)}): staging deploys via docker-compose.` };
        },
      },
    ],
  };
}

async function addInfra() {
  return createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name: "Infra",
      handle: "infra",
      role: "SRE",
      instructions: "Answer infrastructure questions.",
      credentialId: f.credential.id,
    },
    { model: f.agent.model },
  );
}

const runsOf = (agentId: string) =>
  f.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.agentId, agentId))
    .orderBy(asc(schema.agentRuns.createdAt), asc(schema.agentRuns.id));

const consultations = () =>
  f.db
    .select()
    .from(schema.agentConsultations)
    .orderBy(asc(schema.agentConsultations.createdAt), asc(schema.agentConsultations.id));

const post = (body: string) =>
  postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });

describe("delegation max_tokens and empty-delivery handling (issue #729)", () => {
  test("ask_agent hitting max_tokens with empty text after read tool fails without DONE_TEXT, preserves tool state, wakes requester, and informs person", async () => {
    let infraCalls = 0;
    f = await setup({
      askAgent: true,
      toolSources: [createReadDocsTool()],
      // Even with a judge that would classify a short ack as bareAck (0.9), the failure path must wake A.
      judge: (kind) => (kind === "question_ack" ? 0.9 : kind === "follow_through" ? "done" : undefined),
      reply: (req) => {
        if (youAre(req, "Infra")) {
          infraCalls++;
          if (infraCalls === 1) {
            return {
              chunks: [],
              toolUses: [{ name: "read_docs", input: { path: "deploy.md" } }],
            };
          }
          return {
            chunks: [],
            opaque: [{ type: "thinking", thinking: "Exhausted output budget before writing answer." }],
            stopReason: "max_tokens",
            usage: { inputTokens: 8000, outputTokens: 16000 },
          };
        }
        if (lastText(req).includes("tool_result")) {
          return { chunks: ["Asked @infra about staging deploys."] };
        }
        if (lastText(req).includes("Status: blocked")) {
          return {
            chunks: [
              "@infra hit the output token limit before answering. Please let me know if you want to resume with a narrower question.",
            ],
          };
        }
        return {
          chunks: [],
          toolUses: [{ name: "ask_agent", input: { agent: "@infra", question: "How is staging deployed?" } }],
        };
      },
    });
    const infra = await addInfra();
    await post("@dev ask infra how staging is deployed");
    await drainOutbox(f.db, f.handlers);

    // 1. B (Infra) did 2 calls (tool_use + max_tokens), failed with MAX_TOKENS_ERROR, and posted NO DONE_TEXT fallback.
    expect(infraCalls).toBe(2);
    const infraRuns = await runsOf(infra.id);
    expect(infraRuns).toHaveLength(1);
    const bRun = infraRuns[0];
    if (!bRun) throw new Error("expected bRun");
    expect(bRun.status).toBe("failed");
    expect(bRun.error).toBe(MAX_TOKENS_ERROR);
    expect(bRun.replyMessageId).toBeNull();
    expect(runErrorDetail(bRun.error)).toEqual({
      errorCode: "run.brain_interrupted",
      errorParams: { detail: MAX_TOKENS_ERROR },
    });

    // No server-generated "Done." (`bodyCode: "done"`) message exists anywhere.
    const allMsgs = await f.db.select().from(schema.messages);
    expect(allMsgs.some((m) => m.meta?.bodyCode === "done")).toBe(false);
    expect(allMsgs.some((m) => m.authorAgentId === infra.id && m.body === "Done.")).toBe(false);

    // 2. B's transcript preserved the completed read_docs tool call & result for resume, and dropped the broken truncated turn.
    const transcript = bRun.transcript as { messages?: Array<{ role: string; content: unknown }> } | null;
    const transcriptJson = JSON.stringify(transcript?.messages ?? []);
    expect(transcriptJson).toContain("read_docs");
    expect(transcriptJson).toContain("staging deploys via docker-compose");
    expect(transcriptJson).not.toContain("Exhausted output budget");

    // B's model_call step recorded stopReason=max_tokens and 16000 output tokens.
    const bSteps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, bRun.id))
      .orderBy(asc(schema.agentRunSteps.seq));
    expect(
      bSteps.some(
        (s) => s.kind === "model_call" && s.data.stopReason === "max_tokens" && s.data.outputTokens === 16000,
      ),
    ).toBe(true);

    // 3. Consultation is marked failed (syntheticFailure=true, reportedAt set, not wrongly answered).
    const [c] = await consultations();
    expect(c?.status).toBe("failed");
    expect(c?.syntheticFailure).toBe(true);
    expect(c?.answer).toBe(MAX_TOKENS_ERROR);
    expect(c?.reportedAt).toBeInstanceOf(Date);
    expect(c?.handledAt).toBeNull();

    // 4. Requester A (Dev) woke up in a second run with Status: blocked + Unblock and surfaced the failure to the person.
    const devRuns = await runsOf(f.agent.id);
    expect(devRuns).toHaveLength(2);
    expect(devRuns[1]?.status).toBe("done");

    const notices = allMsgs.filter((m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "consult_reply");
    expect(notices).toHaveLength(1);
    const notice = notices[0]?.meta.notice as { text?: string; refs?: Record<string, string> };
    expect(notice.text).toContain("Status: blocked");
    expect(notice.text).toContain("max_tokens");
    expect(notice.text).toContain("Unblock:");
    expect(notice.refs?.syntheticFailure).toBe("1");
    expect(notice.refs?.status).toBe("failed");

    const channelTimeline = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    const devReplies = channelTimeline
      .filter((m) => m.author.type === "agent" && m.author.id === f.agent.id && !m.meta.notice)
      .map((m) => m.body);
    expect(devReplies).toEqual([
      "Asked @infra about staging deploys.",
      "@infra hit the output token limit before answering. Please let me know if you want to resume with a narrower question.",
    ]);
  });

  test("ask_agent hitting max_tokens with partial text preserves the partial answer, marks it truncated, never suppresses via told, wakes A, and marks handledAt", async () => {
    let infraCalls = 0;
    f = await setup({
      askAgent: true,
      toolSources: [createReadDocsTool()],
      // Even if the judge thinks a short truncated snippet looks like a bareAck, truncated replies must ALWAYS wake A.
      judge: (kind) => (kind === "question_ack" ? 0.95 : kind === "follow_through" ? "done" : undefined),
      reply: (req) => {
        if (youAre(req, "Infra")) {
          infraCalls++;
          if (infraCalls === 1) {
            return {
              chunks: [],
              toolUses: [{ name: "read_docs", input: { path: "deploy.md" } }],
            };
          }
          return {
            chunks: ["Staging uses docker-compose with api and worker services, and the rollout step is"],
            stopReason: "max_tokens",
            usage: { inputTokens: 4000, outputTokens: 16000 },
          };
        }
        if (lastText(req).includes("tool_result")) {
          return { chunks: ["Asked @infra about staging."] };
        }
        if (lastText(req).includes("Partial response")) {
          return {
            chunks: [
              "@infra found that staging uses docker-compose (api and worker), though its reply was cut off before finishing.",
            ],
          };
        }
        return {
          chunks: [],
          toolUses: [{ name: "ask_agent", input: { agent: "@infra", question: "Explain the full staging rollout." } }],
        };
      },
    });
    const infra = await addInfra();
    await post("@dev ask infra to explain the full staging rollout");
    await drainOutbox(f.db, f.handlers);

    const [bRun] = await runsOf(infra.id);
    expect(bRun?.status).toBe("done");
    expect(bRun?.replyMessageId).toBeTruthy();

    const [bReply] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, bRun?.replyMessageId ?? ""));
    expect(bReply?.body).toContain("Staging uses docker-compose");
    expect(bReply?.meta?.truncated).toBe(true);

    const [c] = await consultations();
    expect(c?.status).toBe("answered");
    expect(c?.syntheticFailure).toBe(false);
    expect(c?.answer).toContain("Staging uses docker-compose");
    expect(c?.answer).toContain(TRUNCATED_ANSWER_NOTE);
    expect(c?.reportedAt).toBeInstanceOf(Date);
    expect(c?.handledAt).toBeInstanceOf(Date);
    expect(c?.handledByRunId).toBeTruthy();

    const devRuns = await runsOf(f.agent.id);
    expect(devRuns).toHaveLength(2);
    expect(devRuns[1]?.status).toBe("done");
    expect(c?.handledByRunId).toBe(devRuns[1]?.id);

    const notices = (await f.db.select().from(schema.messages)).filter(
      (m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "consult_reply",
    );
    expect(notices).toHaveLength(1);
    const notice = notices[0]?.meta.notice as { text?: string; refs?: Record<string, string> };
    expect(notice.refs?.truncated).toBe("1");
    expect(notice.text).toContain("cut off at the output token limit");

    const channelTimeline = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    const devReplies = channelTimeline
      .filter((m) => m.author.type === "agent" && m.author.id === f.agent.id && !m.meta.notice)
      .map((m) => m.body);
    expect(devReplies.at(-1)).toContain("cut off before finishing");
  });

  test("ask_agent ending empty on end_turn after a read tool does not fall back to DONE_TEXT; fails and wakes requester", async () => {
    let infraCalls = 0;
    f = await setup({
      askAgent: true,
      toolSources: [createReadDocsTool()],
      reply: (req) => {
        if (youAre(req, "Infra")) {
          infraCalls++;
          if (infraCalls === 1) {
            return {
              chunks: [],
              toolUses: [{ name: "read_docs", input: { path: "deploy.md" } }],
            };
          }
          return { chunks: [] };
        }
        if (lastText(req).includes("tool_result")) {
          return { chunks: ["Asked @infra."] };
        }
        if (lastText(req).includes("Status: blocked")) {
          return { chunks: ["@infra returned an empty answer; let me know if you want me to retry."] };
        }
        return {
          chunks: [],
          toolUses: [{ name: "ask_agent", input: { agent: "@infra", question: "Which services run in staging?" } }],
        };
      },
    });
    const infra = await addInfra();
    await post("@dev check staging services with infra");
    await drainOutbox(f.db, f.handlers);

    // 1 tool turn + 1 empty + 1 empty retry = 3 calls, then failed with empty_reply (never DONE_TEXT).
    expect(infraCalls).toBe(3);
    const [bRun] = await runsOf(infra.id);
    expect(bRun?.status).toBe("failed");
    expect(bRun?.error).toBe("empty_reply");
    expect(bRun?.replyMessageId).toBeNull();

    const allMsgs = await f.db.select().from(schema.messages);
    expect(allMsgs.some((m) => m.meta?.bodyCode === "done")).toBe(false);

    const [c] = await consultations();
    expect(c?.status).toBe("failed");
    expect(c?.syntheticFailure).toBe(true);
    expect(c?.reportedAt).toBeInstanceOf(Date);

    const devRuns = await runsOf(f.agent.id);
    expect(devRuns).toHaveLength(2);
    expect(devRuns[1]?.status).toBe("done");
  });

  test("settleOwed defense-in-depth: server fallback bodyCode=done never satisfies an ask_agent question even with a judge", async () => {
    f = await setup({
      askAgent: true,
      reply: (req) => {
        if (lastText(req).includes("Status: blocked")) {
          return { chunks: ["@infra finished without a usable answer."] };
        }
        return { chunks: ["Initial reply."] };
      },
    });
    const infra = await addInfra();
    const askTrigger = await post("@dev ask infra for status");
    await drainOutbox(f.db, f.handlers);
    const [askerRun] = await runsOf(f.agent.id);
    expect(askerRun?.status).toBe("done");
    if (!askerRun) throw new Error("expected askerRun");

    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, infra.id);
    const questionMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: askerRun.id, hop: 1 },
      body: "What is the current staging status?",
    });
    const started = await startOrJoinRun(f.db, questionMsg, infra.id, "dm");
    const targetRunId = started && "created" in started ? started.created.id : "";
    expect(targetRunId).toBeTruthy();

    const fallbackDoneMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: infra.id, runId: targetRunId, hop: 2 },
      body: "Done.",
      meta: { bodyCode: "done" },
    });
    await f.db
      .update(schema.agentRuns)
      .set({ status: "done", replyMessageId: fallbackDoneMsg.id })
      .where(eq(schema.agentRuns.id, targetRunId));

    const consultId = Bun.randomUUIDv7();
    await f.db.insert(schema.agentConsultations).values({
      id: consultId,
      orgId: f.org.id,
      kind: "question",
      askerRunId: askerRun.id,
      askerAgentId: f.agent.id,
      targetAgentId: infra.id,
      channelId: dm.id,
      messageId: questionMsg.id,
      targetRunId,
      waitId: `async:${Bun.randomUUIDv7()}`,
      question: "What is the current staging status?",
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + CONSULTATION_TTL_MS),
    });

    // Clear the queued job for targetRunId since we already forced it to done.
    await f.db.delete(schema.outbox).where(eq(schema.outbox.dedupeKey, `agent_run.execute:${targetRunId}`));

    // Judge returns bareAck=0.95 (would previously mark told=true and silently drop wakeup!).
    const judge = createFakeJudge((kind) => (kind === "question_ack" ? 0.95 : undefined));
    const closed = await onConsultedRunFinished(
      { db: f.db, pubsub: f.pubsub, judge },
      { id: targetRunId, orgId: f.org.id },
      "done",
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]?.status).toBe("failed");
    expect(closed[0]?.syntheticFailure).toBe(true);
    expect(closed[0]?.answer).toBe("no_usable_answer");

    await drainOutbox(f.db, f.handlers);

    const devRuns = await runsOf(f.agent.id);
    expect(devRuns).toHaveLength(2);
    expect(devRuns[1]?.status).toBe("done");
    expect(askTrigger.id).toBeTruthy();

    const channelTimeline = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    expect(channelTimeline.some((m) => m.body === "@infra finished without a usable answer.")).toBe(true);
  });

  test("direct person conversation hitting max_tokens with empty text after read tool fails instead of posting DONE_TEXT and notifies person", async () => {
    let calls = 0;
    f = await setup({
      toolSources: [createReadDocsTool()],
      reply: () => {
        calls++;
        if (calls === 1) {
          return {
            chunks: [],
            toolUses: [{ name: "read_docs", input: { path: "runbook.md" } }],
          };
        }
        return {
          chunks: [],
          stopReason: "max_tokens",
          usage: { inputTokens: 6000, outputTokens: 16000 },
        };
      },
    });

    await post("@dev read the runbook and summarize it");
    await drainOutbox(f.db, f.handlers);

    expect(calls).toBe(2);
    const [run] = await runsOf(f.agent.id);
    expect(run?.status).toBe("failed");
    expect(run?.error).toBe(MAX_TOKENS_ERROR);
    expect(run?.replyMessageId).toBeNull();

    // No fake "Done." message posted to the channel.
    const timeline = await listMessages(f.db, f.owner.id, f.org.id, f.general.id);
    expect(timeline.filter((m) => m.author.type === "agent")).toEqual([]);

    // Transcript preserved the read tool result.
    expect(JSON.stringify(run?.transcript)).toContain("runbook.md");

    // Person received a run_failed notification so the failure is visible.
    const notifs = await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, f.owner.id));
    expect(notifs.some((n) => n.kind === "run_failed")).toBe(true);
  });

  test("complete answer has no truncated flag and marks handledAt cleanly when requester finishes", async () => {
    let infraCalls = 0;
    f = await setup({
      askAgent: true,
      toolSources: [createReadDocsTool()],
      reply: (req) => {
        if (youAre(req, "Infra")) {
          infraCalls++;
          if (infraCalls === 1) {
            return {
              chunks: [],
              toolUses: [{ name: "read_docs", input: { path: "deploy.md" } }],
            };
          }
          return {
            chunks: ["Status: done\nResult: Staging deploys via docker-compose.\nEvidence: deploy.md"],
            stopReason: "end_turn",
          };
        }
        if (lastText(req).includes("tool_result")) {
          return { chunks: ["Asked @infra."] };
        }
        if (lastText(req).includes("Staging deploys via docker-compose")) {
          return { chunks: ["@infra confirmed staging deploys via docker-compose."] };
        }
        return {
          chunks: [],
          toolUses: [{ name: "ask_agent", input: { agent: "@infra", question: "How does staging deploy?" } }],
        };
      },
    });
    const infra = await addInfra();
    await post("@dev ask infra how staging deploys");
    await drainOutbox(f.db, f.handlers);

    const [bRun] = await runsOf(infra.id);
    expect(bRun?.status).toBe("done");
    const [bReply] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, bRun?.replyMessageId ?? ""));
    expect(bReply?.meta?.truncated).toBeUndefined();

    const [c] = await consultations();
    expect(c?.status).toBe("answered");
    expect(c?.syntheticFailure).toBe(false);
    expect(c?.answer).not.toContain(TRUNCATED_ANSWER_NOTE);
    expect(c?.reportedAt).toBeInstanceOf(Date);
    expect(c?.handledAt).toBeInstanceOf(Date);

    const notices = (await f.db.select().from(schema.messages)).filter(
      (m) => (m.meta.notice as { kind?: string } | undefined)?.kind === "consult_reply",
    );
    const notice = notices[0]?.meta.notice as { refs?: Record<string, string> };
    expect(notice.refs?.truncated).toBeUndefined();
  });
});
