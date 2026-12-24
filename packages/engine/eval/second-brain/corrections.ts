// bun packages/engine/eval/second-brain/corrections.ts
// Exhaustive retrieval, not a model-quality score. Each stored correction gets two independent requests.
import assert from "node:assert/strict";
import { schema } from "@talos/db";
import { rulesForPerson } from "../../src/context/rules";
import { setup } from "../../test/fixtures";

const clients = [
  "Marfim",
  "Jatobá",
  "Aurora",
  "Horizonte",
  "Cedro",
  "Turmalina",
  "Quartzo",
  "Lótus",
  "Carvalho",
  "Magnólia",
  "Orvalho",
  "Acácia",
  "Cardeal",
  "Íris",
  "Jacarandá",
  "Laranjeira",
  "Bambu",
  "Ipê",
  "Estrela",
  "Pérola",
  "Ágata",
  "Pitangueira",
  "Jasmim",
  "Platina",
  "Cristal",
  "Paineira",
  "Rubi",
  "Bromélia",
  "Hortênsia",
  "Safira",
  "Violeta",
  "Cerejeira",
];
const topics = [
  "contrato",
  "fatura",
  "proposta",
  "orçamento",
  "cronograma",
  "certidão",
  "relatório",
  "apólice",
  "balancete",
  "roteiro",
  "campanha",
  "inventário",
  "cotação",
  "recibo",
  "comunicado",
  "folha",
];
const cases = clients.flatMap((client) => topics.map((topic) => ({ client, topic })));
const f = await setup();
try {
  const orgId = f.org.id,
    agentId = f.agent.id,
    personId = f.owner.id;
  const rows = cases.map(({ client, topic }, i) => ({
    orgId,
    agentId,
    scopeId: agentId,
    scopeType: "agent" as const,
    kind: "rule" as const,
    createdByKind: "person" as const,
    createdById: personId,
    content: `Para ${client}, em ${topic} (OS-${1000 + i}), incluir o centro de custo ${7000 + i}.`,
    createdAt: new Date(Date.UTC(2025, 0, 1) + ((i * 137 + 59) % cases.length) * 60000),
  }));
  for (let i = 0; i < rows.length; i += 64) await f.db.insert(schema.contextItems).values(rows.slice(i, i + 64));
  let misses = 0;
  for (const mode of ["reference", "client-topic"]) {
    const ms: number[] = [];
    const missed: number[] = [];
    for (const [i, { client, topic }] of cases.entries()) {
      const query =
        mode === "reference"
          ? `Revise a OS-${1000 + i}`
          : `Pode revisar ${topic} de ${client}?`.normalize("NFD").replace(/\p{Diacritic}/gu, "");
      const start = performance.now();
      const found = await rulesForPerson(f.db, {
        orgId,
        agentId,
        ownerUserId: personId,
        personId,
        channelId: f.general.id,
        query,
      });
      ms.push(performance.now() - start);
      assert.ok(found.length <= 30);
      if (!found.some((r) => r.content === rows[i]?.content)) missed.push(i);
    }
    ms.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        mode,
        total: cases.length,
        hits: cases.length - missed.length,
        misses: missed.length,
        p95ms: ms[Math.floor(ms.length * 0.95)],
        firstMisses: missed.slice(0, 8),
      }),
    );
    misses += missed.length;
  }
  assert.equal(misses, 0);
} finally {
  await f.close();
}
