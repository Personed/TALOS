import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@talos/db";
import { systemText } from "@talos/providers";
import {
  defaultKnowledgeBySlug,
  defaultKnowledgeCliSkills,
  drainOutbox,
  matchingDefaultKnowledge,
  postPersonMessage,
  standingWordsOf,
  TRADE_KNOWLEDGE,
  withMatchingDefaultKnowledge,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/** The trades (docs/adr/doug-0167-craft-out-of-the-box.md). */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const slugsFor = (text: string, standing = "") => matchingDefaultKnowledge(text, standing).map((k) => k.slug);
const trades = (text: string, standing = "") => slugsFor(text, standing).filter((s) => s.startsWith("oficio-"));

/** Ordinary requests of each trade, the way people write them. */
const ASKS: Record<string, string[]> = {
  "oficio-saude": [
    "escreve a mensagem pra confirmar as consultas de amanhã dos pacientes",
    "faz um post sobre clareamento pra clínica",
    "responde essa avaliação do consultório no Google",
  ],
  "oficio-imobiliaria": [
    "escreve o anúncio desse apê na Vila Mariana",
    "chegou um lead perguntando do imóvel da rua Augusta",
    "monta o contrato de locação com fiador",
  ],
  "oficio-loja": [
    "a cliente quer devolver o vestido que comprou no site",
    "monta a recuperação de carrinho abandonado",
    "o cliente pediu reembolso do frete",
  ],
  "oficio-servicos": [
    "faz uma proposta pra padaria de gestão de Instagram",
    "monta um orçamento de consultoria",
    "o cliente tá 15 dias atrasado no pagamento da mensalidade",
  ],
  "oficio-atendimento": [
    "responde essa reclamação no Reclame Aqui",
    "chegou notificação do Procon",
    "monta as respostas prontas do suporte",
  ],
  "oficio-infoproduto": [
    "planeja o lançamento do meu curso de confeitaria",
    "configura o order bump na Hotmart",
    "escreve a página do curso online",
  ],
};

/** Requests of other work, in which no trade is listed. */
const OTHERS = [
  "oi",
  "pode começar",
  "prepara o relatório da semana com os números de vendas",
  "faz o deploy do serviço de pagamentos em produção agora",
  "o CFO pediu o fechamento do trimestre",
  "atualiza o CRM com os contatos da feira",
  "abre um ticket no Linear pro bug do login",
  "qual o status do pedido de compra dos servidores",
  "manda o contrato pro jurídico revisar",
  "faz o lançamento da feature nova no changelog",
  "troca a cor do botão pra verde",
  "receita com raspa de limão",
];

describe("the trades' triggers", () => {
  test("each trade's ordinary requests list it", () => {
    for (const [slug, asks] of Object.entries(ASKS))
      for (const text of asks) expect([text, trades(text).includes(slug)]).toEqual([text, true]);
  });

  test("other work lists none", () => {
    for (const text of OTHERS) expect([text, trades(text)]).toEqual([text, []]);
  });

  test("the workspace's context and the agent's role list the trade in every run, even a plain hello", () => {
    const clinic = "Clínica odontológica em Campinas com 4 dentistas.\nYou are Atendimento (@atendimento), Agenda.";
    expect(trades("oi")).toEqual([]);
    expect(trades("oi", clinic)).toEqual(["oficio-saude"]);
    expect(trades("oi", "Imobiliária na Zona Sul, vendas e locação")).toEqual(["oficio-imobiliaria"]);
    // Only trades stand: a context that mentions scripts doesn't list the guide to the person's scripts on every run.
    expect(slugsFor("oi", "temos scripts em python no nosso computador")).toEqual([]);
    expect(
      withMatchingDefaultKnowledge([{ name: "oficio-saude", description: "Do workspace." }], "oi", clinic),
    ).toEqual([{ name: "oficio-saude", description: "Do workspace." }]);
  });

  test("a long text is matched in linear time", () => {
    const long = `${"a".repeat(200_000)} ${"cl ".repeat(100_000)}`;
    const started = performance.now();
    for (const k of TRADE_KNOWLEDGE) k.matches(long);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("what the trades say", () => {
  test("each one ends with how the product delivers, asks and holds back", () => {
    for (const k of TRADE_KNOWLEDGE) {
      expect(k.standing).toBe(true);
      expect(k.body).toContain("## Como entregar");
      expect(k.body).toContain("# Approvals");
      expect(k.body).toContain("create_skill");
      expect(defaultKnowledgeBySlug(k.slug)).toBe(k);
    }
  });

  test("the rules a professional wouldn't miss are there", () => {
    const body = (slug: string) => defaultKnowledgeBySlug(slug)?.body ?? "";
    expect(body("oficio-saude")).toContain("proibido anunciar preço, promoção, desconto");
    expect(body("oficio-saude")).toContain("dado pessoal sensível");
    expect(body("oficio-imobiliaria")).toContain("CRECI");
    expect(body("oficio-imobiliaria")).toContain("Uma só garantia por contrato");
    expect(body("oficio-loja")).toContain("7 dias corridos do recebimento");
    expect(body("oficio-servicos")).toContain("art. 42 do CDC");
    expect(body("oficio-atendimento")).toContain("10 dias");
    expect(body("oficio-infoproduto")).toContain("Escassez só verdadeira");
  });
});

describe("in a session's folders and a run", () => {
  test("a CLI session carries a trade only where its standing words name it", () => {
    expect(defaultKnowledgeCliSkills(new Set()).map((s) => s.slug)).toEqual(["web-scraping", "local-scripts"]);
    expect(defaultKnowledgeCliSkills(new Set(), "Imobiliária em São Paulo").map((s) => s.slug)).toEqual([
      "web-scraping",
      "local-scripts",
      "oficio-imobiliaria",
    ]);
    expect(defaultKnowledgeCliSkills(new Set(["oficio-imobiliaria"]), "Imobiliária").map((s) => s.slug)).toEqual([
      "web-scraping",
      "local-scripts",
    ]);
  });

  test("standing words are read back from a run's system text", () => {
    const system = `You work in "Acme".\n# About the organization\nLoja online de moda.\n# Other\nx\nYou are Ana (@ana), SAC, an AI agent.`;
    expect(standingWordsOf(system)).toBe("Loja online de moda.\nYou are Ana (@ana), SAC, an AI agent.");
    expect(standingWordsOf("nothing here")).toBe("");
  });

  test("a clinic's workspace lists its trade in a plain hello; another workspace doesn't", async () => {
    f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
    const say = async () => {
      await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
      await drainOutbox(f.db, f.handlers);
      return systemText(f.provider.calls.at(-1)?.request.system ?? "");
    };
    expect(await say()).not.toContain("oficio-");
    await f.db
      .update(schema.organizations)
      .set({ context: "Clínica odontológica em Campinas, 4 dentistas." })
      .where(eq(schema.organizations.id, f.org.id));
    const prompt = await say();
    expect(prompt).toContain("- oficio-saude:");
    expect(prompt).not.toContain("- oficio-loja:");
  });
});
