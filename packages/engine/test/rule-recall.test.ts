import { afterEach, expect, test } from "bun:test";
import { schema } from "@talos/db";
import { systemText } from "@talos/providers";
import { drainOutbox, postPersonMessage } from "../src";
import { rulesForPerson } from "../src/context/rules";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

test("an old exact reference and a shared topic reach the model alongside recent authorized directions", async () => {
  const prompts: string[] = [];
  const fx = await setup({
    contextTools: true,
    reply: (req) => {
      prompts.push(systemText(req.system));
      return { chunks: ["Feito."] };
    },
  });
  f = fx;
  const orgId = fx.org.id,
    agentId = fx.agent.id,
    personId = fx.owner.id;
  const outsider = await addMember(fx.db, orgId, "member", "outro");
  const channelId = fx.general.id;
  const elsewhere = Bun.randomUUIDv7();
  const rule = (content: string, index: number) => ({
    orgId,
    agentId,
    scopeId: agentId,
    scopeType: "agent",
    kind: "rule" as const,
    createdByKind: "person" as const,
    createdById: personId,
    content,
    createdAt: new Date(Date.UTC(2026, 0, 1) + index * 60000),
  });
  // More decoys than the usual ranking pool. The reference must match as a whole, and both the
  // client name and the subject are shared by multiple rules, so neither term has a full vote.
  const rows = [
    { ...rule("Para OS-2491, mostre o imposto por município.", 0), channelIds: [channelId] },
    rule("Fatura da Pérola deve incluir o custo por filial.", 1),
    ...Array.from({ length: 256 }, (_, i) =>
      rule(`Prepare OS-2491${i} para ${i % 2 === 0 ? "Pérola, contrato" : "Marfim, fatura"}.`, 2 + i),
    ),
    rule("Mostrar receita antes de despesa.", 300),
    rule("Mostrar despesa antes de receita.", 301),
    ...Array.from({ length: 36 }, (_, i) => ({
      ...rule(`Reservado OS-2491 Pérola fatura ${i}.`, 400 + i),
      channelIds: [elsewhere],
    })),
    { ...rule("Regra privada OS-2491.", 500), scopeType: "person", scopeId: outsider.id, createdById: outsider.id },
    { ...rule("Regra de outro membro OS-2491.", 501), createdById: outsider.id },
    { ...rule("Regra arquivada OS-2491.", 502), status: "archived" as const },
  ];
  for (let i = 0; i < rows.length; i += 50) await fx.db.insert(schema.contextItems).values(rows.slice(i, i + 50));
  await postPersonMessage(fx, personId, orgId, channelId, { body: "@dev prepare a fatura da Perola para OS-2491" });
  await drainOutbox(fx.db, fx.handlers);
  const prompt = prompts.find((p) => p.includes("# Rules people gave you")) ?? "";
  expect(prompt).toContain("imposto por município");
  expect(prompt).toContain("custo por filial");
  expect(prompt).toContain("Mostrar receita antes de despesa.");
  expect(prompt.indexOf("Mostrar despesa antes de receita.")).toBeGreaterThan(
    prompt.indexOf("Mostrar receita antes de despesa."),
  );
  expect(prompt).not.toMatch(/Reservado OS|Regra privada|Regra de outro membro|Regra arquivada/);

  const input = { orgId, agentId, ownerUserId: personId, personId, channelId };
  const recent = await rulesForPerson(fx.db, input);
  expect(recent).toHaveLength(30);
  expect(recent.at(-1)?.content).toBe("Mostrar despesa antes de receita.");
  expect(recent.some((r) => r.content.includes("imposto por município"))).toBe(false);
  const found = await rulesForPerson(fx.db, { ...input, query: "OS-2491" });
  expect(found).toHaveLength(30);
  expect(found.slice(-20)).toEqual(recent.slice(-20));
  expect(found.some((r) => r.content.includes("imposto por município"))).toBe(true);
  const other = await rulesForPerson(fx.db, { ...input, channelId: elsewhere, query: "OS-2491" });
  expect(other.some((r) => r.content.includes("imposto por município"))).toBe(false);
  expect(other.some((r) => r.content.includes("Reservado OS"))).toBe(true);
});
