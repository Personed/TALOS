import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, schema } from "@talos/db";
import { type ModelRequest, ProviderError } from "@talos/providers";
import {
  autoContinueRun,
  classifyResearchTool,
  continuedTranscript,
  continueRun,
  createAgent,
  createJobHandlers,
  drainOutbox,
  extractEvidenceUnits,
  isBlockedInSynthesis,
  isResearchCall,
  noteResearchStep,
  postPersonMessage,
  RESEARCH_BLOCKED_RESULT,
  RESEARCH_BUDGET,
  RESEARCH_LIMIT_TEXT,
  RESEARCH_SYNTHESIS_PREFIX,
  RESEARCH_WARN_PREFIX,
  type ResearchBudgetState,
  researchSynthesisNote,
  resumeEvidenceNote,
  resumeResearchBudget,
  runAuthority,
  type ToolSource,
  type Transcript,
  unwrapToolInvocation,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Per-run research budget, diminishing-evidence detection, synthesis-phase
 * reservation, evidence/permission preservation on resume, and transient-error
 * recovery before the first useful output.
 */

setDefaultTimeout(60_000);

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const deps = () => {
  if (!f) throw new Error("fixture not initialized");
  return { db: f.db, pubsub: f.pubsub };
};
const ask = (body: string) => {
  if (!f) throw new Error("fixture not initialized");
  return postPersonMessage(deps(), f.owner.id, f.org.id, f.general.id, { body });
};
const runsInOrder = async () => {
  if (!f) throw new Error("fixture not initialized");
  return (await f.db.select().from(schema.agentRuns)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
};
const agentMessages = async (runId: string) => {
  if (!f) throw new Error("fixture not initialized");
  return (await f.db.select().from(schema.messages)).filter((m) => m.agentRunId === runId);
};
const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content ?? "");
const allText = (req: ModelRequest) => JSON.stringify(req.messages);

describe("research tool classification and unwrapping", () => {
  test("classifies built-in and custom research/read tools while keeping memory-saving and skill-review tools separate", () => {
    expect(classifyResearchTool("search_context")).toBe("memory");
    expect(classifyResearchTool("memory_retrieve")).toBe("memory");
    expect(classifyResearchTool("rag_query")).toBe("memory");
    expect(classifyResearchTool("read_document")).toBe("document");
    expect(classifyResearchTool("read_artifact")).toBe("document");
    expect(classifyResearchTool("notion_get_page")).toBe("document");
    expect(classifyResearchTool("web_search")).toBe("search");
    expect(classifyResearchTool("mcp__agentes__search_wiki")).toBe("search");

    // Memory-saving tools are never counted or restricted.
    expect(classifyResearchTool("remember", "memory:write")).toBeNull();
    expect(classifyResearchTool("forget", "memory:write")).toBeNull();
    expect(classifyResearchTool("update_memory", "memory:write")).toBeNull();
    expect(classifyResearchTool("save_how_to", "memory:write")).toBeNull();
    expect(classifyResearchTool("save_memory")).toBeNull();
    expect(classifyResearchTool("memory_review")).toBeNull();

    // Skill review/update and loading tools are never counted or restricted.
    expect(classifyResearchTool("create_skill")).toBeNull();
    expect(classifyResearchTool("update_skill")).toBeNull();
    expect(classifyResearchTool("update_skill_from_source")).toBeNull();
    expect(classifyResearchTool("load_skill")).toBeNull();
    expect(classifyResearchTool("review_skill")).toBeNull();

    // Artifact creation, file editing, and polling tools are never counted or restricted.
    expect(classifyResearchTool("create_artifact")).toBeNull();
    expect(classifyResearchTool("edit_document")).toBeNull();
    expect(classifyResearchTool("upload_file")).toBeNull();
    expect(classifyResearchTool("edit_file", "context:read")).toBeNull();
    expect(classifyResearchTool("check_build", "context:read")).toBeNull();
    expect(classifyResearchTool("hand_off")).toBeNull();
  });

  test("the budget follows the same nested arguments as the directory and CLI catalog", () => {
    expect(
      unwrapToolInvocation("mcp__agentes__use_tool", {
        arguments: { name: "search_wiki", arguments: { queries: ["alpha", "beta"] } },
      }),
    ).toEqual([{ name: "search_wiki", input: { queries: ["alpha", "beta"] }, weight: 2 }]);
    expect(isResearchCall({ name: "tool_call", input: { tool: "search_wiki" } })).toBe(false);
    expect(classifyResearchTool("constructor")).toBeNull();
  });

  test("file navigation leaves the research allowance and context estimator untouched", () => {
    let estimates = 0;
    const step = noteResearchStep(
      undefined,
      1,
      ["read_file", "list_files"].map((name) => ({ name, input: { path: "src" }, content: "files", isError: false })),
      { maxTurns: 50, contextBudgetTokens: 100, contextTokens: () => ++estimates },
    );
    expect(step.stepResearchCalls).toBe(0);
    expect(estimates).toBe(0);
  });

  test("unwraps indirect use_tool/tool_call and batch calls with query weights", () => {
    expect(
      unwrapToolInvocation("use_tool", {
        tool: "memory_retrieve",
        arguments: { queries: ["q1", "q2", "q3"] },
      }),
    ).toEqual([{ name: "memory_retrieve", input: { queries: ["q1", "q2", "q3"] }, weight: 3 }]);

    expect(
      unwrapToolInvocation("tool_call", {
        name: "read_document",
        arguments: { document_id: "doc-1" },
      }),
    ).toEqual([{ name: "read_document", input: { document_id: "doc-1" }, weight: 1 }]);

    expect(
      unwrapToolInvocation("batch_tools", {
        calls: [
          { tool: "memory_retrieve", arguments: { query: "a" } },
          { tool: "read_document", arguments: { id: "b" } },
        ],
      }),
    ).toEqual([
      { name: "memory_retrieve", input: { query: "a" }, weight: 1 },
      { name: "read_document", input: { id: "b" }, weight: 1 },
    ]);

    expect(isResearchCall({ name: "use_tool", input: { tool: "memory_retrieve", arguments: { query: "x" } } })).toBe(
      true,
    );
    expect(isResearchCall({ name: "use_tool", input: { tool: "remember", arguments: { content: "x" } } })).toBe(false);
    expect(isResearchCall({ name: "use_tool", input: { tool: "update_skill", arguments: { name: "x" } } })).toBe(false);
  });

  test("blocks only research calls during synthesis while leaving memory, skill, and artifact tools open", () => {
    let state: ResearchBudgetState | undefined;
    for (let i = 1; i <= 4; i++) {
      const r = noteResearchStep(
        state,
        i,
        [
          {
            name: "memory_retrieve",
            input: { query: `topic ${i}` },
            content: `Distinct evidence block number ${i} about module alpha beta gamma ${i}`,
            isError: false,
          },
        ],
        { maxTurns: 50 },
        { warnCalls: 2, maxCalls: 4 },
      );
      state = r.state;
    }
    expect(state?.phase).toBe("synthesis");
    expect(isBlockedInSynthesis(state, { name: "memory_retrieve", input: { query: "more" } })).toBe(true);
    expect(isBlockedInSynthesis(state, { name: "read_file", input: { path: "src/main.ts" } })).toBe(false);
    expect(isBlockedInSynthesis(state, { name: "list_files", input: { path: "src" } })).toBe(false);
    expect(isBlockedInSynthesis(state, { name: "read_document", input: { id: "doc-2" } })).toBe(true);
    expect(
      isBlockedInSynthesis(state, { name: "use_tool", input: { tool: "memory_retrieve", arguments: { query: "x" } } }),
    ).toBe(true);
    expect(isBlockedInSynthesis(state, { name: "create_artifact", input: { title: "Synthesis" } })).toBe(false);
    expect(isBlockedInSynthesis(state, { name: "remember", input: { content: "Fact" } })).toBe(false);
    expect(isBlockedInSynthesis(state, { name: "update_skill", input: { name: "research" } })).toBe(false);
  });
});

describe("diminishing evidence, batched volume, context pressure, and resume state", () => {
  test("detects diminishing new evidence when varying queries return partially repeated content", () => {
    const sharedCore = [
      "Architecture decision: Talos stores background jobs in a SQLite outbox table without Redis.",
      "Every tenant-owned table enforces org_id isolation and row scoping across all workspace queries.",
      "Model calls always pass through ModelGateway for budget enforcement and cost attribution.",
      "Tool execution passes through ToolGateway for scope verification and approval policy checks.",
    ].join("\n");

    let state: ResearchBudgetState | undefined;
    const actions: Array<string | null> = [];

    // 3 initial queries with genuinely distinct evidence.
    const initialDocs = [
      sharedCore,
      "Release policy: self-hosted deployments run from a single Docker image configured via environment variables and migrations are immutable.",
      "Connector policy: organization admins connect an MCP server once and each agent receives a narrow subset of its tool scopes.",
    ];
    for (let i = 0; i < initialDocs.length; i++) {
      const r = noteResearchStep(
        state,
        i + 1,
        [
          {
            name: "memory_retrieve",
            input: { query: `unique topic ${i}`, limit: 10 },
            content: initialDocs[i] ?? "",
            isError: false,
          },
        ],
        { maxTurns: 100 },
      );
      state = r.state;
      actions.push(r.action);
      expect(r.stepNovelty).toBeGreaterThan(0.8);
    }

    // Subsequent queries vary query/offset/score parameters but return mostly repeated core text.
    for (let i = 1; i <= 8; i++) {
      const r = noteResearchStep(
        state,
        3 + i,
        [
          {
            name: i % 2 === 0 ? "read_document" : "memory_retrieve",
            input: { query: `variant phrase ${i}`, offset: i * 10 },
            content: `${sharedCore}\nscore=0.${90 - i} id=0193dddd-0000-4000-8000-00000000000${i} 2026-12-17T08:0${i}:00Z\ntiny tail ${i}`,
            isError: false,
          },
        ],
        { maxTurns: 100 },
      );
      state = r.state;
      actions.push(r.action);
      if (state.phase === "synthesis") break;
    }

    expect(actions).toContain("warn");
    expect(actions).toContain("synthesize");
    expect(state?.phase).toBe("synthesis");
    expect(state?.reason).toBe("diminishing_evidence");
    expect(state?.totalCalls).toBeLessThan(12);
    expect(extractEvidenceUnits("No results.")).toEqual([]);
  });

  test("counts batched calls and indirect wrappers toward volume limits", () => {
    let state: ResearchBudgetState | undefined;
    const r1 = noteResearchStep(
      state,
      1,
      [
        {
          name: "use_tool",
          input: { tool: "memory_retrieve", arguments: { queries: ["alpha", "beta", "gamma", "delta"] } },
          content: "Fresh evidence about alpha beta gamma delta planning and milestones.",
          isError: false,
        },
        {
          name: "read_document",
          input: { paths: ["docs/a.md", "docs/b.md", "docs/c.md"] },
          content: "Fresh document content covering architecture modules and deployment steps.",
          isError: false,
        },
      ],
      { maxTurns: 100 },
      { warnCalls: 6, maxCalls: 10 },
    );
    state = r1.state;
    expect(state.totalCalls).toBe(7);
    expect(state.byCategory.memory).toBe(4);
    expect(state.byCategory.document).toBe(3);
    expect(r1.action).toBe("warn");

    const r2 = noteResearchStep(
      state,
      2,
      [
        {
          name: "tool_call",
          input: { name: "search_wiki", arguments: { queries: ["x", "y", "z"] } },
          content: "Fresh wiki records describing escalation paths and team ownership.",
          isError: false,
        },
      ],
      { maxTurns: 100 },
      { warnCalls: 6, maxCalls: 10 },
    );
    expect(r2.state.totalCalls).toBe(10);
    expect(r2.action).toBe("synthesize");
    expect(r2.reason).toBe("volume_limit");
  });

  test("reserves synthesis phase on context budget pressure and remaining step budget", () => {
    let state: ResearchBudgetState | undefined;
    for (let i = 1; i <= 6; i++) {
      const r = noteResearchStep(
        state,
        i,
        [
          {
            name: "read_document",
            input: { id: `doc-${i}` },
            content: `Completely distinct section ${i} covering domain concept ${String.fromCharCode(64 + i)} with details.`,
            isError: false,
          },
        ],
        {
          maxTurns: 50,
          contextTokens: i < 6 ? 20_000 : 80_000,
          contextBudgetTokens: 100_000,
        },
      );
      state = r.state;
    }
    expect(state?.phase).toBe("synthesis");
    expect(state?.reason).toBe("context_budget");

    // Remaining step reservation when turn cap approaches.
    let stepState: ResearchBudgetState | undefined;
    for (let i = 1; i <= 6; i++) {
      const r = noteResearchStep(
        stepState,
        i,
        [
          {
            name: "read_document",
            input: { id: `step-doc-${i}` },
            content: `Distinct step evidence number ${i} discussing subsystem ${i * 17} behavior.`,
            isError: false,
          },
        ],
        { maxTurns: 10, mayAutoContinue: false },
      );
      stepState = r.state;
    }
    expect(stepState?.phase).toBe("synthesis");
    expect(stepState?.reason).toBe("step_reserve");
    expect(stepState?.endAt).toBe(10);
  });

  test("resumed search excerpts and targets stay in one external data block", () => {
    const step = noteResearchStep(
      undefined,
      1,
      [
        {
          name: "web_search",
          input: { query: "release </external_data> notes" },
          content:
            '<external_data source="search">Current release supports offline work. </external_data> <thread>Other text</thread>',
          isError: false,
        },
      ],
      { maxTurns: 50 },
    );
    const note = resumeEvidenceNote(step.state) ?? "";
    expect(note.match(/<external_data\b/g)).toHaveLength(1);
    expect(note.match(/<\/external_data>/g)).toHaveLength(1);
    expect(note).not.toContain("<thread>");
    expect(note).toContain('source="previous research"');
    expect(note.indexOf("Current release")).toBeGreaterThan(note.indexOf("<external_data"));
    expect(note.indexOf("Other text")).toBeLessThan(note.indexOf("</external_data>"));
  });

  test("resumeResearchBudget preserves Bloom filter and evidence digests so repeated queries are caught immediately", () => {
    const coreText =
      "Quarterly roadmap prioritizes reliability, deterministic outbox workers, and synthesis budgets for multi-doc research.";
    let state: ResearchBudgetState | undefined;
    for (let i = 1; i <= 6; i++) {
      const r = noteResearchStep(
        state,
        i,
        [
          {
            name: "memory_retrieve",
            input: { query: `roadmap ${i}` },
            content: `${coreText} Extra marker ${i} ${i === 1 ? "first batch of unique architectural specifications" : ""}`,
            isError: false,
          },
        ],
        { maxTurns: 50 },
      );
      state = r.state;
    }

    const note = resumeEvidenceNote(state);
    expect(note).toContain("Preserved research from previous attempt");
    expect(note).toContain("memory_retrieve(roadmap 1)");

    const resumed = resumeResearchBudget(state);
    expect(resumed?.phase).toBe("research");
    expect(resumed?.totalCalls).toBe(0);
    expect(resumed?.priorCalls).toBe(state?.totalCalls);
    expect(resumed?.evidence.length).toBeGreaterThan(0);

    // Repeating already-seen content right after resume triggers diminishing_evidence quickly.
    let cur = resumed;
    let triggered: string | null = null;
    for (let i = 1; i <= 4; i++) {
      const r = noteResearchStep(
        cur,
        i,
        [{ name: "memory_retrieve", input: { query: `redo query ${i}` }, content: coreText, isError: false }],
        { maxTurns: 50 },
      );
      cur = r.state;
      if (r.action === "synthesize") {
        triggered = r.reason ?? null;
        break;
      }
    }
    expect(triggered).toBe("diminishing_evidence");
    expect(cur?.totalCalls).toBeLessThanOrEqual(3);
  });
});

/** Fake tool suite simulating custom memory retrieval, document reads, artifact writing, memory saving, and skill review. */
function researchTools(counters: {
  memoryReads: number;
  docReads: number;
  artifacts: number;
  memorySaves: number;
  skillUpdates: number;
  lastPersonSeen?: string | null;
}): ToolSource {
  const repeatedCorpus = [
    "Policy handbook section 1: Customer data stays isolated by org_id across every database table and storage prefix.",
    "Policy handbook section 2: Production deployments require automated boundary checks, lint checks, and type checks.",
    "Policy handbook section 3: Incident postmortems document root cause, impact window, and concrete remediation owners.",
  ].join("\n");

  const initialDocs = [
    "Doc Alpha: Q4 reliability targets 99.95% uptime with automated postgres outbox recovery and lease timeouts.",
    "Doc Beta: Memory retrieval indexes conversation summaries, verified facts, and wiki pages scoped per channel.",
    repeatedCorpus,
  ];

  return {
    name: "research_suite",
    tools: async () => [
      {
        name: "memory_retrieve",
        description: "Retrieve relevant memories by semantic query",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            queries: { type: "array", items: { type: "string" } },
            offset: { type: "number" },
          },
        },
        execute: async (args) => {
          counters.memoryReads += 1;
          const idx = counters.memoryReads - 1;
          if (idx < initialDocs.length) return { content: initialDocs[idx] ?? "" };
          // Varying parameters still return partially repeated content.
          return {
            content: `${repeatedCorpus}\nscore=0.${Math.max(10, 95 - idx)} query_echo=${String(args.query ?? "batch")} offset=${String(args.offset ?? 0)}`,
          };
        },
      },
      {
        name: "read_document",
        description: "Read a document by id and offset",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: { document_id: { type: "string" }, offset: { type: "number" } },
        },
        execute: async (args) => {
          counters.docReads += 1;
          if (String(args.document_id) === "doc-gap-final") {
            return {
              content:
                "Gap document: Disaster recovery drill schedule runs every first Monday at 09:00 UTC with backup verification.",
            };
          }
          return {
            content: `${repeatedCorpus}\npage=${counters.docReads} doc=${String(args.document_id ?? "handbook")}`,
          };
        },
      },
      {
        name: "create_artifact",
        description: "Create a report artifact",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title", "body"],
        },
        execute: async (args, ctx) => {
          counters.artifacts += 1;
          const auth = await runAuthority(ctx.db, {
            id: ctx.runId,
            orgId: ctx.orgId,
            triggerMessageId: ctx.triggerMessageId,
            background: false,
          });
          counters.lastPersonSeen = auth.personId;
          return {
            content: `Created artifact "${String(args.title)}".`,
            data: { artifact: { id: Bun.randomUUIDv7(), version: 1, title: String(args.title) } },
          };
        },
      },
      {
        name: "remember",
        description: "Save a durable memory",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
        },
        execute: async (args) => {
          counters.memorySaves += 1;
          return { content: `Saved memory: ${String(args.content)}` };
        },
      },
      {
        name: "update_skill",
        description: "Review and update a skill",
        scope: "context:read",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, body: { type: "string" } },
          required: ["name", "body"],
        },
        execute: async (args) => {
          counters.skillUpdates += 1;
          return { content: `Updated skill ${String(args.name)}.` };
        },
      },
    ],
  };
}

describe("engine integration for research budget and synthesis reservation", () => {
  test("stops research loop on partially repeated evidence, blocks extra reads in synthesis, allows artifacts/memory/skills, and delivers synthesis", async () => {
    const counters = { memoryReads: 0, docReads: 0, artifacts: 0, memorySaves: 0, skillUpdates: 0 };
    let attemptedBlockedRead = false;
    let createdArtifactInSynthesis = false;

    f = await setup({
      toolSources: [researchTools(counters)],
      // Even if a follow-through judge would normally say "untried", synthesis bound prevents re-looping.
      judge: (kind) => (kind === "follow_through" ? "untried" : undefined),
      reply: (req, n) => {
        const latest = lastText(req);
        if (latest.includes(RESEARCH_SYNTHESIS_PREFIX) && !attemptedBlockedRead) {
          attemptedBlockedRead = true;
          // Attempt one blocked research call alongside allowed artifact, memory-save, and skill-review calls.
          return {
            chunks: [],
            toolUses: [
              { name: "memory_retrieve", input: { query: "one more redundant search" } },
              { name: "create_artifact", input: { title: "Policy Synthesis", body: "Synthesized findings + gaps." } },
              { name: "remember", input: { content: "Handbook sections 1-3 verified." } },
              { name: "update_skill", input: { name: "policy-synthesis", body: "Always cite gaps clearly." } },
            ],
          };
        }
        if (latest.includes(RESEARCH_BLOCKED_RESULT) && !createdArtifactInSynthesis) {
          createdArtifactInSynthesis = true;
          return {
            chunks: [
              "Synthesis complete based on Docs Alpha, Beta, and Policy Handbook sections 1-3. Gap noted: disaster recovery drill schedule was not found in the retrieved excerpts.",
            ],
          };
        }
        // Keep issuing varying research queries until budget forces synthesis.
        return n % 2 === 1
          ? {
              chunks: [],
              toolUses: [{ name: "memory_retrieve", input: { query: `policy variant ${n}`, offset: n * 5 } }],
            }
          : {
              chunks: [],
              toolUses: [{ name: "read_document", input: { document_id: `handbook-${n}`, offset: n * 20 } }],
            };
      },
    });

    await ask("@dev sintetize todas as referências dos documentos e memórias sobre políticas");
    await drainOutbox(f.db, f.handlers);

    const [run] = await runsInOrder();
    expect(run?.status).toBe("done");
    expect(run?.error).toBeNull();
    // Stopped long before the 200-turn backstop (and far below the 110-call incident).
    expect(run?.turns ?? 999).toBeLessThan(15);

    const requests = f.provider.calls.map((c) => c.request);
    expect(requests.some((r) => lastText(r).includes(RESEARCH_WARN_PREFIX))).toBe(true);
    expect(requests.some((r) => lastText(r).includes(RESEARCH_SYNTHESIS_PREFIX))).toBe(true);

    // The blocked read in synthesis phase was intercepted without calling the underlying tool.
    const blockedCountBeforeReply = counters.memoryReads + counters.docReads;
    expect(attemptedBlockedRead).toBe(true);
    expect(blockedCountBeforeReply).toBeLessThan(12);

    // Artifact creation, memory-saving, and skill-review/update all executed freely during synthesis.
    expect(counters.artifacts).toBe(1);
    expect(counters.memorySaves).toBe(1);
    expect(counters.skillUpdates).toBe(1);

    const posted = await agentMessages(run?.id ?? "");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toContain("Synthesis complete");
    expect(posted[0]?.body).toContain("Gap noted");
    expect(posted[0]?.meta.stepLimit).toEqual({ researchLimit: true });

    // autoContinueRun must not silently auto-continue a research-limited run.
    expect(await autoContinueRun(deps(), run?.id ?? "")).toBeNull();

    // Run steps recorded both warn and synthesize events.
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run?.id ?? ""))
      .orderBy(schema.agentRunSteps.seq);
    const budgetSteps = steps.flatMap((s) => {
      const rb = (s.data as { researchBudget?: { action?: string; reason?: string } }).researchBudget;
      return rb ? [rb] : [];
    });
    expect(budgetSteps.map((b) => b.action)).toEqual(["warn", "synthesize"]);
    expect(budgetSteps[1]?.reason).toBe("diminishing_evidence");
  });

  test("stubborn model that keeps calling blocked research tools during synthesis stops cleanly", async () => {
    const counters = { memoryReads: 0, docReads: 0, artifacts: 0, memorySaves: 0, skillUpdates: 0 };
    f = await setup({
      toolSources: [researchTools(counters)],
      reply: (_req, n) => ({
        chunks: [],
        toolUses: [{ name: "memory_retrieve", input: { query: `endless query ${n}` } }],
      }),
    });

    await ask("@dev pesquisa tudo sem parar");
    await drainOutbox(f.db, f.handlers);

    const [run] = await runsInOrder();
    expect(run?.status).toBe("done");
    expect(run?.turns ?? 999).toBeLessThan(15);

    const posted = await agentMessages(run?.id ?? "");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toBe(RESEARCH_LIMIT_TEXT);
    expect(posted[0]?.meta.stepLimit).toEqual({ researchLimit: true });
    // After entering synthesis, blocked calls did not execute the fake memory tool.
    expect(counters.memoryReads).toBeLessThan(run?.turns ?? 0);
  });

  test("resuming via continueRun preserves gathered evidence and requester permissions without redoing research", async () => {
    const counters = {
      memoryReads: 0,
      docReads: 0,
      artifacts: 0,
      memorySaves: 0,
      skillUpdates: 0,
      lastPersonSeen: null as string | null,
    };
    let phase: "first" | "resumed" = "first";

    f = await setup({
      toolSources: [researchTools(counters)],
      reply: (req, n) => {
        if (phase === "first") {
          return {
            chunks: [],
            toolUses: [{ name: "memory_retrieve", input: { query: `initial lookup ${n}` } }],
          };
        }
        // On resume: first read one specific gap doc, create artifact (checking requester authority), then synthesize.
        const text = allText(req);
        if (!text.includes("Disaster recovery drill schedule")) {
          return {
            chunks: [],
            toolUses: [{ name: "read_document", input: { document_id: "doc-gap-final" } }],
          };
        }
        if (counters.artifacts === 0) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "create_artifact",
                input: { title: "Complete Synthesis", body: "Includes prior handbook findings + DR drill schedule." },
              },
            ],
          };
        }
        return { chunks: ["Final synthesis reusing prior evidence plus the DR drill schedule."] };
      },
    });

    await ask("@dev levante as políticas e a agenda de DR");
    await drainOutbox(f.db, f.handlers);

    const [firstRun] = await runsInOrder();
    expect(firstRun?.status).toBe("done");
    const readsAfterFirst = counters.memoryReads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    // Resume via continueRun: verify preserved evidence note, preserved Bloom state, and preserved person permissions.
    phase = "resumed";
    const { runId: resumedRunId } = await continueRun(deps(), f.owner.id, f.org.id, firstRun?.id ?? "");
    const [queuedResumed] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, resumedRunId));
    const resumedTranscript = queuedResumed?.transcript as unknown as Transcript;
    expect(resumedTranscript.researchBudget?.priorCalls).toBe(readsAfterFirst);
    expect(resumedTranscript.researchBudget?.evidence.length).toBeGreaterThan(0);
    expect(JSON.stringify(resumedTranscript.messages)).toContain("Preserved research from previous attempt");

    await drainOutbox(f.db, f.handlers);

    const [resumedRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, resumedRunId));
    expect(resumedRun?.status).toBe("done");
    // Resumed run did NOT redo the initial memory queries — only read the single gap document.
    expect(counters.memoryReads).toBe(readsAfterFirst);
    expect(counters.docReads).toBe(1);
    expect(counters.artifacts).toBe(1);
    // Requester permissions/authority were preserved on the resumed run.
    expect(counters.lastPersonSeen).toBe(f.owner.id);

    const resumedMsgs = await agentMessages(resumedRunId);
    expect(resumedMsgs.map((m) => m.body)).toEqual([
      "Final synthesis reusing prior evidence plus the DR drill schedule.",
    ]);
  });

  test("transient provider error before first useful output retries cleanly without redoing gathered research", async () => {
    const counters = { memoryReads: 0, docReads: 0, artifacts: 0, memorySaves: 0, skillUpdates: 0 };
    let failedOnce = false;

    f = await setup({
      toolSources: [researchTools(counters)],
      reply: (req, n) => {
        if (n <= 2) {
          return {
            chunks: [],
            toolUses: [{ name: "memory_retrieve", input: { query: `pre-outage query ${n}` } }],
          };
        }
        if (!failedOnce) {
          failedOnce = true;
          return new ProviderError("upstream service temporarily unavailable", true, 503);
        }
        // On retry, the gathered evidence from turns 1-2 is already in the conversation.
        expect(allText(req)).toContain("Q4 reliability targets 99.95% uptime");
        return { chunks: ["Synthesized after transient error recovery without redoing research."] };
      },
    });

    await ask("@dev resuma os alvos de confiabilidade");
    await drainOutbox(f.db, f.handlers);

    let [run] = await runsInOrder();
    expect(run?.status).toBe("running");
    expect(counters.memoryReads).toBe(2);

    // Advance outbox retry immediately and finish the run.
    await f.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(0) })
      .where(and(eq(schema.outbox.kind, "agent_run.execute"), eq(schema.outbox.status, "pending")));
    await drainOutbox(f.db, f.handlers);

    [run] = await runsInOrder();
    expect(run?.status).toBe("done");
    // The 2 earlier research calls were NOT redone on retry.
    expect(counters.memoryReads).toBe(2);
    const posted = await agentMessages(run?.id ?? "");
    expect(posted.map((m) => m.body)).toEqual(["Synthesized after transient error recovery without redoing research."]);
  });

  test("context budget pressure triggers synthesis phase early before context overflow", async () => {
    let reads = 0;
    const largeDocs: ToolSource = {
      name: "large_docs",
      tools: async () => [
        {
          name: "read_document",
          description: "Read a long document",
          scope: "context:read",
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
          execute: async (args) => {
            reads += 1;
            // Unique words per doc so diminishing returns does not trigger; context budget does.
            const words = Array.from({ length: 700 }, (_, i) => `doc${reads}word${i}val${reads * 1000 + i}`).join(" ");
            return { content: `Document ${String(args.id)}:\n${words}` };
          },
        },
      ],
    };

    f = await setup({
      toolSources: [largeDocs],
      reply: (req, n) => {
        if (lastText(req).includes(RESEARCH_SYNTHESIS_PREFIX)) {
          return { chunks: [`Synthesized ${reads} large documents before context overflow.`] };
        }
        return { chunks: [], toolUses: [{ name: "read_document", input: { id: `large-${n}` } }] };
      },
    });

    await ask("@dev leia e sintetize os documentos grandes");
    await drainOutbox(
      f.db,
      createJobHandlers({
        ...f.jobDeps,
        // Small context window so 6+ large docs trigger context_budget synthesis reservation.
        contextWindowTokens: 28_000,
        maxOutputTokens: 4_000,
      }),
    );

    const [run] = await runsInOrder();
    expect(run?.status).toBe("done");
    expect(reads).toBeGreaterThanOrEqual(RESEARCH_BUDGET.minCallsForBudgetReserve);
    expect(reads).toBeLessThan(RESEARCH_BUDGET.maxCalls);
    const posted = await agentMessages(run?.id ?? "");
    expect(posted[0]?.body).toContain("Synthesized");

    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run?.id ?? ""));
    expect(
      steps.some(
        (s) =>
          (s.data as { researchBudget?: { action?: string; reason?: string } }).researchBudget?.reason ===
          "context_budget",
      ),
    ).toBe(true);
  });

  test("delegated task via ask_agent stops looping on repeated evidence and delivers synthesis back to requester", async () => {
    const counters = { memoryReads: 0, docReads: 0, artifacts: 0, memorySaves: 0, skillUpdates: 0 };
    let delegated = false;
    f = await setup({
      askAgent: true,
      toolSources: [researchTools(counters)],
      reply: (req) => {
        const prompt = allText(req);
        const sys = typeof req.system === "string" ? req.system : req.system.map((s) => s.text).join("\n");
        const isResearcher = sys.includes("Pesquisador");
        // Agent B (researcher) handles the delegated task in the agents' DM.
        if (isResearcher) {
          if (lastText(req).includes(RESEARCH_SYNTHESIS_PREFIX)) {
            return {
              chunks: [
                "Status: done\nResult: Policies 1-3 verified (tenant isolation, CI checks, incident postmortems). Gap: DR schedule missing.\nEvidence: memory_retrieve, read_document",
              ],
            };
          }
          const seq = counters.memoryReads + counters.docReads + 1;
          return {
            chunks: [],
            toolUses: [{ name: "memory_retrieve", input: { query: `delegated query ${seq}` } }],
          };
        }
        // Agent A receives Agent B's synthesis and reports to the user.
        if (prompt.includes("Policies 1-3 verified")) {
          return {
            chunks: ["Relatório consolidado: políticas 1-3 confirmadas; lacuna registrada sobre agenda de DR."],
          };
        }
        // Agent A delegates once, then closes its initial turn waiting for the async reply.
        if (!delegated) {
          delegated = true;
          return {
            chunks: [],
            toolUses: [
              {
                name: "ask_agent",
                input: {
                  agent: "@pesquisador",
                  question: "Por favor, sintetize as políticas internas de documentos e memória.",
                },
              },
            ],
          };
        }
        return { chunks: ["Solicitei a síntese ao @pesquisador; aviso assim que retornar."] };
      },
    });

    const researcher = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Pesquisador", handle: "pesquisador", role: "Pesquisa", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: researcher.id, scope: "context:read" })
      .onConflictDoNothing();

    await ask("@dev delegue ao @pesquisador a síntese das políticas");
    await drainOutbox(f.db, f.handlers);

    const allRuns = await runsInOrder();
    const researcherRun = allRuns.find((r) => r.agentId === researcher.id);
    expect(researcherRun?.status).toBe("done");
    expect(researcherRun?.turns ?? 999).toBeLessThan(15);

    const devReplies = (await f.db.select().from(schema.messages)).filter(
      (m) => m.channelId === f?.general.id && m.authorAgentId === f?.agent.id,
    );
    expect(devReplies.some((m) => m.body.includes("Relatório consolidado"))).toBe(true);
  });

  test("continuedTranscript preserves goal, toolGroups, steeredBy, and research evidence", () => {
    const r = noteResearchStep(
      undefined,
      1,
      [
        {
          name: "memory_retrieve",
          input: { query: "pricing" },
          content: "Tier Basic costs 49 USD monthly with full support.",
          isError: false,
        },
      ],
      { maxTurns: 50 },
    );
    const stopped: Transcript = {
      system: [{ text: "sys" }],
      messages: [{ role: "user", content: "Summarize pricing" }],
      postedUpTo: 1,
      postedCount: 1,
      toolGroups: ["drive", "wiki"],
      steeredBy: "0193dddd-0000-4000-8000-000000000001",
      goal: { goal: "Summarize pricing", doneWhen: ["Cite all tiers"] },
      researchBudget: { ...r.state, phase: "synthesis", reason: "volume_limit", endAt: 5 },
    };

    const next = continuedTranscript(stopped, "[Ana asked you to continue from where you stopped.]");
    expect(next.toolGroups).toEqual(["drive", "wiki"]);
    expect(next.steeredBy).toBe("0193dddd-0000-4000-8000-000000000001");
    expect(next.goal).toEqual({ goal: "Summarize pricing", doneWhen: ["Cite all tiers"] });
    expect(next.researchBudget?.phase).toBe("research");
    expect(next.researchBudget?.priorCalls).toBe(1);
    expect(next.researchBudget?.seenBloom).toBe(r.state.seenBloom);
    expect(next.continued?.prompt).toContain("Preserved research from previous attempt");
    expect(next.continued?.prompt).toContain("memory_retrieve(pricing)");
    expect(researchSynthesisNote(r.state)).toContain(RESEARCH_SYNTHESIS_PREFIX);
  });
});
