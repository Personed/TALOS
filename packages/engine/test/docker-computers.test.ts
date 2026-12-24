import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq, schema } from "@talos/db";
import { createAgent } from "../src/agents";
import { claimDockerComputer } from "../src/docker-computers";
import { authenticateMachine, sha256Hex } from "../src/machines";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const ticket = (time = Date.now() + 60000) => `tdk1_${time}_${randomBytes(32).toString("hex")}`;
const deps = (...codes: string[]) => ({ db: f.db, pubsub: f.pubsub, hashes: codes.map(sha256Hex).join(",") });
const expired = { ok: false, error: "expired_token" } as const;

test("Docker: one ticket, one agent and one grant under concurrent polling", async () => {
  f = await setup();
  const a = ticket();
  const b = ticket();
  const pool = deps(a, b);
  const results = await Promise.all([a, a].map((code) => claimDockerComputer(pool, code)));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(results).toContainEqual(expired);
  const grant = results.find((r) => r.ok);
  if (!grant?.ok) throw new Error("missing grant");
  expect(grant.dedicated).toBe(true);
  expect(await authenticateMachine(f.db, grant.token)).toMatchObject({
    id: grant.machineId,
    dedicatedAgentId: f.agent.id,
    orgId: f.org.id,
  });
  expect(await claimDockerComputer(pool, b)).toEqual({ ok: false, error: "authorization_pending" });
  const other = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Worker", handle: "worker" },
    { model: "claude-sonnet-5-5" },
  );
  const second = await claimDockerComputer(pool, b);
  if (!second.ok) throw new Error("missing second grant");
  expect(second.machineId).not.toBe(grant.machineId);
  expect(await authenticateMachine(f.db, second.token)).toMatchObject({ dedicatedAgentId: other.id });
  expect(await claimDockerComputer(pool, a)).toEqual(expired);
});

test("Docker: reject changed, expired and unknown tickets and skip inactive agents", async () => {
  f = await setup();
  const a = ticket();
  const old = ticket(Date.now() - 1);
  const pool = deps(a, old);
  for (const code of [old, ticket(), a.replace(/_\d+_/, "_9999999999999_")]) {
    expect(await claimDockerComputer(pool, code)).toEqual(expired);
  }
  await f.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, f.agent.id));
  expect(await claimDockerComputer(pool, a)).toEqual({ ok: false, error: "authorization_pending" });
  expect(await f.db.select().from(schema.machines)).toHaveLength(0);
});
