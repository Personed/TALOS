import { afterEach, describe, expect, test } from "bun:test";
import { parseFileLink } from "@talos/tokens/message-links";
import {
  createArtifact,
  createArtifactToolSource,
  deleteArtifact,
  drainOutbox,
  fileLink,
  getArtifact,
  insertMessage,
  NotFoundError,
  openDm,
  runRoutineNow,
  setMessageLinkBase,
  type ToolContext,
  withOwnFileLinks,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { channelRoutine, messagesIn, routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  setMessageLinkBase("http://localhost:3000");
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const file = (title = "Post") =>
  createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title,
    channelId: f.general.id,
    content: { kind: "document", markdown: "# Post" },
  });

describe("a file's link is this server's own (ADR 0157, addendum 2026-12-24)", () => {
  test("a Google address built on a file's id here becomes the file's link, at the server's own address", async () => {
    f = await setup();
    setMessageLinkBase("https://chat.acme.dev/");
    const a = await file();
    const b = await file("Capa");
    const link = (id: string) => `https://chat.acme.dev/org/${f.org.id}/drive?artifact=${id}`;
    expect(fileLink(f.org.id, a.id)).toBe(link(a.id));
    const said = await withOwnFileLinks(
      f.db,
      f.org.id,
      `[Post](https://drive.google.com/open?id=${a.id}), https://drive.google.com/file/d/${b.id.toUpperCase()}/view?usp=sharing. **https://docs.google.com/document/d/${a.id}/edit**`,
    );
    expect(said).toBe(`[Post](${link(a.id)}), ${link(b.id)}. **${link(a.id)}**`);
    expect(await withOwnFileLinks(f.db, f.org.id, said)).toBe(said);
  });

  test("a real Google link, an id that is no file here and other sites stay as written", async () => {
    f = await setup();
    const a = await file();
    const words = [
      "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view",
      `https://drive.google.com/open?id=${crypto.randomUUID()}`,
      `https://drive.google.com/file/d/aGoogleId/view?resourcekey=${a.id}`,
      `https://docs.google.com/document/d/prefix${a.id}/edit`,
      `https://docs.google.com/spreadsheets/d/${a.id}extra/edit`,
      `https://drive.google.com/drive/folders/${a.id}`,
      `https://drive.google.com/open?id=real&id=${a.id}`,
      `https://drive.google.com/open?other=${a.id}`,
      `https://drive.google.com/open?id=real#${a.id}`,
      `https://example.com/?next=https://drive.google.com/open?id=${a.id}`,
      `https://example.com/${a.id}`,
      `https://drive.google.com.example.com/open?id=${a.id}`,
      a.id,
    ].join(" ");
    expect(await withOwnFileLinks(f.db, f.org.id, words)).toBe(words);
    expect(await withOwnFileLinks(f.db, crypto.randomUUID(), `https://drive.google.com/open?id=${a.id}`)).toContain(
      "drive.google.com",
    );
  });

  test("a repaired link opens for a DM participant only and a trashed file is left alone", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "bia");
    const dm = await openDm(f.db, member.id, f.org.id, { agentId: f.agent.id });
    const person = { type: "person" as const, userId: member.id };
    const a = await createArtifact(f.artifactDeps, person, f.org.id, {
      title: "Private report",
      channelId: dm.id,
      content: { kind: "document", markdown: "Report" },
    });
    setMessageLinkBase("https://talos.example");
    const original = `https://docs.google.com/document/u/0/d/${a.id}/edit`;
    const link = await withOwnFileLinks(f.db, f.org.id, original);
    const parsed = parseFileLink(link, ["https://talos.example"]);
    expect(parsed).toEqual({ orgId: f.org.id, artifactId: a.id, version: null });
    if (!parsed) throw new Error("Expected a link the apps can open");
    const read = (userId: string) =>
      getArtifact(f.artifactDeps, { type: "person", userId }, parsed.orgId, parsed.artifactId);
    expect((await read(member.id)).id).toBe(a.id);
    await expect(read(f.owner.id)).rejects.toBeInstanceOf(NotFoundError);
    await deleteArtifact(f.artifactDeps, member.id, f.org.id, a.id);
    expect(await withOwnFileLinks(f.db, f.org.id, original)).toBe(original);
  });

  test("an agent's message is kept with the file's own link, a person's as typed", async () => {
    f = await setup();
    const a = await file();
    const body = `Pronto: https://drive.google.com/open?id=${a.id}`;
    const at = { orgId: f.org.id, channelId: f.general.id, body };
    const agent = await insertMessage(f.db, {
      ...at,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    });
    expect(agent.body).toBe(`Pronto: ${fileLink(f.org.id, a.id)}`);
    const person = await insertMessage(f.db, { ...at, author: { type: "person", userId: f.owner.id } });
    expect(person.body).toBe(body);
  });

  test("a routine's report card and its full message point to the same saved file", async () => {
    let invented = "";
    f = await setup({
      handOff: true,
      reply: (request) => {
        if (JSON.stringify(request.messages).includes("Posted.")) return { chunks: ["Entregue."] };
        const input = {
          message: `Confira ${invented}.`,
          report: { checked: [invented], next: ["Ler"], headline: invented },
        };
        return { chunks: [], toolUses: [{ name: "hand_off", input }] };
      },
    });
    const a = await file();
    invented = `https://drive.google.com/open?id=${a.id}`;
    const routine = await channelRoutine(f, {
      name: "Arquivos",
      prompt: "Compartilhe o relatório.",
      target: { type: "dm" },
      trigger: { type: "schedule", phrase: "0 9 * * *" },
    });
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const [posted] = await messagesIn(f, dm.id);
    const link = fileLink(f.org.id, a.id);
    expect(posted?.body).toBe(`Confira ${link}.`);
    expect(posted?.meta.routineReport).toEqual({ checked: [link], missing: [], next: ["Ler"], headline: link });
  });

  test("saving, listing and sharing a file tell the agent its link", async () => {
    f = await setup();
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: null,
      channelId: f.general.id,
      threadRootId: null,
      triggerMessageId: null,
    } as unknown as ToolContext;
    const tools = await createArtifactToolSource(f.artifactDeps).tools(ctx);
    const call = async (name: string, input: Record<string, unknown>) => {
      const out = await tools.find((t) => t.name === name)?.execute(input, ctx);
      expect(out?.isError).toBeFalsy();
      return out;
    };
    const saved = await call("create_artifact", { title: "Post", kind: "document", markdown: "# Post" });
    const id = (saved?.data as { artifact: { id: string } } | undefined)?.artifact.id ?? "";
    expect(saved?.content).toContain(fileLink(f.org.id, id));
    const listed = (await call("list_artifacts", {}))?.content ?? "";
    expect(listed).toContain(fileLink(f.org.id, id));
    const another = await file("Capa");
    const many = (await call("list_artifacts", {}))?.content ?? "";
    expect(many).toContain(fileLink(f.org.id, ""));
    expect(many).toContain(another.id);
    expect(many).toContain(id);
    expect((await call("share_artifact", { artifact_id: id }))?.content).toContain(fileLink(f.org.id, id));
  });
});
