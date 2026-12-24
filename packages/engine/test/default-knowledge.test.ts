import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@talos/db";
import type { ModelRequest } from "@talos/providers";
import { systemText } from "@talos/providers";
import {
  createJobHandlers,
  DEFAULT_KNOWLEDGE,
  DEFAULT_KNOWLEDGE_BODY_MAX,
  DEFAULT_KNOWLEDGE_HINT_MAX_CHARS,
  defaultKnowledgeBySlug,
  defaultKnowledgeCliSkills,
  defaultKnowledgeHint,
  defaultKnowledgeTurnHint,
  drainOutbox,
  enabledSkills,
  jobSkills,
  matchingDefaultKnowledge,
  postPersonMessage,
  SKILL_NAME,
  setAgentScopes,
  WEB_SCRAPING_KNOWLEDGE,
  withMatchingDefaultKnowledge,
} from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const SCRAPING_PROMPTS = [
  "extrai todos os produtos de https://loja.com.br",
  "raspar imóveis do portal",
  "raspa os preços da loja",
  "site dando 403 cloudflare",
  "scrape prices from this website",
  "playwright network response",
  "arquitetura medalhão bronze silver",
  "coleta os preços desse site pra mim",
  "o cookie _abck some depois de 10 requisições",
  "a página tem __NEXT_DATA__ com tudo",
];
const OTHER_PROMPTS = [
  "oi",
  "prepara o relatório da semana com os números de vendas",
  "cria uma peça visual editorial",
  "pesquisa na web quanto custa hoje lançar um satélite pequeno em órbita baixa e compara as opções",
  "migra os 40 endpoints da API antiga pro formato novo, roda os testes de cada um e abre um PR no fim",
  "faz o deploy do serviço de pagamentos em produção agora",
  "faz o deploy no cloudflare",
  "receita com raspa de limão",
  "pode começar",
];

/** The tool results of every run, in order. */
const toolResults = async () =>
  (await f.db.select().from(schema.agentRunSteps))
    .filter((s) => s.kind === "tool_result")
    .map((s) => s.data as { name: string; content: string; isError: boolean });

/** A workspace skill with this slug, on for the fixture's agent. */
async function workspaceSkill(slug: string, body = "Regras do workspace para coletar.") {
  const [s] = await f.db
    .insert(schema.skills)
    .values({ orgId: f.org.id, slug, name: slug, description: "Do workspace.", body, source: "custom" } as never)
    .returning();
  await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: f.agent.id, skillId: s?.id as string });
}

describe("every built-in knowledge entry", () => {
  test("is a valid, unique skill name with a short description and a bounded body", () => {
    const slugs = DEFAULT_KNOWLEDGE.map((k) => k.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const k of DEFAULT_KNOWLEDGE) {
      expect(SKILL_NAME.test(k.slug)).toBe(true);
      expect(k.slug.length).toBeLessThanOrEqual(64);
      expect(k.description.trim().length).toBeGreaterThan(0);
      expect(k.description.length).toBeLessThanOrEqual(300);
      expect(k.body.trim().length).toBeGreaterThan(0);
      expect(k.body.length).toBeLessThanOrEqual(DEFAULT_KNOWLEDGE_BODY_MAX);
      expect(defaultKnowledgeBySlug(` ${k.slug.toUpperCase()} `)).toBe(k);
    }
    expect(defaultKnowledgeHint().length).toBeGreaterThan(0);
    expect(defaultKnowledgeHint().length).toBeLessThanOrEqual(DEFAULT_KNOWLEDGE_HINT_MAX_CHARS);
    expect(defaultKnowledgeBySlug("nao-existe")).toBeNull();
  });

  test("keeps to the product's rules: no course links, no CAPTCHA solvers, no automation evasion", () => {
    for (const k of DEFAULT_KNOWLEDGE) {
      const text = [k.body, ...Object.values(k.files ?? {})].join("\n");
      for (const banned of [
        /gabrielgreco\.com/i,
        /curso-de-web-scraping/i,
        /2captcha/i,
        /capsolver/i,
        /anti-captcha/i,
        /disable-blink-features/i,
        /AutomationControlled/i,
        /ignore_default_args/i,
        /--enable-automation/i,
      ])
        expect(text).not.toMatch(banned);
      // It hands steps to people, asks for secrets and delivers files the product's way, and defers to # Approvals.
      expect(text).toContain("browser_ask_person");
      expect(text).toContain("request_secret");
      expect(text).toMatch(/create_artifact|upload_file/);
      expect(text).toContain("# Approvals");
    }
  });
});

describe("web scraping's triggers", () => {
  test("scraping and extraction from the web, in Portuguese and English", () => {
    for (const text of SCRAPING_PROMPTS) expect([text, WEB_SCRAPING_KNOWLEDGE.matches(text)]).toEqual([text, true]);
  });

  test("never ordinary requests", () => {
    for (const text of OTHER_PROMPTS) expect([text, WEB_SCRAPING_KNOWLEDGE.matches(text)]).toEqual([text, false]);
    expect(matchingDefaultKnowledge("   ")).toEqual([]);
  });

  test("a long message is matched in linear time", () => {
    const long = `${"a".repeat(200_000)} extra${"x ".repeat(100_000)}`;
    const started = performance.now();
    WEB_SCRAPING_KNOWLEDGE.matches(long);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("merging with the workspace's skills", () => {
  test("a workspace skill of the same slug takes its place", () => {
    const text = "raspar os preços do portal";
    expect(withMatchingDefaultKnowledge([], text).map((s) => s.name)).toEqual(["web-scraping"]);
    expect(withMatchingDefaultKnowledge([], "oi")).toEqual([]);
    const own = [{ name: "Web-Scraping", description: "Do workspace." }];
    expect(withMatchingDefaultKnowledge(own, text)).toEqual(own);
    expect(defaultKnowledgeCliSkills(new Set()).map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(defaultKnowledgeCliSkills(new Set(["WEB-SCRAPING"])).map((s) => s.slug)).toEqual(["local-scripts"]);
    expect(defaultKnowledgeTurnHint([])).toBe("");
    expect(defaultKnowledgeTurnHint([WEB_SCRAPING_KNOWLEDGE])).toBe(
      "# Built-in knowledge\nRelevant default knowledge for this task: load `web-scraping` with `load_skill` before acting.",
    );
  });
});

describe("the skill tools", () => {
  test("any agent with skills:read loads it with no skill installed; it is never a workspace skill", async () => {
    let step = 0;
    f = await setup({
      skillTools: true,
      reply: () => {
        step++;
        if (step === 1) return { chunks: [], toolUses: [{ name: "load_skill", input: { name: "web-scraping" } }] };
        if (step === 2)
          return {
            chunks: [],
            toolUses: [{ name: "read_skill_file", input: { name: "web-scraping", path: "nada.md" } }],
          };
        if (step === 3)
          return {
            chunks: [],
            toolUses: [{ name: "update_skill", input: { name: "web-scraping", old_text: "a", new_text: "b" } }],
          };
        return { chunks: ["ok"] };
      },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);

    const request = f.provider.calls[0]?.request as ModelRequest;
    const load = request.tools?.find((t) => t.name === "load_skill");
    expect(load?.description).toContain("built-in knowledge (web-scraping");
    const prompt = systemText(request.system ?? "");
    expect(prompt).toContain("# Available skills");
    expect(prompt).toContain("- web-scraping:");

    const [loaded, file, update] = await toolResults();
    expect(loaded).toMatchObject({ name: "load_skill", isError: false });
    expect(loaded?.content).toContain('Built-in knowledge "web-scraping" loaded.');
    expect(loaded?.content).toContain("## Integração com o TALOS");
    // The model reads the whole guide, its last part included.
    const sent = f.provider.calls
      .flatMap((c) => c.request.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)))
      .find((b) => b.type === "tool_result" && b.content.includes('Built-in knowledge "web-scraping" loaded.'));
    expect(sent?.type === "tool_result" ? sent.content : "").toContain("# Parte 6. Limites e entrega");
    expect(file).toMatchObject({ name: "read_skill_file", isError: true });
    expect(file?.content).toBe("No file nada.md in built-in knowledge web-scraping.");
    expect(update).toMatchObject({ name: "update_skill", isError: true });
    expect(update?.content).toContain("is built-in default knowledge and can't be modified directly");
    // Code only: no skill row, and the agent's skills stay its own.
    expect(await f.db.select().from(schema.skills)).toEqual([]);
    expect(await enabledSkills(f.db, f.org.id, f.agent.id)).toEqual([]);
    expect(await jobSkills(f.db, f.org.id, f.agent.id)).toEqual([]);
  });

  test("a workspace skill named web-scraping wins on load_skill and in the list", async () => {
    let step = 0;
    f = await setup({
      skillTools: true,
      reply: () =>
        ++step === 1
          ? { chunks: [], toolUses: [{ name: "load_skill", input: { name: "web-scraping" } }] }
          : { chunks: ["ok"] },
    });
    await workspaceSkill("web-scraping");
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);
    const prompt = systemText(f.provider.calls[0]?.request.system ?? "");
    expect(prompt.match(/^- web-scraping:/gm)?.length).toBe(1);
    expect(prompt).toContain("- web-scraping: Do workspace.");
    const [loaded] = await toolResults();
    expect(loaded?.content).toContain('Skill "web-scraping" (v1) loaded.');
    expect(loaded?.content).toContain("Regras do workspace para coletar.");
    expect(loaded?.content).not.toContain("Built-in knowledge");
  });

  test("without skills:read there is no load_skill, so no built-in knowledge", async () => {
    f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, [{ connectionId: null, scope: "drive:read" }]);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev raspa os preços da loja https://loja.example",
    });
    await drainOutbox(f.db, f.handlers);
    const request = f.provider.calls[0]?.request;
    expect(request?.tools?.map((t) => t.name) ?? []).not.toContain("load_skill");
    expect(systemText(request?.system ?? "")).not.toContain("web-scraping");
  });
});

describe("in a run", () => {
  test("an API run lists it only when the conversation calls for it, a follow-up included", async () => {
    f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    const say = async (body: string) => {
      await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
      await drainOutbox(f.db, f.handlers);
      return systemText(f.provider.calls.at(-1)?.request.system ?? "");
    };
    expect(await say("@dev oi")).not.toContain("# Available skills");
    const scraping = await say("@dev extrai todos os produtos de https://loja.com.br");
    expect(scraping).toContain("# Available skills");
    expect(scraping).toContain("- web-scraping:");
    // The next turn's words alone don't call for it; the conversation still does.
    expect(await say("@dev pode começar")).toContain("- web-scraping:");
  });

  test("a CLI session gets it as a skill folder, and a line in the turn only when the words call for it", async () => {
    f = await setup({ chatTools: true, skillTools: true });
    await cliAgent(f, { model: "auto" });
    const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
    const handlers = createJobHandlers({
      ...f.jobDeps,
      quickAck: true,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
    await post(f, "@dev prepara o relatório da semana");
    await drainOutbox(f.db, handlers);
    const quiet = seen[0];
    expect(quiet?.skills?.map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(quiet?.skills?.[0]?.body).toBe(WEB_SCRAPING_KNOWLEDGE.body);
    expect(quiet?.thisTurn ?? "").not.toContain("# Built-in knowledge");

    await post(f, "@dev raspa os preços do portal https://precos.example");
    await drainOutbox(f.db, handlers);
    const scraping = seen.at(-1);
    expect(scraping?.skills?.map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(scraping?.thisTurn ?? "").toContain(defaultKnowledgeTurnHint([WEB_SCRAPING_KNOWLEDGE]));

    // A trade a message names is said in its turn and never changes the folders: they are read as the CLI starts, so
    // another set would restart it and end what the agent left running in the background.
    await post(f, "@dev responde a avaliação da loja online sobre a troca do pedido");
    await drainOutbox(f.db, handlers);
    const trade = seen.at(-1);
    expect(trade?.skills).toEqual(quiet?.skills ?? []);
    expect(trade?.thisTurn ?? "").toContain("`oficio-loja`");
  });
});
