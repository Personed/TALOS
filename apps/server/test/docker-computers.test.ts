import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { authenticateMachine } from "@talos/engine/machines";
import { rightHandId } from "@talos/engine/right-hand";
import { browser, createTestServer, seedOrg, signUp } from "./harness";

test("Docker computers wait for a private installation and can only enroll once", async () => {
  const ticket = () => `tdk1_${Date.now() + 60000}_${randomBytes(32).toString("hex")}`;
  const first = ticket();
  const second = ticket();
  const t = await createTestServer({
    env: {
      MACHINE_PROVISIONING: "docker",
      ALLOW_SIGNUP: "false",
      DOCKER_ENROLLMENT_SHA256: [first, second]
        .map((code) => createHash("sha256").update(code).digest("hex"))
        .join(","),
    },
  });
  try {
    const computer = browser(t);
    const poll = (deviceCode = first) => computer("/api/machines/device/token", { json: { deviceCode }, origin: null });
    expect(await (await poll()).json()).toEqual({ error: "authorization_pending" });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, agentId } = await seedOrg(owner);
    const hand = await rightHandId(t.db, orgId);
    expect(hand).toBeTruthy();
    const grants = await Promise.all(
      [first, second].map(async (code) => {
        const response = await poll(code);
        expect(response.status).toBe(200);
        const grant = (await response.json()) as { token: string; dedicated: boolean };
        expect(grant.dedicated).toBe(true);
        const machine = await authenticateMachine(t.db, grant.token);
        expect(machine?.orgId).toBe(orgId);
        return machine?.dedicatedAgentId;
      }),
    );
    expect(new Set(grants)).toEqual(new Set([hand, agentId]));
    expect(await (await poll()).json()).toEqual({ error: "expired_token" });
  } finally {
    await t.close();
  }
});
