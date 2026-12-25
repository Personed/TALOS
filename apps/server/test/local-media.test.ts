import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfig } from "@talos/config";
import { eq, schema } from "@talos/db";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
let dir: string;
afterEach(async () => {
  await t?.close();

  if (dir) rmSync(dir, { recursive: true, force: true });
  t = undefined;
});

test("production never registers at the retired relay, even with settings from a previous install", () => {
  for (const WALLET_RELAY_URL of [
    "",
    "https://talos.app/api/wallet-relay/v1/",
    "https://dougbot.app/api/wallet-relay/v1",
  ]) {
    expect(testConfig({ NODE_ENV: "production", WALLET_RELAY_URL }).WALLET_RELAY_URL).toBe("off");
  }
  expect(() => testConfig({ TALOS_MEDIA_DIR: "http://remote.example" })).toThrow();
  expect(() =>
    testConfig({
      TALOS_MEDIA_DIR: "/run/media",
      ZIM_MEDIA_URL: "https://wallet.example",
      ZIM_MEDIA_SECRET: "x".repeat(32),
    }),
  ).toThrow();
  expect(
    testConfig({ TALOS_MEDIA_DIR: "/run/media", WALLET_RELAY_URL: "https://relay.example" }).WALLET_RELAY_URL,
  ).toBe("off");
});

async function setup() {
  dir = mkdtempSync(join(tmpdir(), "talos-media-"));

  t = await createTestServer({ env: { ALLOW_SIGNUP: "true", TALOS_MEDIA_DIR: dir } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  return { server: t, owner, base, media: `${base}/media` };
}

const imageAsk = { model: "talos-sd", prompt: "A lighthouse", clientId: "click-0001" };
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
test("the private worker is optional, can recover, and saves originals to the workspace Drive once", async () => {
  const { server, owner, base, media } = await setup();
  expect(await (await owner("/api/app/auth-config")).json()).toMatchObject({
    mediaLibrary: true,
    zimMedia: false,
    wallet: null,
  });
  expect((await owner(media)).status).toBe(502);
  expect(await (await owner(`${media}/generations`, { json: imageAsk })).json()).toMatchObject({
    error: { code: "media.local_unavailable" },
  });
  expect(await (await owner(`${media}/generations`)).json()).toEqual({ generations: [] });
  const status = join(dir, "status.json");
  writeFileSync(status, JSON.stringify({ image: true, video: true }));
  const catalog = (await (await owner(media)).json()) as { models: { id: string }[] };
  expect(catalog).toMatchObject({ local: true, balance: 0, packs: [], canTopUp: false });
  expect(catalog.models.map((m) => m.id)).toEqual(["talos-sd", "talos-wan"]);
  const start = async () =>
    (await owner(`${media}/generations`, { json: imageAsk })).json() as Promise<{ generation: { id: string } }>;
  const { generation } = await start();
  expect(generation).toMatchObject({ status: "running", credits: 0 });
  expect((await start()).generation.id).toBe(generation.id);
  expect((await owner(`${media}/generations`, { json: { ...imageAsk, prompt: "different" } })).status).toBe(409);
  await server.drain();
  expect(request()).toEqual({ kind: "image", prompt: imageAsk.prompt, aspect: "1:1", seconds: 0 });
  await complete(server, PNG);
  const get = async () =>
    (await owner(`${media}/generations/${generation.id}`)).json() as Promise<{ generation: { artifactId: string } }>;
  const done = await get();
  expect(done.generation).toMatchObject({ status: "succeeded", credits: 0 });
  expect((await owner(`${base}/artifacts/${done.generation.artifactId}`)).status).toBe(200);
  expect(readdirSync(dir)).toEqual(["status.json"]);
  const video = await owner(`${media}/generations`, {
    json: { model: "talos-wan", prompt: "Clouds", seconds: 2, audio: false, aspect: "16:9", clientId: "click-0002" },
  });
  expect(video.status).toBe(200);
  await server.drain();
  expect(request()).toEqual({ kind: "video", prompt: "Clouds", seconds: 2, aspect: "16:9" });
  await complete(server, MP4);
  const other = browser(server);
  await signUp(other, "other@example.com");
  const { orgId } = await seedOrg(other);
  expect((await other(`/api/app/organizations/${orgId}/media/generations/${generation.id}`)).status).toBe(404);
  utimesSync(status, new Date(0), new Date(0));
  expect((await owner(media)).status).toBe(502);
  expect((await get()).generation.artifactId).toBe(done.generation.artifactId);
  const mine = (await (await owner(`${media}/generations?mine=1`)).json()) as { generations: { status: string }[] };
  expect(mine.generations.map((g) => g.status)).toEqual(["succeeded", "succeeded"]);
});

test("uninstalled models and unsupported inputs are refused, invalid results never reach the Drive", async () => {
  const { server, owner, media } = await setup();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ image: true, video: false }));
  for (const invalid of [
    { model: "talos-wan" },
    { model: "../path" },
    { aspect: "4:1" },
    { seconds: 10 },
    { quality: "HD" },
    { audio: true },
    { mode: "edit" },
    { refs: [`ref_${"a".repeat(48)}`] },
  ]) {
    expect((await owner(`${media}/generations`, { json: { ...imageAsk, ...invalid } })).status).toBe(400);
  }
  expect((await owner(`${media}/wallet`)).status).toBe(404);
  expect((await owner(`${media}/generations`, { json: imageAsk })).status).toBe(200);
  await server.drain();
  await complete(server, new TextEncoder().encode("invalid result"));
  expect(await (await owner(`${media}/generations`)).json()).toMatchObject({
    generations: [{ status: "failed", artifactId: null, credits: 0 }],
  });
});

function pending() {
  const jobs = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "status.json");
  expect(jobs).toHaveLength(1);
  if (!jobs[0]) throw new Error("No request");
  return join(dir, jobs[0]);
}
function request() {
  return JSON.parse(readFileSync(pending(), "utf8"));
}
async function complete(server: TestServer, bytes: Uint8Array) {
  writeFileSync(pending().replace(/\.json$/, ".out"), bytes);
  await server.db
    .update(schema.outbox)
    .set({ nextAttemptAt: new Date(0) })
    .where(eq(schema.outbox.kind, "media.local"));
  await server.drain();
}

test("a full workspace queue refuses new clicks but preserves retries", async () => {
  const { owner, media } = await setup();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ image: true, video: false }));
  const start = (i: number) => owner(`${media}/generations`, { json: { ...imageAsk, clientId: `click-000${i}` } });
  for (let i = 0; i < 4; i++) expect((await start(i)).status).toBe(200);
  expect((await start(4)).status).toBe(429);
  expect((await start(1)).status).toBe(200);
  const mine = (await (await owner(`${media}/generations`)).json()) as { generations: unknown[] };
  expect(mine.generations).toHaveLength(4);
});

test("an explicit worker failure clears the private spool, including prompt text", async () => {
  const { server, owner, media } = await setup();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ image: true, video: false }));
  expect((await owner(`${media}/generations`, { json: imageAsk })).status).toBe(200);
  await server.drain();
  writeFileSync(pending().replace(/\.json$/, ".error"), "internal error");
  await server.db
    .update(schema.outbox)
    .set({ nextAttemptAt: new Date(0) })
    .where(eq(schema.outbox.kind, "media.local"));
  await server.drain();
  const result = await (await owner(`${media}/generations`)).json();
  expect(result).toMatchObject({ generations: [{ status: "failed", artifactId: null }] });
  expect(JSON.stringify(result)).not.toContain("internal error");
  expect(readdirSync(dir)).toEqual(["status.json"]);
});
