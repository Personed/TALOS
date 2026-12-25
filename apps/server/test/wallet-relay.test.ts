import { afterEach, describe, expect, test } from "bun:test";
import { createZimMediaOver, WalletRelayError, type ZimMedia, ZimMediaError } from "@talos/adapters";
import { loadConfig, testConfig } from "@talos/config";
import { schema } from "@talos/db";
import { createWalletCharges, relayWalletKey, setWalletRelayBlocked, WALLET_RELAY_LIMITS } from "@talos/engine";
import { walletModeOf } from "../src/start";
import { createWalletRelayPair, INSTALLATION_URL, type WalletRelayPair } from "./wallet-relay-harness";

// TALOS's wallet relay end to end (docs/adr/doug-0135-doug-wallet.md §5): an installation registers on its own,
// reaches only its own workspaces' wallets, and its wallet through the relay answers what the direct one does.

let pair: WalletRelayPair | null = null;
afterEach(async () => {
  await pair?.close();
  pair = null;
});

const ORG = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
const OTHER_ORG = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";

// Production and development both require an explicit relay.
const installed = (env: Record<string, string> = {}) =>
  testConfig({ NODE_ENV: "production", PUBLIC_URL: "https://self.example", ...env });

describe("walletModeOf", () => {
  const config = installed;
  test("direct with the wallet service, off by default or when the relay is itself", () => {
    expect(walletModeOf(config({ ZIM_MEDIA_URL: "https://w.example", ZIM_MEDIA_SECRET: "s".repeat(32) }))).toBe(
      "direct",
    );
    expect(walletModeOf(config({}))).toBe("off");
    expect(walletModeOf(config({ WALLET_RELAY_URL: "off" }))).toBe("off");
    expect(
      walletModeOf(config({ PUBLIC_URL: "https://relay.example", WALLET_RELAY_URL: "https://relay.example/relay" })),
    ).toBe("off");
    expect(walletModeOf(config({ WALLET_RELAY_URL: "https://relay.example/api/wallet-relay/v1" }))).toBe("relay");
  });
});

// Test and development servers on this machine had registered themselves on TALOS's production relay
// (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-05).
describe("the relay's default by mode", () => {
  const RELAY = "https://relay.example/api/wallet-relay/v1";
  const env = { DATABASE_URL: "sqlite:////tmp/talos-config-test.db", TALOS_SECRET: "dev-secret-".padEnd(48, "x") };

  test("a test, a harness or `bun run dev` that doesn't ask for it reaches no relay: nothing registers", () => {
    for (const config of [
      testConfig(),
      testConfig({ PUBLIC_URL: "http://127.0.0.1:4310" }),
      // `bun run dev`: no NODE_ENV, or the one .env.example shows; an empty line asks for nothing either.
      loadConfig({ ...env }),
      loadConfig({ ...env, NODE_ENV: "development", PUBLIC_URL: "http://localhost:3000" }),
      loadConfig({ ...env, WALLET_RELAY_URL: "" }),
    ]) {
      expect(config.WALLET_RELAY_URL).toBe("off");
      expect(walletModeOf(config)).toBe("off");
    }
  });

  test("asked for by its address, a test or a development server reaches it", () => {
    for (const config of [
      testConfig({ WALLET_RELAY_URL: RELAY }),
      loadConfig({ ...env, WALLET_RELAY_URL: "https://relay.example/api/wallet-relay/v1" }),
    ])
      expect(walletModeOf(config)).toBe("relay");
  });

  test("a production install never registers itself by default", () => {
    for (const PUBLIC_URL of ["https://chat.acme.com", "http://localhost:3000"]) {
      const config = loadConfig({ ...env, NODE_ENV: "production", PUBLIC_URL });
      expect(config.WALLET_RELAY_URL).toBe("off");
      expect(walletModeOf(config)).toBe("off");
    }
  });
});

describe("the relay's identity", () => {
  test("registers lazily, then every call needs its credentials; a blocked one is refused", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    // Registered when it first asked the relay (behind the scenes, at boot), and only then.
    expect(await relay.db.select().from(schema.walletRelayInstallations)).toHaveLength(1);
    await installation.media.catalog();
    expect(await relay.db.select().from(schema.walletRelayInstallations)).toHaveLength(1);
    const [row] = await relay.db.select().from(schema.walletRelayInstallations);
    expect(row?.publicUrl).toBe(INSTALLATION_URL);
    expect(row?.version).toBe("test");
    // Its secret is kept sealed at the installation.
    const [mine] = await installation.db.select().from(schema.instanceWalletRelay);
    expect(mine?.instanceId).toBe(row?.id ?? "");

    expect((await relay.app.request("/services")).status).toBe(401);
    expect(
      (await relay.app.request("/services", { headers: { authorization: `Bearer ${row?.id}.nope` } })).status,
    ).toBe(401);

    await setWalletRelayBlocked(relay.db, row?.id ?? "", true);
    const res = await installation.client.request("services");
    expect(res.status).toBe(403);
    expect((await WalletRelayError.from(res)).code).toBe("blocked");
  });

  test("a relay that no longer knows the installation: nothing registers over its identity, the wallet is unavailable", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    await installation.media.catalog();
    const [before] = await installation.db.select().from(schema.instanceWalletRelay);
    await relay.db.delete(schema.walletRelayInstallations);
    await expect(installation.media.catalog()).rejects.toMatchObject({ status: 401 });
    expect(installation.client.available()).toBe(false);
    // No new installation at the relay, and the stored identity is untouched.
    expect(await relay.db.select().from(schema.walletRelayInstallations)).toHaveLength(0);
    expect(await installation.db.select().from(schema.instanceWalletRelay)).toEqual(before ? [before] : []);
  });

  test("a top-up's return address is the one the installation registered, moved only by its own calls", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    const [row] = await relay.db.select().from(schema.walletRelayInstallations);
    // Someone without its secret can't move it.
    const stranger = await relay.app.request("/services", {
      headers: { authorization: `Bearer ${row?.id}.wrong`, "x-talos-public-url": "https://evil.example" },
    });
    expect(stranger.status).toBe(401);
    const [after] = await relay.db.select().from(schema.walletRelayInstallations);
    expect(after?.publicUrl).toBe(INSTALLATION_URL);
    const home = await installation.media.topup(ORG, {
      pack: "pack_10",
      returnUrl: `${INSTALLATION_URL}/org/${ORG}/wallet`,
      requestedBy: { type: "user", id: "u" },
    });
    expect(home.checkoutUrl).toBeTruthy();
  });

  test("past its per-minute limit, 429", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    await installation.client.request("services");
    const [row] = await relay.db.select().from(schema.walletRelayInstallations);
    for (let i = 1; i < WALLET_RELAY_LIMITS.perMinute.limit; i++) {
      await relay.rateLimiter.consume(`wallet-relay:m:${row?.id}`, WALLET_RELAY_LIMITS.perMinute);
    }
    expect((await installation.client.request("services")).status).toBe(429);
  });

  test("registrations are limited per address", async () => {
    pair = await createWalletRelayPair();
    const register = () =>
      pair?.relay.app.request("/instances", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify({ publicUrl: "https://a.example", version: "1" }),
      });
    for (let i = 0; i < WALLET_RELAY_LIMITS.registerPerIp.limit; i++) expect((await register())?.status).toBe(201);
    const refused = await register();
    expect(refused?.status).toBe(429);
    // A time the client honours before it asks again.
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
    // Per source address only: one address held never keeps another out (R4: the global ceiling was a lockout).
    const elsewhere = await pair.relay.app.request("/instances", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.4" },
      body: JSON.stringify({ publicUrl: "https://b.example", version: "1" }),
    });
    expect(elsewhere.status).toBe(201);
  });

  test("known is never told, at registration or in GET services: an address is anyone's to claim", async () => {
    pair = await createWalletRelayPair();
    const { relay } = pair;
    // The pair's installation, made used by a call for one of its workspaces.
    await pair.installation.client.request("wallet/v1/wallets/0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b/balance", {
      org: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
    });
    const [used] = await relay.db.select().from(schema.walletRelayInstallations);
    expect(used?.usedAt).not.toBeNull();
    const again = (await (
      await relay.app.request("/instances", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicUrl: INSTALLATION_URL, version: "1" }),
      })
    ).json()) as { id: string; secret: string; known: boolean };
    expect(again.known).toBe(false);
    expect(Object.keys(again).sort()).toEqual(["id", "known", "secret"]);
    const services = await relay.app.request("/services", {
      headers: { authorization: `Bearer ${again.id}.${again.secret}`, "x-talos-public-url": INSTALLATION_URL },
    });
    expect(((await services.json()) as { known?: boolean }).known).toBeUndefined();
  });

  test("only a call for one of its workspaces makes a registration used", async () => {
    pair = await createWalletRelayPair();
    await pair.installation.client.request("services");
    const [row] = await pair.relay.db.select().from(schema.walletRelayInstallations);
    expect(row?.usedAt).toBeNull();
  });
});

describe("the passthrough", () => {
  /** What the relay's wallet service did for one of the installation's workspaces. */
  const keyOf = async (p: WalletRelayPair, orgId: string) => {
    const [row] = await p.relay.db.select().from(schema.walletRelayInstallations);
    return relayWalletKey(row?.id ?? "", orgId);
  };

  test("answers what the direct client answers: catalog, balance, top-up, generation, file, proxy", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    const direct: ZimMedia = createZimMediaOver(relay.media.transport(), { mode: "direct" });
    const relayed = installation.media;

    expect(await relayed.catalog()).toEqual(await direct.catalog());
    const key = await keyOf(pair, ORG);
    relay.media.credit(key, 100);
    expect(await relayed.balance(ORG)).toEqual(await direct.balance(key));
    // The relay's own workspace of the same id is another wallet.
    expect((await direct.balance(ORG)).balance).toBe(0);

    const { topup, checkoutUrl } = await relayed.topup(ORG, {
      pack: "pack_10",
      returnUrl: `${INSTALLATION_URL}/org/${ORG}/wallet`,
      requestedBy: { type: "user", id: "u1" },
    });
    expect(checkoutUrl).toContain(encodeURIComponent(INSTALLATION_URL));
    relay.media.approveTopup(key, topup.id);
    expect(await relayed.topupStatus(ORG, topup.id)).toEqual(await direct.topupStatus(key, topup.id));
    expect((await relayed.topups(ORG)).map((t) => t.status)).toEqual(["approved"]);

    const { generation, balance } = await relayed.generate(ORG, {
      idempotencyKey: "g1",
      actor: { type: "user", id: "u1" },
      request: { model: "fake-image", prompt: "a lighthouse" },
    });
    expect(balance).toBe(1090);
    expect(await relayed.generation(ORG, generation.id)).toEqual(await direct.generation(key, generation.id));
    const file = await relayed.file(ORG, generation.id);
    expect(file).toEqual(await direct.file(key, generation.id));
    expect(file.contentType).toBe("image/png");
    expect((await relayed.generations(ORG)).map((g) => g.id)).toEqual([generation.id]);

    const ref = await relayed.uploadRef(ORG, new Uint8Array([1, 2, 3]), "image/png");
    expect(ref.ref).toMatch(/^ref_/);
    expect(relayed.proxy).toBeDefined();
    const on = await relayed.proxy?.on(ORG);
    expect(on?.status).toBe("on");
    expect(await relayed.proxy?.get(ORG)).toEqual(await direct.proxy?.get(key));
    expect((await relayed.proxy?.replace(ORG, "blocked"))?.status).toBe("on");
    expect((await relayed.proxy?.off(ORG))?.status).toBe("off");
    expect((await relayed.usage(ORG)).services).toEqual([]);
    // Every call the wallet service got named the relayed key, never the workspace's own id.
    expect(relay.media.calls.filter((c) => c.endsWith(` ${ORG}`))).toEqual([`balance ${ORG}`]);
  });

  test("an installation never reaches another's wallet, nor charges", async () => {
    pair = await createWalletRelayPair({ credits: 50 });
    const { relay, installation } = pair;
    await installation.media.balance(ORG);
    const theirs = relayWalletKey("0190a0a0-0000-7000-8000-00000000abcd", OTHER_ORG);
    const viaKey = await installation.client.request(`wallet/v1/wallets/${theirs}/balance`);
    expect([viaKey.status, (await WalletRelayError.from(viaKey)).code]).toEqual([400, "invalid_org"]);
    for (const [path, body] of [
      ["calls", { idempotencyKey: "a", engine: "qwen", seconds: 60 }],
      ["ai", { idempotencyKey: "a" }],
      ["usage", { idempotencyKey: "a", service: "jev", costNanoUsd: 1 }],
    ] as const) {
      const res = await installation.client.request(`wallet/v1/wallets/${ORG}/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect([res.status, (await WalletRelayError.from(res)).code]).toEqual([403, "relay_charges"]);
    }
    const refused = (await installation.media
      .chargeUsage(ORG, { idempotencyKey: "a", service: "jev", costNanoUsd: 1 })
      .catch((e: unknown) => e)) as ZimMediaError;
    expect(refused.code).toBe("relay_charges");
    expect(relay.media.calls.some((c) => c.startsWith("usage ") || c.startsWith("call ") || c === "ai")).toBe(false);
  });

  test("a reference only with a credit; a top-up only back home; the wallet's refusal as it gave it", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    const empty = (await installation.media
      .uploadRef(ORG, new Uint8Array([1]), "image/png")
      .catch((e: unknown) => e)) as ZimMediaError;
    expect([empty.status, empty.code, empty.balance]).toEqual([402, "no_credit", 0]);

    const away = (await installation.media
      .topup(ORG, { pack: "pack_10", returnUrl: "https://evil.example/x", requestedBy: { type: "user", id: "u" } })
      .catch((e: unknown) => e)) as ZimMediaError;
    expect([away.status, away.code]).toEqual([400, "return_url"]);

    const poor = (await installation.media
      .generate(ORG, {
        idempotencyKey: "g",
        actor: { type: "user", id: "u" },
        request: { model: "fake-image", prompt: "x" },
      })
      .catch((e: unknown) => e)) as ZimMediaError;
    // Refused by the relay itself now, which prices and holds a generation before the wallet service sees it (§5).
    expect([poor.status, poor.code, poor.needed, poor.balance]).toEqual([402, "no_credit", 10, 0]);
    expect(relay.media.calls.filter((c) => c.startsWith("refs"))).toEqual([]);
  });

  test("turning the fixed IP on never spends what a running call holds, and its month counts at once", async () => {
    // Was (the second review): `PUT proxy` went straight to the wallet service, which took its month from credits the
    // relay held for a running call.
    pair = await createWalletRelayPair({ credits: 600 });
    const { relay, installation } = pair;
    const key = await keyOf(pair, ORG);
    // Another process of the relay read the balance before anything happened.
    const other = createWalletCharges({ db: relay.db, media: relay.media });
    expect(await other.available(key)).toBe(600);
    const running = crypto.randomUUID();
    expect(await relay.charges.hold({ id: running, wallet: key, credits: 200, ttlMs: 60_000 })).toBe("held");
    const refused = (await installation.media.proxy?.on(ORG).catch((e: unknown) => e)) as ZimMediaError;
    expect([refused.status, refused.code, refused.needed, refused.balance]).toEqual([402, "no_credit", 500, 400]);
    expect(relay.media.balanceOf(key)).toBe(600);

    await relay.charges.release(running);
    expect((await installation.media.proxy?.on(ORG))?.status).toBe("on");
    expect(relay.media.balanceOf(key)).toBe(100);
    // This process noted the balance after the month; the other still holds the one from before, and the month taken
    // counts against it until it reads again.
    expect(await relay.charges.available(key)).toBe(100);
    expect(await other.available(key)).toBe(100);
    // On already, the month is still held before the write (was: priced at 0 while on, which a `DELETE` landing
    // between the price read and the `PUT` turned into a month spent with nothing held, the third review): a wallet
    // that can't cover a month is refused even with its IP on.
    const again = (await installation.media.proxy?.on(ORG).catch((e: unknown) => e)) as ZimMediaError;
    expect([again.status, again.code, again.needed, again.balance]).toEqual([402, "no_credit", 500, 100]);
    expect(relay.media.balanceOf(key)).toBe(100);
    expect(await relay.charges.available(key)).toBe(100);
    // With a month's worth, the write goes through; the wallet service charges nothing, and the balance read after it
    // counts nothing for the hold.
    relay.media.proxy.credits.set(key, 600);
    relay.charges.forgetBalance(key);
    expect((await installation.media.proxy?.on(ORG))?.status).toBe("on");
    expect(relay.media.balanceOf(key)).toBe(600);
    expect(await relay.charges.available(key)).toBe(600);
  });

  test("a DELETE landing between the relay's price read and its PUT never spends a month nothing held", async () => {
    // The third review's proof turned around: the PUT is held at the month whatever the IP's state.
    pair = await createWalletRelayPair({ credits: 600 });
    const { relay, installation } = pair;
    const key = await keyOf(pair, ORG);
    expect((await installation.media.proxy?.on(ORG))?.status).toBe("on");
    expect(relay.media.balanceOf(key)).toBe(100);
    expect(await relay.charges.hold({ id: crypto.randomUUID(), wallet: key, credits: 100, ttlMs: 60_000 })).toBe(
      "held",
    );
    relay.media.proxy.credits.set(key, 550);
    relay.charges.forgetBalance(key);
    expect(await relay.charges.available(key)).toBe(450);
    const get = relay.media.proxy.get.bind(relay.media.proxy);
    let raced = false;
    relay.media.proxy.get = async (org: string) => {
      const seen = await get(org);
      if (!raced && seen.status === "on") {
        raced = true;
        await relay.media.proxy.off(org);
      }
      return seen;
    };
    const refused = (await installation.media.proxy?.on(ORG).catch((e: unknown) => e)) as ZimMediaError;
    expect([refused.status, refused.code, refused.needed, refused.balance]).toEqual([402, "no_credit", 500, 450]);
    // The running call's 100 is still in the wallet.
    expect(relay.media.balanceOf(key)).toBe(550);
  });

  test("a spending write the wallet service refuses lets its hold go; one it didn't answer keeps it as spent", async () => {
    pair = await createWalletRelayPair({ credits: 100 });
    const { relay, installation } = pair;
    const key = await keyOf(pair, ORG);
    const picture = { model: "fake-image", prompt: "x" };
    const generate = relay.media.generate;
    relay.media.generate = async () => {
      throw new ZimMediaError("Pedido recusado.", 409);
    };
    const no = (await installation.media
      .generate(ORG, { idempotencyKey: "g1", actor: { type: "user", id: "u" }, request: picture })
      .catch((e: unknown) => e)) as ZimMediaError;
    expect(no.status).toBe(409);
    expect(await relay.db.select().from(schema.walletRelayHolds)).toHaveLength(0);
    expect(await relay.charges.available(key)).toBe(100);

    relay.media.generate = async () => {
      throw new ZimMediaError("O serviço de mídia não respondeu.", 502);
    };
    await installation.media
      .generate(ORG, { idempotencyKey: "g2", actor: { type: "user", id: "u" }, request: picture })
      .catch(() => null);
    relay.media.generate = generate;
    // It may have been made: its price stays held, as spent, until no balance from before it can stand in.
    const [kept] = await relay.db.select().from(schema.walletRelayHolds);
    expect(kept?.credits).toBe(10);
    expect(kept?.takenAt).not.toBeNull();
    expect(await relay.charges.available(key)).toBe(90);

    // A request the wallet service can't price is its refusal, and nothing is held or made.
    const bad = (await installation.media
      .generate(ORG, {
        idempotencyKey: "g3",
        actor: { type: "user", id: "u" },
        request: { model: "nope", prompt: "x" },
      })
      .catch((e: unknown) => e)) as ZimMediaError;
    expect(bad.status).toBe(400);
    expect(await relay.db.select().from(schema.walletRelayHolds)).toHaveLength(1);
  });

  test("the relay's services and pricing; a down wallet service reads as unavailable", async () => {
    pair = await createWalletRelayPair();
    const { relay, installation } = pair;
    expect(await installation.client.services()).toEqual({
      pricing: { creditsPerUsd: 1000, marginBps: 1500 },
      services: [{ id: "media" }, { id: "fixed-ip" }],
      // What the relay serves free beside the wallet (addendum 2026-12-11): no GIPHY here.
      capabilities: { gifs: false },
    });
    relay.media.failNext(502);
    const down = (await installation.media.balance(ORG).catch((e: unknown) => e)) as ZimMediaError;
    expect(down.status).toBe(502);
    // The relay answered (the wallet service behind it didn't): the relay is there, the balance unread.
    expect(installation.client.available()).toBe(true);
    await installation.media.balance(ORG);
    expect(installation.client.available()).toBe(true);
  });
});
