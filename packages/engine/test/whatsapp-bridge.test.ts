import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway, WhatsAppGatewayError } from "@talos/adapters";
import { and, eq, schema } from "@talos/db";
import {
  answerWhatsAppChat,
  askWhoThisIs,
  buildRunContext,
  clearWhatsAppBrain,
  clientWorkFor,
  confirmWhoThisIs,
  createWhatsAppAccount,
  createWhatsAppToolSource,
  draftWhatsAppInstructions,
  fitWhatsAppPrompt,
  getWhatsAppBrain,
  handleWhatsAppEvent,
  insertMessage,
  memberNamedLike,
  mirrorAgentReply,
  openPersonAgentDm,
  parseInstructionsDraft,
  postPersonMessage,
  retryWhatsAppMessage,
  runBlockAct,
  sendWhatsAppSuggestion,
  setWhatsAppBrain,
  setWhatsAppContact,
  skillsForChat,
  type ToolContext,
  updateWhatsAppAccount,
  WHATSAPP_AGENT_JOB,
  WHATSAPP_ASK_MEMBER_JOB,
  WHATSAPP_LINK_CONFIRM_JOB,
  type WhatsAppAgentDeps,
  whatsappAgentPrompt,
  whatsappAgentState,
  whatsappBrainOf,
  whatsappThinker,
} from "../src";
import { whatsappDirectionLine } from "../src/whatsapp/direction-line";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * The number's own AI and the bridge to its agent's work (docs/adr/doug-0004-whatsapp-bridge.md): what thinks on a
 * number apart from the agent, what the agent knows reaching its WhatsApp answers, and the agent in the workspace
 * reading and writing the number's conversations as the same person.
 */

let f = undefined as unknown as Fixture;
afterEach(async () => {
  // The pure tests open no database: only a fixture this test made is closed.
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

const ANA = "5511999990000@s.whatsapp.net";
const reply = () => ({ chunks: [JSON.stringify({ action: "reply", messages: ["Oi!"], note: "" })] });

async function number(gateway = createFakeWhatsAppGateway(), label = "Comercial") {
  const deps: WhatsAppAgentDeps = {
    db: f.db,
    gateway,
    keyWrappers: [f.keyWrapper],
    pubsub: f.pubsub,
    hookBase: "http://agentes:3000",
    models: f.gateway,
    machines: null,
    context: f.context,
    sleep: async () => {},
  };
  const account = await createWhatsAppAccount(deps, f.owner.id, f.org.id, { label });
  const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
  if (!row) throw new Error("WhatsApp account missing");
  const { instanceId } = row;
  const secret = gateway.last("connect")?.token as string;
  const post = (payload: unknown) => handleWhatsAppEvent(deps, secret, payload);
  await post({
    event: "Connected",
    data: { status: "open", jid: "5511911112222:3@s.whatsapp.net", pushName: "Ana" },
    instanceId,
  });
  await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: f.agent.id, agentOn: true });
  let seq = 0;
  const hears = async (body: string, jid = ANA) => {
    const id = `IN${++seq}`;
    await post({
      event: "Message",
      data: {
        Info: {
          Chat: jid,
          Sender: jid,
          IsFromMe: false,
          ID: id,
          PushName: "Ana",
          Timestamp: new Date(Date.now() + seq).toISOString(),
        },
        Message: { conversation: body },
      },
      instanceId,
    });
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, WHATSAPP_AGENT_JOB));
    const [stored] = await f.db
      .select()
      .from(schema.whatsappMessages)
      .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, id)));
    const job = jobs.find((j) => j.payload.messageId === stored?.id);
    if (!job) throw new Error("no job queued");
    return { chatId: String(job.payload.chatId), messageId: String(job.payload.messageId) };
  };
  return { gateway, deps, account, hears, post };
}

const lastRequest = () => f.provider.calls.at(-1)?.request;

describe("the number's own AI", () => {
  test("an API model picked for the number thinks there; the agent keeps its own", async () => {
    f = await setup({ reply });
    const { deps, account, hears } = await number();
    const view = await setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { model: "claude-haiku-5-5" });
    expect([view.own, view.brain, view.apiModel]).toEqual([true, "model", "claude-haiku-5-5"]);

    expect(await answerWhatsAppChat(deps, await hears("oi"))).toBe("reply");
    expect(lastRequest()?.model).toBe("claude-haiku-5-5");
    const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    expect(agent?.model).toBe(f.agent.model);
    // Its use is the agent's, as any answer of it.
    const usage = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.agentId, f.agent.id));
    expect(usage.at(-1)?.model).toBe("claude-haiku-5-5");

    const back = await clearWhatsAppBrain(deps, f.owner.id, f.org.id, account.id);
    expect([back.own, back.apiModel]).toEqual([false, f.agent.model]);
    await answerWhatsAppChat(deps, await hears("e agora?"));
    expect(lastRequest()?.model).toBe(f.agent.model);
  });

  test("only what the agent's computer offers, and a model of the catalog", async () => {
    f = await setup({ reply });
    const { deps, account } = await number();
    await expect(
      setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { brain: { brain: "claude_code" } }),
    ).rejects.toThrow("needs a connected computer");
    await expect(
      setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { brain: { brain: "cursor" } }),
    ).rejects.toThrow("WhatsApp answers with");
    await expect(setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { model: "gpt-nope" })).rejects.toThrow(
      "catalog",
    );
  });

  test("someone who can't manage connectors neither reads nor sets it", async () => {
    f = await setup({ reply });
    const { deps, account } = await number();
    const bia = await addMember(f.db, f.org.id, "member", "Bia");
    await expect(getWhatsAppBrain(deps, bia.id, f.org.id, account.id)).rejects.toThrow();
    await expect(setWhatsAppBrain(deps, bia.id, f.org.id, account.id, { model: "claude-haiku-5-5" })).rejects.toThrow();
  });

  test("another agent for the number starts on its own AI", async () => {
    f = await setup({ reply });
    const { deps, account } = await number();
    await setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { model: "claude-haiku-5-5" });
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: null });
    const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
    expect(row?.brain).toBeNull();
  });

  test("a plan in place of the agent's: its kind, account, model and effort", () => {
    const setting = whatsappBrainOf({ brain: "codex", model: "gpt-5.5", account: null, effort: "low" });
    expect(setting).toEqual({ brain: "codex", model: "gpt-5.5", account: null, effort: "low" });
    expect(whatsappBrainOf({ brain: "cursor" })).toBeNull();
    expect(whatsappBrainOf(null)).toBeNull();
    const agent = { id: "a", brain: "model", model: "claude-sonnet-5-5" } as Parameters<typeof whatsappThinker>[0];
    const thinker = whatsappThinker(agent, setting);
    expect([thinker.brain, thinker.brainModel, thinker.brainEffort, thinker.model]).toEqual([
      "codex",
      "gpt-5.5",
      "low",
      "claude-sonnet-5-5",
    ]);
  });
});

describe("what the agent knows, on WhatsApp", () => {
  test("the organization's context, its pinned memory and its skills reach the answer; a DM's memory doesn't", async () => {
    f = await setup({ reply });
    const { deps, hears } = await number();
    await f.db
      .update(schema.organizations)
      .set({ context: "Produtora de podcasts em SP." })
      .where(eq(schema.organizations.id, f.org.id));
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      pinned: true,
      content: "O pacote mensal custa R$ 4.000 com 4 episódios.",
    });
    const [dm] = await f.db
      .insert(schema.channels)
      .values({ orgId: f.org.id, name: "dm", kind: "dm", visibility: "private" })
      .returning();
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      pinned: true,
      channelIds: [dm?.id ?? ""],
      content: "Segredo do DM: o cliente X vai sair.",
    });
    const [skill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "orcamento",
        name: "orcamento",
        description: "Como montar um orçamento de podcast",
        body: "Pergunte quantos episódios por mês antes de passar valor.",
        source: "manual",
      })
      .returning();
    await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: f.agent.id, skillId: skill?.id ?? "" });

    await answerWhatsAppChat(deps, await hears("quanto custa o podcast mensal?"));
    const prompt = String(lastRequest()?.messages[0]?.content);
    expect(prompt).toContain("Produtora de podcasts em SP.");
    expect(prompt).toContain("R$ 4.000");
    expect(prompt).toContain("Pergunte quantos episódios por mês");
    expect(prompt).not.toContain("Segredo do DM");
    expect(String(lastRequest()?.system)).toContain("What is internal stays inside");
  });

  test("skills: all whole when they fit, else the ones the conversation talks about", () => {
    const list = [
      { name: "orcamento", description: "orçamento de podcast", body: "a".repeat(100) },
      { name: "edicao", description: "edição de vídeo", body: "b".repeat(100) },
    ];
    expect(skillsForChat(list, "oi").every((s) => s.body)).toBe(true);
    const tight = skillsForChat(list, "quero um orcamento de podcast", 150);
    expect(tight.map((s) => Boolean(s.body))).toEqual([true, false]);
  });
});

describe("the bridge: the agent in the workspace reads and writes WhatsApp", () => {
  async function reviewedDraft() {
    f = await setup({ reply });
    const { deps, gateway, account, hears, post } = await number();
    const first = await hears("quanto custa?");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "Salve a sugestão revisada",
    });
    const ctx = ctxFor({ channelId: dm.id, triggerMessageId: trigger.id, runId: Bun.randomUUIDv7() });
    const tools = await toolsFor(deps, ctx);
    const read = tools.find((tool) => tool.name === "whatsapp_read");
    const suggest = tools.find((tool) => tool.name === "whatsapp_suggest");
    if (!read || !suggest) throw new Error("WhatsApp tools missing");
    const source = (await read.execute({ conversation: first.chatId }, ctx)).data;
    const draft = { ...source, text: "O total estimado é R$ 950." };
    const save = (text = draft.text) => suggest.execute({ ...draft, text }, ctx);
    const saved = await save();
    expect(saved.isError).toBeFalsy();
    const suggestionId = String(saved.data?.suggestionId);
    const send = (userId = f.owner.id) =>
      sendWhatsAppSuggestion(deps, userId, f.org.id, account.id, first.chatId, { suggestionId, keepFailed: true });
    const pending = async () => {
      const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, first.chatId));
      return chat?.suggestion;
    };
    const fail = (status: number, message: string) => {
      const original = gateway.sendText;
      gateway.sendText = async () => {
        gateway.sendText = original;
        throw new WhatsAppGatewayError(status, message);
      };
    };
    return { account, deps, first, hears, post, gateway, suggestionId, send, pending, fail, save, ctx, read, suggest };
  }

  test("two reviewers racing to confirm the same reviewed draft send it only once", async () => {
    const { account, deps, gateway, pending, send } = await reviewedDraft();
    const colleague = await addMember(f.db, f.org.id, "member", "Bia");
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { people: [f.owner.id, colleague.id] });
    const results = await Promise.allSettled([send(), send(colleague.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ sentCount: 1 }) }),
    ]);
    expect(results.filter((r) => r.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: "whatsapp.suggestion_stale" }) }),
    ]);
    expect(gateway.calls.filter((c) => c.op === "send")).toEqual([
      expect.objectContaining({ text: "O total estimado é R$ 950." }),
    ]);
    expect(await pending()).toBeNull();
  });

  test("reviewed draft survives a disconnected whatsmeow session, but not an uncertain gateway failure", async () => {
    const { fail, pending, send, suggestionId, gateway } = await reviewedDraft();
    fail(503, "whatsapp session is not connected");
    await expect(send()).rejects.toMatchObject({ status: 503 });
    expect((await pending())?.id).toBe(suggestionId);
    fail(503, "upstream unavailable");
    await expect(send()).rejects.toMatchObject({ status: 503 });
    expect(await pending()).toBeNull();
    await expect(send()).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
  });

  test("confirming a replaced reviewed draft does not send or clear its replacement", async () => {
    const { account, deps, first, gateway, pending, send, save, suggestionId } = await reviewedDraft();
    const replacement = await save("O total revisado é R$ 900.");
    expect(replacement.isError).toBeFalsy();
    const replacementId = String(replacement.data?.suggestionId);
    expect(replacementId).not.toBe(suggestionId);
    await expect(send()).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    expect((await pending())?.id).toBe(replacementId);
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
    await expect(
      sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, first.chatId, { suggestionId: replacementId }),
    ).resolves.toMatchObject({ sentCount: 1 });
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["O total revisado é R$ 900."]);
  });

  test("reviewed confirmation cannot cross accounts or conversations with the same contact name", async () => {
    const { account, deps, first, gateway, hears, pending, send, suggestionId, ctx, read, suggest } =
      await reviewedDraft();
    const sameName = await hears("quanto custa para mim?", "5511999990001@s.whatsapp.net");
    const other = await number(gateway, "Suporte");
    const sameJid = await other.hears("quanto custa nesta conta?");
    for (const [accountId, chatId] of [
      [account.id, sameName.chatId],
      [other.account.id, first.chatId],
      [other.account.id, sameJid.chatId],
    ] as const) {
      await expect(
        sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, accountId, chatId, { suggestionId }),
      ).rejects.toThrow();
    }
    const source = (await read.execute({ conversation: first.chatId }, ctx)).data;
    expect(
      (await suggest.execute({ ...source, conversation: sameJid.chatId, text: "Não envie isto." }, ctx)).isError,
    ).toBe(true);
    expect((await pending())?.id).toBe(suggestionId);
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
    await expect(send()).resolves.toMatchObject({ sentCount: 1 });
    expect(gateway.calls.filter((c) => c.op === "send")).toEqual([
      expect.objectContaining({ to: ANA, text: "O total estimado é R$ 950." }),
    ]);
  });

  test.each([0, 408, 502, 504])(
    "a lost acknowledgement after partial delivery (%i) cannot duplicate a text",
    async (status) => {
      f = await setup({ reply });
      const { account, deps, gateway, hears } = await number();
      const { chatId, messageId } = await hears("quanto custa?");
      const suggestionId = Bun.randomUUIDv7();
      const messages = ["O total é R$ 950.", "Posso enviar os detalhes."];
      await f.db
        .update(schema.whatsappChats)
        .set({
          suggestion: {
            id: suggestionId,
            agentId: f.agent.id,
            messages,
            forMessageId: messageId,
            action: "reply",
            note: "",
            createdAt: new Date().toISOString(),
          },
        })
        .where(eq(schema.whatsappChats.id, chatId));
      const original = gateway.sendText;
      let attempt = 0;
      gateway.sendText = async (token, input) => {
        const result = await original(token, input);
        if (++attempt === 2) throw new WhatsAppGatewayError(status, "lost acknowledgement");
        return result;
      };
      const result = await sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, chatId, {
        suggestionId,
        keepFailed: true,
      });
      const accepted = () => gateway.calls.filter((c) => c.op === "send").map((c) => c.text);
      expect(accepted()).toEqual(messages);
      const uncertainId = result.messageIds[1];
      if (!uncertainId) throw new Error("Missing unconfirmed message");
      await expect(retryWhatsAppMessage(deps, f.owner.id, f.org.id, account.id, uncertainId)).rejects.toMatchObject({
        code: "whatsapp.delivery_uncertain",
      });
      await expect(
        sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, chatId, { suggestionId }),
      ).rejects.toThrow();
      expect(accepted()).toEqual(messages);
    },
  );

  test("only the untouched tail is eligible for retry after a lost acknowledgement", async () => {
    f = await setup({ reply });
    const { account, deps, gateway, hears } = await number();
    const { chatId } = await hears("quanto custa?");
    const original = gateway.sendText;
    gateway.sendText = async (token, input) => {
      await original(token, input);
      gateway.sendText = original;
      throw new WhatsAppGatewayError(500, "lost acknowledgement");
    };
    const result = await sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, chatId, {
      messages: ["Primeira.", "Segunda."],
      keepFailed: true,
    });
    expect(result).toMatchObject({ sentCount: 0, uncertain: true });
    const [uncertain, untouched] = result.messageIds;
    if (!uncertain || !untouched) throw new Error("Missing partial result");
    await expect(retryWhatsAppMessage(deps, f.owner.id, f.org.id, account.id, uncertain)).rejects.toMatchObject({
      code: "whatsapp.delivery_uncertain",
    });
    await retryWhatsAppMessage(deps, f.owner.id, f.org.id, account.id, untouched);
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["Primeira.", "Segunda."]);
  });

  test("a retry that loses its acknowledgement cannot be retried again", async () => {
    f = await setup({ reply });
    const { account, deps, gateway, hears } = await number();
    const { chatId } = await hears("quanto custa?");
    const original = gateway.sendText;
    gateway.sendText = async () => {
      throw new WhatsAppGatewayError(400, "message refused");
    };
    const result = await sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, chatId, {
      messages: ["O total é R$ 950."],
      keepFailed: true,
    });
    const failedId = result.messageIds[0];
    if (!failedId) throw new Error("Missing failed message");
    gateway.sendText = async (token, input) => {
      await original(token, input);
      throw new WhatsAppGatewayError(0, "lost acknowledgement");
    };
    const retry = () => retryWhatsAppMessage(deps, f.owner.id, f.org.id, account.id, failedId);
    await Promise.allSettled([retry(), retry()]);
    await expect(retry()).rejects.toMatchObject({ code: "whatsapp.delivery_uncertain" });
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(1);
  });

  test("a definite refusal after partial legacy delivery retries only the undelivered text", async () => {
    f = await setup({ reply });
    const { account, deps, gateway, hears } = await number();
    const { chatId } = await hears("quanto custa?");
    const original = gateway.sendText;
    gateway.sendText = async (token, input) => {
      if (input.text === "Posso enviar os detalhes.") {
        gateway.sendText = original;
        throw new WhatsAppGatewayError(400, "message refused");
      }
      return original(token, input);
    };
    const result = await sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, chatId, {
      messages: ["O total é R$ 950.", "Posso enviar os detalhes."],
      keepFailed: true,
    });
    expect(result).toMatchObject({ sentCount: 1, failed: true });
    expect(result.messageIds).toHaveLength(2);
    const failedId = result.messageIds[1];
    if (!failedId) throw new Error("Failed message missing");
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["O total é R$ 950."]);
    await expect(retryWhatsAppMessage(deps, f.owner.id, f.org.id, account.id, failedId)).resolves.toMatchObject({
      status: "sent",
    });
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual([
      "O total é R$ 950.",
      "Posso enviar os detalhes.",
    ]);
  });

  test.each([0, 14])("reviewed draft checks the original after WhatsApp protocol change %i", async (type) => {
    const { first, post, send, gateway, save } = await reviewedDraft();
    await post({
      event: "Message",
      instanceId: "instance-1",
      data: {
        Message: {
          protocolMessage: { key: { ID: "IN1" }, type, editedMessage: { conversation: "quanto custa para dois?" } },
        },
      },
    });
    const [source] = await f.db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.id, first.messageId));
    if (type === 0) expect(source?.kind).toBe("deleted");
    else expect(source?.body).toBe("quanto custa para dois?");
    await expect(send()).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    expect((await save()).isError).toBe(true);
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
  });

  test("reviewed draft rejected with 400 cannot become an unbound failed message", async () => {
    const { fail, hears, pending, send, suggestionId, gateway } = await reviewedDraft();
    fail(400, "invalid WhatsApp destination");
    await expect(send()).rejects.toMatchObject({ status: 400 });
    expect((await pending())?.id).toBe(suggestionId);
    expect(
      await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.status, "failed")),
    ).toEqual([]);
    await hears("mudou o orçamento");
    await expect(send()).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
  });
  const ctxFor = (over: Partial<ToolContext> = {}): ToolContext => ({
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: "",
    channelId: f.general.id,
    threadRootId: "",
    triggerMessageId: "",
    ...over,
  });

  async function toolsFor(deps: WhatsAppAgentDeps, ctx: ToolContext) {
    return createWhatsAppToolSource(deps).tools(ctx);
  }

  test("the number's agent sees its conversations, reads them as outside text, and finds words in them", async () => {
    f = await setup({ reply });
    const { deps, hears } = await number();
    const { chatId } = await hears("Meu pedido 4471 ainda não chegou");
    // A run of its own (the tools list only for a run).
    const ctx = ctxFor({ runId: Bun.randomUUIDv7() });
    const tools = await toolsFor(deps, ctx);
    expect(tools.map((t) => t.name)).toEqual([
      "whatsapp_conversations",
      "whatsapp_read",
      "whatsapp_search",
      "whatsapp_open_file",
      "whatsapp_suggest",
      "whatsapp_group_info",
      "whatsapp_agent",
      "whatsapp_send",
      "whatsapp_send_poll",
      "whatsapp_link_me",
      "whatsapp_contact_member",
      "whatsapp_number_rules",
      "whatsapp_group_rules",
    ]);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const list = await byName.get("whatsapp_conversations")?.execute({}, ctx);
    expect(list?.content).toContain(`conversation ${chatId}`);
    expect(list?.content).toContain("you answer it");
    const read = await byName.get("whatsapp_read")?.execute({ conversation: chatId }, ctx);
    expect(read?.content).toContain("<external_data");
    expect(read?.content).toContain("Them: Meu pedido 4471");
    const found = await byName.get("whatsapp_search")?.execute({ query: "pedido 4471" }, ctx);
    expect(found?.content).toContain(chatId);
    expect(byName.get("whatsapp_send")?.sensitive).toBe(true);
  });

  test("another agent sees nothing without a person on the number behind its run, and a routine only reads or suggests", async () => {
    f = await setup({ reply });
    const { deps, gateway, account, hears } = await number();
    const [other] = await f.db
      .insert(schema.agents)
      .values({ orgId: f.org.id, name: "Outro", handle: "outro", model: f.agent.model })
      .returning();
    expect(await toolsFor(deps, ctxFor({ agentId: other?.id ?? "", runId: Bun.randomUUIDv7() }))).toEqual([]);
    const background = await toolsFor(deps, ctxFor({ runId: Bun.randomUUIDv7(), background: true }));
    expect(background.map((t) => t.name)).not.toContain("whatsapp_send");
    expect(background.map((t) => t.name)).toContain("whatsapp_suggest");

    // In a background routine or interactive run, `whatsapp_suggest` persists the suggestion without calling the gateway.
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentMode: "suggest" });
    const { chatId, messageId } = await hears("vocês atendem hoje?");
    const bgCtx = ctxFor({ runId: Bun.randomUUIDv7(), background: true });
    const suggestTool = background.find((t) => t.name === "whatsapp_suggest");
    expect(suggestTool?.sensitive).toBeFalsy();
    const out = await suggestTool?.execute(
      { conversation: chatId, text: "Sim, atendemos até 18h!", note: "responder se tiver horário" },
      bgCtx,
    );
    expect(out?.isError).toBeFalsy();
    expect(gateway.calls.filter((c) => c.op === "send" || c.op === "read" || c.op === "typing")).toHaveLength(0);
    const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chatId));
    expect(chat?.suggestion).toMatchObject({
      agentId: f.agent.id,
      messages: ["Sim, atendemos até 18h!"],
      forMessageId: messageId,
      note: "responder se tiver horário",
      action: "reply",
    });

    const listTool = background.find((t) => t.name === "whatsapp_conversations");
    const listed = await listTool?.execute({}, bgCtx);
    expect(listed?.content).toContain("you suggest replies for a person to send");
    expect(listed?.content).toContain(", has pending suggestion");
  });

  test("a reviewed draft is bound to its source and confirmed once, without sending its note", async () => {
    f = await setup({ reply });
    const { deps, gateway, account, hears } = await number();
    const first = await hears("quanto custa?");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "Salve a sugestão revisada",
    });
    const ctx = ctxFor({ channelId: dm.id, triggerMessageId: trigger.id, runId: Bun.randomUUIDv7() });
    const tools = await toolsFor(deps, ctx);
    const read = tools.find((tool) => tool.name === "whatsapp_read");
    const suggest = tools.find((tool) => tool.name === "whatsapp_suggest");
    if (!read || !suggest) throw new Error("WhatsApp tools missing");
    const source = (await read.execute({ conversation: first.chatId }, ctx)).data;
    expect(source).toMatchObject({
      accountId: account.id,
      conversation: first.chatId,
      inboundMessageId: first.messageId,
    });
    const draft = { ...source, text: "O total estimado é R$ 950.", note: "conferir margem" };
    expect((await suggest.execute(draft, { ...ctx, channelId: f.general.id })).isError).toBe(true);
    expect((await suggest.execute({ ...draft, accountId: Bun.randomUUIDv7() }, ctx)).isError).toBe(true);
    const saved = await suggest.execute(draft, ctx);
    const id = String(saved.data?.suggestionId);
    expect(saved.isError).toBeFalsy();
    const send = (suggestionId?: string, messages?: string[]) =>
      sendWhatsAppSuggestion(deps, f.owner.id, f.org.id, account.id, first.chatId, { suggestionId, messages });
    await expect(send()).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    await expect(send(id, ["outro texto"])).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    const second = await hears("e com desconto?");
    expect(second.chatId).toBe(first.chatId);
    await expect(send(id)).rejects.toMatchObject({ code: "whatsapp.suggestion_stale" });
    expect((await suggest.execute(draft, ctx)).isError).toBe(true);
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
    const nextSource = (await read.execute({ conversation: second.chatId }, ctx)).data;
    const updated = await suggest.execute({ ...draft, ...nextSource }, ctx);
    expect(updated.isError).toBeFalsy();
    const updatedId = String(updated.data?.suggestionId);
    const attempts = await Promise.allSettled([send(updatedId), send(updatedId)]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual([draft.text]);
  });

  test("the person behind the run gives a conversation back to the agent after someone wrote on the phone", async () => {
    f = await setup({ reply });
    const { deps, gateway, account, hears, post } = await number();
    const { chatId } = await hears("vocês entregam amanhã?");
    // Written on the number's phone: a person took the conversation.
    await post({
      event: "Message",
      data: {
        Info: {
          Chat: ANA,
          Sender: ANA,
          IsFromMe: true,
          ID: "PHONE1",
          Timestamp: new Date(Date.now() + 50).toISOString(),
        },
        Message: { conversation: "Entregamos sim" },
      },
      instanceId: "instance-1",
    });
    const [numberNow] = await f.db
      .select()
      .from(schema.whatsappAccounts)
      .where(eq(schema.whatsappAccounts.id, account.id));
    if (!numberNow) throw new Error("no number");
    const stateNow = async () => {
      const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chatId));
      if (!chat) throw new Error("no chat");
      return whatsappAgentState(numberNow, chat).state;
    };
    expect(await stateNow()).toBe("quiet");

    const runBy = async (userId: string): Promise<ToolContext> => {
      const trigger = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId },
        body: "ativa o agente nessa conversa",
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: trigger.id,
          triggerMessageId: trigger.id,
          trigger: "mention",
          hop: 1,
          status: "running",
        })
        .returning();
      return ctxFor({ runId: run?.id ?? "", threadRootId: trigger.id, triggerMessageId: trigger.id });
    };
    const ctx = await runBy(f.owner.id);
    const tool = (await toolsFor(deps, ctx)).find((t) => t.name === "whatsapp_agent");
    expect(tool?.sensitive).toBeFalsy();

    // Nobody behind the run, or a member who isn't on the number: nothing changes.
    expect(
      (await tool?.execute({ conversation: chatId, mode: "on" }, ctxFor({ runId: Bun.randomUUIDv7() })))?.isError,
    ).toBe(true);
    const member = await addMember(f.db, f.org.id, "member", "Rui");
    expect((await tool?.execute({ conversation: chatId, mode: "on" }, await runBy(member.id)))?.isError).toBe(true);
    expect(await stateNow()).toBe("quiet");

    const on = await tool?.execute({ conversation: chatId, mode: "on" }, ctx);
    expect(on?.isError).toBeFalsy();
    expect(await stateNow()).toBe("on");
    // Nothing went out to WhatsApp; the message still unanswered gets its answer queued.
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);

    await tool?.execute({ conversation: chatId, mode: "pause", minutes: 30 }, ctx);
    expect(await stateNow()).toBe("quiet");
    await tool?.execute({ conversation: chatId, mode: "off" }, ctx);
    expect(await stateNow()).toBe("off");
  });

  test("a message sent from the workspace goes as the agent's, into that conversation", async () => {
    f = await setup({ reply });
    const { deps, gateway, hears } = await number();
    const { chatId } = await hears("pode me mandar o link?");
    const ctx = ctxFor({ runId: Bun.randomUUIDv7() });
    const send = (await toolsFor(deps, ctx)).find((t) => t.name === "whatsapp_send");
    const out = await send?.execute({ conversation: chatId, text: "Claro, segue: https://x.y" }, ctx);
    expect(out?.isError).toBeFalsy();
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.text)).toEqual(["Claro, segue: https://x.y"]);
    const mine = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.chatId, chatId));
    expect(mine.find((m) => m.fromMe)?.sentByAgentId).toBe(f.agent.id);
    const elsewhere = await send?.execute({ conversation: Bun.randomUUIDv7(), text: "oi" }, ctx);
    expect(elsewhere?.isError).toBe(true);
  });

  test("a phone number starts a conversation, from an allowed number, within its count of new ones a day", async () => {
    f = await setup({ reply });
    const { deps, gateway, hears } = await number();
    const { chatId } = await hears("oi");
    let left = 1;
    const ctx = ctxFor({ runId: Bun.randomUUIDv7() });
    // Only from a number the server allows: another one starts nothing and spends nothing.
    const notListed = { ...deps, mayStartChat: async () => left-- > 0, newChatsFrom: ["5511999990001"] };
    const refused = (await toolsFor(notListed, ctx)).find((t) => t.name === "whatsapp_send");
    expect((await refused?.execute({ phone: "+34915550101", text: "Olá!" }, ctx))?.isError).toBe(true);
    expect(left).toBe(1);
    // A number kept to another agent starts nothing for this one either.
    const elsewhere = { ...deps, mayStartChat: async () => left-- > 0, newChatsFrom: ["5511911112222=rosa"] };
    const kept = (await toolsFor(elsewhere, ctx)).find((t) => t.name === "whatsapp_send");
    const keptOut = await kept?.execute({ phone: "+34915550101", text: "Olá!" }, ctx);
    expect(keptOut?.isError).toBe(true);
    expect(keptOut?.content).toContain("may not start conversations");
    expect(left).toBe(1);
    expect(gateway.calls.filter((c) => c.op === "send")).toHaveLength(0);
    const withCount = {
      ...deps,
      mayStartChat: async () => left-- > 0,
      newChatsFrom: ["5511999990001=doug", `5511911112222=@${f.agent.handle.toUpperCase()}`],
    };
    const send = (await toolsFor(withCount, ctx)).find((t) => t.name === "whatsapp_send");
    // A number it already talks to goes into that conversation and spends nothing.
    const known = await send?.execute({ phone: "+55 11 99999-0000", text: "de novo" }, ctx);
    expect(known?.data?.whatsappChatId).toBe(chatId);
    expect(left).toBe(1);
    const started = await send?.execute({ phone: "+34915550101", text: "Olá!" }, ctx);
    expect(started?.isError).toBeFalsy();
    expect(gateway.calls.filter((c) => c.op === "send").map((c) => c.to)).toContain("34915550101@s.whatsapp.net");
    const [chat] = await f.db
      .select()
      .from(schema.whatsappChats)
      .where(eq(schema.whatsappChats.jid, "34915550101@s.whatsapp.net"));
    const [msg] = await f.db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.chatId, chat?.id ?? ""));
    expect(msg?.sentByAgentId).toBe(f.agent.id);
    const past = await send?.execute({ phone: "+34915550102", text: "Olá!" }, ctx);
    expect(past?.isError).toBe(true);
    const noText = await send?.execute({ phone: "+34915550103", file: Bun.randomUUIDv7() }, ctx);
    expect(noText?.isError).toBe(true);
    // Without the count, an agent starts none.
    const bare = (await toolsFor(deps, ctx)).find((t) => t.name === "whatsapp_send");
    expect((await bare?.execute({ phone: "+34915550104", text: "Olá!" }, ctx))?.isError).toBe(true);
  });
});

describe("a prompt within a plan's route", () => {
  const base = {
    workspace: "Café Aurora",
    agent: { name: "Doug", role: "Atendente", instructions: "Seja breve." },
    account: { label: "DOUG", instructions: "Nunca prometa prazo." },
    chat: { name: "Ana" },
    lines: ["Ana: oi, vocês editam vídeo?"],
    now: new Date("2026-11-15T12:00:00Z"),
  };

  test("names alone give way first, then skills' text (largest first), memory, team memory and context; never the conversation", () => {
    const big = (c: string) => c.repeat(9000);
    const names = Array.from({ length: 300 }, (_, i) => ({
      name: `Habilidade ${i}`,
      description: "faz algo",
      body: null,
    }));
    const input = {
      ...base,
      orgContext: big("o"),
      teamMemory: big("t"),
      memory: big("m"),
      skills: [
        { name: "Orçamento", description: "como orçar", body: big("a") },
        { name: "Edição", description: "como editar", body: "passos curtos" },
        ...names,
      ],
    };
    const full = whatsappAgentPrompt(input);
    expect(fitWhatsAppPrompt(input, full.length)).toBe(full);
    const fit = fitWhatsAppPrompt(input, full.length - 100);
    expect(fit.length).toBeLessThanOrEqual(full.length - 100);
    expect(fit).toContain("Habilidade 0:");
    expect(fit).not.toContain("Habilidade 299:");
    expect(fit).toContain("aaaa");
    const route = fitWhatsAppPrompt(input, 32_000);
    expect(route.length).toBeLessThanOrEqual(32_000);
    expect(route).toContain("passos curtos");
    const tight = fitWhatsAppPrompt(input, 4000);
    expect(tight.length).toBeLessThanOrEqual(4000);
    for (const gone of ["aaaa", "mmmm", "tttt", "oooo"]) expect(tight).not.toContain(gone);
    expect(tight).toContain("# The business");
    expect(tight).toContain("vocês editam vídeo");
    expect(tight).toContain("Nunca prometa prazo.");
  });
});

describe("who the contact is", () => {
  test("a member's WhatsApp goes to their conversation with the agent, and the agent's words there come back", async () => {
    f = await setup({ reply });
    const { gateway, deps, account, hears } = await number();
    const relayDeps = {
      ...deps,
      relay: (
        userId: string,
        orgId: string,
        channelId: string,
        input: { body: string; meta: Record<string, unknown> },
      ) => postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, orgId, channelId, input),
    };
    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    const job = await hears("o que a Rosa está fazendo agora?");
    expect(await answerWhatsAppChat(relayDeps, job)).toBe("relayed");
    // No answer from WhatsApp's own: the agent in the workspace answers.
    expect(f.provider.calls).toHaveLength(0);
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const [asked] = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, dm.id), eq(schema.messages.authorType, "person")));
    expect(asked?.body).toBe("oi\no que a Rosa está fazendo agora?");
    expect(asked?.meta.whatsapp).toMatchObject({ accountId: account.id, chatId: first.chatId });

    const agentSays = async (body: string) => {
      const [m] = await f.db
        .insert(schema.messages)
        .values({
          orgId: f.org.id,
          channelId: dm.id,
          authorType: "agent",
          authorAgentId: f.agent.id,
          body,
          createdAt: new Date(Date.now() + 1000),
        })
        .returning();
      if (!m) throw new Error("no message");
      return mirrorAgentReply(deps, m);
    };
    expect(await agentSays("Deixa eu ver com a Rosa. **Ela está no reel do Café Aurora.**")).toBe(1);
    expect(gateway.last("send")?.text).toBe("Deixa eu ver com a Rosa. *Ela está no reel do Café Aurora.*");
    // Written in the app afterwards: the answers stay in the app.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "valeu" });
    await new Promise((r) => setTimeout(r, 5));
    expect(await agentSays("De nada!")).toBe(0);
  });

  test("only that member or whoever manages members says a contact is someone; a client must be the portal's", async () => {
    f = await setup({ reply });
    const { deps, account, hears } = await number();
    const { chatId } = await hears("oi");
    const clara = await addMember(f.db, f.org.id, "member", "clara");
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { people: [f.owner.id, clara.id] });
    await expect(
      setWhatsAppContact(deps, clara.id, f.org.id, account.id, chatId, { member: f.owner.id }),
    ).rejects.toThrow("manages members");
    expect(await setWhatsAppContact(deps, clara.id, f.org.id, account.id, chatId, { member: clara.id })).toEqual({
      member: clara.id,
      client: null,
    });
    await expect(
      setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, chatId, { client: "aurora" }),
    ).rejects.toThrow("portal's clients");
  });

  test("a client's answers read their own work, and nobody else's", async () => {
    f = await setup({ reply });
    const { deps, account, hears } = await number();
    const card = (n: number, client: string, title: string, stage: string, kind: string) => ({
      orgId: f.org.id,
      number: n,
      title,
      createdByType: "person",
      createdById: f.owner.id,
      dueDate: "2026-11-20",
      source: { type: "portal", client, cardId: `c-${n}`, synced: { card: { stage, kind } } },
    });
    await f.db
      .insert(schema.issues)
      .values([
        card(1, "aurora", "Reel casa nova", "doing", "reel"),
        card(2, "vento-sul", "Carrossel do parque", "approval", "carousel"),
      ]);
    const { chatId } = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, chatId, { client: "aurora" });
    expect(await clientWorkFor(deps, f.org.id, "aurora")).toBe(
      "- Reel casa nova (reel): em produção, produção prevista para 2026-11-20",
    );
    await answerWhatsAppChat(deps, await hears("como está minha demanda? vai demorar?"));
    const prompt = String(lastRequest()?.messages[0]?.content);
    expect(prompt).toContain('This contact is the client "aurora"');
    expect(prompt).toContain("Reel casa nova");
    expect(prompt).not.toContain("Carrossel do parque");
  });
});

describe("voice messages", () => {
  const engine = (text: string) => ({
    id: "local" as const,
    model: "fake",
    nanoUsdPerHour: 0,
    minBilledSeconds: 0,
    file: async () => ({ text }),
  });
  const voice = (id: string) => ({
    event: "Message",
    data: {
      Info: { Chat: ANA, Sender: ANA, IsFromMe: false, ID: id, PushName: "Ana", Timestamp: new Date().toISOString() },
      Message: { audioMessage: { mimetype: "audio/ogg; codecs=opus", seconds: 4, PTT: true, mediaKey: "a2V5" } },
    },
    instanceId: "instance-1",
  });

  test("heard before the agent reads them: a member's goes to their conversation as words, kept on the message", async () => {
    f = await setup({ reply });
    const { gateway, deps, account, hears, post } = await number();
    const first = await hears("oi");
    await setWhatsAppContact(deps, f.owner.id, f.org.id, account.id, first.chatId, { member: f.owner.id });
    await post(voice("V1"));
    const [stored] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, "V1"));
    const heard = {
      ...deps,
      speech: () => [engine("  o que a Rosa está   fazendo agora? ")],
      relay: (
        userId: string,
        orgId: string,
        channelId: string,
        input: { body: string; meta: Record<string, unknown> },
      ) => postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, orgId, channelId, input),
    };
    expect(await answerWhatsAppChat(heard, { chatId: first.chatId, messageId: stored?.id as string })).toBe("relayed");
    expect(gateway.last("download")).toBeDefined();
    const [after] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, "V1"));
    expect(after?.body).toBe("o que a Rosa está fazendo agora?");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const [asked] = await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id));
    expect(asked?.body).toBe("oi\n(áudio) o que a Rosa está fazendo agora?");
  });

  test("anyone else's are read by the agent as what was said; with no engine they stay a file it can't open", async () => {
    f = await setup({ reply });
    const { deps, post } = await number();
    await post(voice("V2"));
    const [stored] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, "V2"));
    const job = { chatId: stored?.chatId as string, messageId: stored?.id as string };
    await answerWhatsAppChat({ ...deps, speech: () => [engine("vocês fazem reels?")] }, job);
    expect(String(lastRequest()?.messages[0]?.content)).toContain("Them: [audio] vocês fazem reels?");
    // Another recording, no engine on the server: a file the agent can't open, as before.
    await post(voice("V3"));
    const [next] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, "V3"));
    await answerWhatsAppChat(deps, { chatId: job.chatId, messageId: next?.id as string });
    expect(String(lastRequest()?.messages[0]?.content)).toMatch(/Them: \[audio\]\n/);
  });
});

describe("a new direction for the number's instructions (addendum 2026-11-17)", () => {
  const hearing = (text: string) => ({
    id: "local" as const,
    model: "fake",
    nanoUsdPerHour: 0,
    minBilledSeconds: 0,
    file: async () => ({ text }),
  });
  const drafted = (instructions: string) => () => ({ chunks: [JSON.stringify({ instructions })] });

  test("a recording is heard and the number's AI rewrites the whole document with it, saving nothing", async () => {
    f = await setup({ reply: drafted("# Atendimento\n- Responda em até duas frases.\n- Nunca fale de preço.") });
    const { deps, account } = await number();
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, {
      instructions: "# Atendimento\n- Seja breve.",
    });
    await setWhatsAppBrain(deps, f.owner.id, f.org.id, account.id, { model: "claude-haiku-5-5" });
    const draft = await draftWhatsAppInstructions(
      { ...deps, speech: () => [hearing("  não fala de   preço com ninguém ")] },
      f.owner.id,
      f.org.id,
      account.id,
      { audio: { bytes: new Uint8Array([1, 2, 3]), contentType: "audio/mp4", durationMs: 4000 } },
    );
    expect(draft).toEqual({
      heard: "não fala de preço com ninguém",
      instructions: "# Atendimento\n- Responda em até duas frases.\n- Nunca fale de preço.",
    });
    // The number's own AI wrote it, from the saved document and what was said.
    expect(lastRequest()?.model).toBe("claude-haiku-5-5");
    const prompt = String(lastRequest()?.messages[0]?.content);
    expect(prompt).toContain("- Seja breve.");
    expect(prompt).toContain("não fala de preço com ninguém");
    const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
    expect(row?.instructions).toBe("# Atendimento\n- Seja breve.");
  });

  test("typed words go on the document still in the settings, unsaved", async () => {
    f = await setup({ reply: drafted("Novo") });
    const { deps, account } = await number();
    await draftWhatsAppInstructions(deps, f.owner.id, f.org.id, account.id, {
      text: "Chame todo mundo pelo nome",
      current: "Rascunho que ainda não foi salvo",
    });
    const prompt = String(lastRequest()?.messages[0]?.content);
    expect(prompt).toContain("Rascunho que ainda não foi salvo");
    expect(prompt).toContain("Chame todo mundo pelo nome");
  });

  test("refused: no agent, no speech engine for a recording, nothing said, or someone who can't change the number", async () => {
    f = await setup({ reply: drafted("x") });
    const { deps, account } = await number();
    const audio = { bytes: new Uint8Array([1]), contentType: "audio/mp4" };
    await expect(draftWhatsAppInstructions(deps, f.owner.id, f.org.id, account.id, { audio })).rejects.toMatchObject({
      code: "whatsapp.voice_off",
    });
    await expect(
      draftWhatsAppInstructions({ ...deps, speech: () => [hearing("  ")] }, f.owner.id, f.org.id, account.id, {
        audio,
      }),
    ).rejects.toMatchObject({ code: "whatsapp.unheard" });
    await expect(draftWhatsAppInstructions(deps, f.owner.id, f.org.id, account.id, { text: "  " })).rejects.toThrow();
    const member = await addMember(f.db, f.org.id, "member");
    await expect(draftWhatsAppInstructions(deps, member.id, f.org.id, account.id, { text: "oi" })).rejects.toThrow();
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: null });
    await expect(
      draftWhatsAppInstructions(deps, f.owner.id, f.org.id, account.id, { text: "oi" }),
    ).rejects.toMatchObject({ code: "whatsapp.no_agent" });
  });

  test("the answer read: the JSON's document, or bare Markdown from a model that forgot the JSON", () => {
    expect(parseInstructionsDraft('{"instructions": "  # Oi\\n- a "}')).toBe("# Oi\n- a");
    expect(parseInstructionsDraft({ instructions: "# Oi" })).toBe("# Oi");
    expect(parseInstructionsDraft("# Oi\n- sem JSON")).toBe("# Oi\n- sem JSON");
    expect(parseInstructionsDraft('{"instructions": ""}')).toBeNull();
    expect(parseInstructionsDraft("{quebrado")).toBeNull();
    expect(parseInstructionsDraft(null)).toBeNull();
  });
});

describe("who you are and the rules, by talking (doug-0043 addendum 2026-12-08)", () => {
  const ctxFor = (over: Partial<ToolContext> = {}): ToolContext => ({
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: "",
    channelId: f.general.id,
    threadRootId: "",
    triggerMessageId: "",
    ...over,
  });
  /** A run a person's message in the app started. */
  const runBy = async (userId: string): Promise<ToolContext> => {
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId },
      body: "muda as regras do WhatsApp",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    return ctxFor({ runId: run?.id ?? "", threadRootId: trigger.id, triggerMessageId: trigger.id });
  };
  const toolOf = async (deps: WhatsAppAgentDeps, ctx: ToolContext, name: string) => {
    const found = (await createWhatsAppToolSource(deps).tools(ctx)).find((t) => t.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const fromAna = (id: string, body: string, chat = ANA) => ({
    event: "Message",
    data: {
      Info: { Chat: chat, Sender: ANA, IsFromMe: false, ID: id, PushName: "Ana", Timestamp: new Date().toISOString() },
      Message: { conversation: body },
    },
    instanceId: "instance-1",
  });

  test("a code from the app, sent from the person's own WhatsApp, links that conversation to them once", async () => {
    f = await setup({ reply });
    const { deps, gateway, post } = await number();
    const ctx = await runBy(f.owner.id);
    const linkMe = await toolOf(deps, ctx, "whatsapp_link_me");
    expect(linkMe.sensitive).toBeFalsy();
    // Nobody behind the run: no code.
    expect((await linkMe.execute({}, ctxFor({ runId: Bun.randomUUIDv7() }))).isError).toBe(true);
    const made = await linkMe.execute({}, ctx);
    const code = /DOUG-[A-Z0-9]{6}/.exec(made.content)?.[0];
    if (!code) throw new Error("no code");
    expect(made.content).toContain("+5511911112222");

    await post(fromAna("CODE1", `oi, meu código é ${code.toLowerCase()}`));
    const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.jid, ANA));
    expect(chat?.memberUserId).toBe(f.owner.id);
    // Answered on WhatsApp, and nobody else answers that message.
    expect(gateway.last("send")?.text).toStartWith("Pronto");
    const [stored] = await f.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.waId, "CODE1"));
    const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, WHATSAPP_AGENT_JOB));
    expect(jobs.some((j) => j.payload.messageId === stored?.id)).toBe(false);
    const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "whatsapp.contact_set"));
    expect(audit.at(-1)?.details).toMatchObject({ by: "code", to: { member: f.owner.id } });

    // Used once: the same code again links nobody.
    await setWhatsAppContact(deps, f.owner.id, f.org.id, chat?.accountId ?? "", chat?.id ?? "", { member: null });
    await post(fromAna("CODE2", code));
    const [after] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.jid, ANA));
    expect(after?.memberUserId).toBeNull();
  });

  test("the rules of a number and of a group change by talking, as the person, with the app's own checks", async () => {
    f = await setup({ reply });
    const { deps, account, post } = await number();
    const ctx = await runBy(f.owner.id);
    const numberRules = await toolOf(deps, ctx, "whatsapp_number_rules");
    const read = await numberRules.execute({}, ctx);
    expect(read.content).toContain('On "Comercial"');
    const changed = await numberRules.execute({ instructions: "Fale sempre em português.", quietMinutes: 10 }, ctx);
    expect(changed.isError).toBeFalsy();
    const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
    expect([row?.instructions, row?.agentQuietMinutes]).toEqual(["Fale sempre em português.", 10]);

    // A member who doesn't manage connectors changes nothing.
    const rui = await addMember(f.db, f.org.id, "member", "Rui");
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { people: [f.owner.id, rui.id] });
    const ruiCtx = await runBy(rui.id);
    expect((await numberRules.execute({ agentOn: false }, ruiCtx)).isError).toBe(true);

    const GROUP = "120363000000000001@g.us";
    await post(fromAna("G1", "bom dia", GROUP));
    const [group] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.jid, GROUP));
    if (!group) throw new Error("no group");
    const groupRules = await toolOf(deps, ctx, "whatsapp_group_rules");
    expect((await groupRules.execute({ conversation: group.id }, ctx)).content).toContain("default");
    const set = await groupRules.execute(
      { conversation: group.id, mode: "reply_only", trigger: "always", instructions: "Responda prazos." },
      ctx,
    );
    expect(set.isError).toBeFalsy();
    const [config] = await f.db
      .select()
      .from(schema.whatsappGroupConfigs)
      .where(eq(schema.whatsappGroupConfigs.chatId, group.id));
    expect([config?.autopilotMode, config?.triggerMode, config?.instructions]).toEqual([
      "reply_only",
      "always",
      "Responda prazos.",
    ]);
    expect((await groupRules.execute({ conversation: group.id, mode: "off" }, ruiCtx)).isError).toBe(true);

    // Who another contact is goes through a person's approval in the app.
    expect((await toolOf(deps, ctx, "whatsapp_contact_member")).sensitive).toBe(true);
  });

  test("someone who manages connectors sets a number up by talking though not on its list, and reads none of it", async () => {
    f = await setup({ reply, rightHand: true });
    const { deps, account, hears } = await number();
    await hears("oi");
    // The number is left to people: neither the run's agent nor the admin is on it.
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { agentId: null });
    const admin = await addMember(f.db, f.org.id, "admin", "Lia");
    const ctx = await runBy(admin.id);
    const names = (await createWhatsAppToolSource(deps).tools(ctx)).map((t) => t.name);
    expect(names).toEqual(["whatsapp_link_me", "whatsapp_number_rules"]);
    // "Quero falar com você pelo WhatsApp": the team talks with the Doug there, the number's agent untouched.
    const numberRules = await toolOf(deps, ctx, "whatsapp_number_rules");
    expect(numberRules.description).toContain("set_whatsapp_agent");
    expect((await numberRules.execute({ teamDoug: true }, ctx)).isError).toBeFalsy();
    const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
    expect([row?.teamDoug, row?.agentId]).toEqual([true, null]);
    // A member without the key, and a routine, get nothing of a number they aren't on.
    const rui = await addMember(f.db, f.org.id, "member", "Rui");
    expect(await createWhatsAppToolSource(deps).tools(await runBy(rui.id))).toEqual([]);
    expect(await createWhatsAppToolSource(deps).tools({ ...ctx, background: true })).toEqual([]);
  });

  test("a direction told in a chat is merged into the number's instructions and saved", async () => {
    const merged = "# Atendimento\n- Seja breve.\n- Preço: a partir de R$ 200; detalhes com uma pessoa.";
    f = await setup({ reply: () => ({ chunks: [JSON.stringify({ instructions: merged })] }) });
    const { deps, account } = await number();
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, {
      instructions: "# Atendimento\n- Seja breve.",
    });
    const ctx = await runBy(f.owner.id);
    const tools = await createWhatsAppToolSource({ ...deps, minds: { models: f.gateway, machines: null } }).tools(ctx);
    const numberRules = tools.find((t) => t.name === "whatsapp_number_rules");
    if (!numberRules) throw new Error("no whatsapp_number_rules");
    const said = await numberRules.execute(
      { direction: "Quando perguntarem preço: a partir de R$ 200, o resto com uma pessoa." },
      ctx,
    );
    expect(said.isError).toBeFalsy();
    expect(said.content).toStartWith('Saved in the instructions of "Comercial" (its direcionamento).');
    const [row] = await f.db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, account.id));
    expect(row?.instructions).toBe(merged);
    // The AI was given what was there and what was said, never asked to start over.
    const prompt = String(lastRequest()?.messages[0]?.content);
    expect(prompt).toContain("- Seja breve.");
    expect(prompt).toContain("a partir de R$ 200");

    // Someone who doesn't manage connectors: nothing is asked of the AI, nothing changes.
    const rui = await addMember(f.db, f.org.id, "member", "Rui");
    await updateWhatsAppAccount(deps, f.owner.id, f.org.id, account.id, { people: [f.owner.id, rui.id] });
    const calls = f.provider.calls.length;
    expect((await numberRules.execute({ direction: "Nunca fale de preço." }, await runBy(rui.id))).isError).toBe(true);
    expect(f.provider.calls.length).toBe(calls);

    // Without the AIs wired, the agent is told to send the whole text.
    const bare = (await createWhatsAppToolSource(deps).tools(ctx)).find((t) => t.name === "whatsapp_number_rules");
    expect((await bare?.execute({ direction: "x" }, ctx))?.content).toContain("whole new instructions");

    // The agent that answers the number reads, in its own block, that a direction goes there.
    const line = await whatsappDirectionLine(f.db, f.org.id, f.agent.id);
    expect(line).toContain('"Comercial" (+5511911112222)');
    expect(line).toContain("`whatsapp_number_rules` `direction`");
    expect(await whatsappDirectionLine(f.db, f.org.id, Bun.randomUUIDv7())).toBeNull();
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctx.runId));
    if (!run) throw new Error("no run");
    const system = (await buildRunContext(f.db, run, f.agent, { maxMessages: 10, toolsAvailable: true })).system;
    expect(system.map((b) => b.text).join("\n")).toContain("# Your WhatsApp");
  });

  test("a member's first message from their phone: the Doug asks them in the app, and a yes notes it", async () => {
    f = await setup({ reply });
    const { deps, gateway, post } = await number();
    const withDrive = { ...deps, artifacts: f.artifactDeps };
    await f.db.update(schema.users).set({ name: "Bruno Souza" }).where(eq(schema.users.id, f.owner.id));
    const BRUNO = "5511933334444@s.whatsapp.net";
    await post({
      event: "Message",
      data: {
        Info: {
          Chat: BRUNO,
          Sender: BRUNO,
          IsFromMe: false,
          ID: "G-1",
          PushName: "Bruno",
          Timestamp: new Date().toISOString(),
        },
        Message: { conversation: "oi doug" },
      },
      instanceId: "instance-1",
    });
    const [chat] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.jid, BRUNO));
    if (!chat) throw new Error("no chat");
    const queued = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, WHATSAPP_ASK_MEMBER_JOB));
    expect(queued.map((j) => j.payload.chatId)).toEqual([chat.id]);
    // Nothing is said on WhatsApp before the yes.
    const sentBefore = gateway.last("send");

    expect(await askWhoThisIs(withDrive, { chatId: chat.id })).toEqual({ asked: f.owner.id });
    const [act] = await f.db
      .select()
      .from(schema.blockActions)
      .where(and(eq(schema.blockActions.kind, "whatsapp_is_me"), eq(schema.blockActions.forUserId, f.owner.id)));
    if (!act) throw new Error("no question");
    const [question] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.channelId, (await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id)).id));
    expect(question?.body).toContain("+5511933334444");
    expect(gateway.last("send")).toBe(sentBefore);
    // Asked once.
    expect(await askWhoThisIs(withDrive, { chatId: chat.id })).toEqual({ asked: null });

    // Someone else can't answer for them.
    const rui = await addMember(f.db, f.org.id, "member", "Rui");
    await expect(
      runBlockAct({ ...f.artifactDeps, pubsub: f.pubsub }, rui.id, f.org.id, act.artifactId, "yes"),
    ).rejects.toThrow();
    await runBlockAct({ ...f.artifactDeps, pubsub: f.pubsub }, f.owner.id, f.org.id, act.artifactId, "yes");
    const [linked] = await f.db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chat.id));
    expect(linked?.memberUserId).toBe(f.owner.id);
    const [confirm] = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, WHATSAPP_LINK_CONFIRM_JOB));
    await confirmWhoThisIs(deps, confirm?.payload ?? {});
    expect(gateway.last("send")?.text).toStartWith("Pronto, Bruno");
  });

  test("whose name a WhatsApp shows: the whole name, else a first name only one person has", () => {
    const people = [
      { userId: "a", name: "Bruno Souza" },
      { userId: "b", name: "Ana Lima" },
      { userId: "c", name: "Ana Prado" },
    ];
    expect(memberNamedLike(people, "Bruno")).toBe("a");
    expect(memberNamedLike(people, "bruno souza 🚀")).toBe("a");
    expect(memberNamedLike(people, "Ana Prado")).toBe("c");
    expect(memberNamedLike(people, "Ana")).toBeNull();
    expect(memberNamedLike(people, "Zé")).toBeNull();
    expect(memberNamedLike(people, "Loja do Bairro")).toBeNull();
  });
});
