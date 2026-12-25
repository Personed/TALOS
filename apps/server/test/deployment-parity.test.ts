import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  type AgentMailAdapter,
  createFakeComposioClient,
  createFakeGifs,
  createFakeMailConnector,
  createFakeZimMedia,
  createKeyedGifs,
  createMemoryBlobStore,
  findFfmpeg,
  noPlatformCredentials,
} from "@talos/adapters";
import { agentMailModeOf, agentMailRelayServing, type Config, loadConfig } from "@talos/config";
import { eq, schema } from "@talos/db";
import {
  createCredential,
  createModelGateway,
  type GeminiVoiceDeps,
  geminiKey,
  type LiveVoiceDeps,
  type OpenHouseSocket,
  type PhoneDeps,
  type PhoneRelay,
  phoneLineView,
  requestPhoneCall,
  savePhoneLine,
  WALLET_SERVICES,
} from "@talos/engine";
import { en, ptBR } from "@talos/i18n";
import {
  envEntries,
  IMAGE,
  ownImageEntries,
  SERVICE_IMAGES,
  secretEntries,
  WHATSAPP_GATEWAY_IMAGE,
  wayIn,
} from "@talos/setup/src/lib";
import { type Fixture, setup } from "../../../packages/engine/test/fixtures";
import { LAUNCHER } from "../../../scripts/native-package";
import { findChromeExecutable } from "../src/chrome-path";
import { findFirecrawlLocal, startFirecrawlLocal } from "../src/firecrawl-local";
import { nativeEnv, nativeSidecars } from "../src/native";
import { createS3AudioBankSearcher } from "../src/routes/wallet-relay/audio-bank";
import { agentBrowserEnv, findAgentBrowser } from "../src/server-browser/driver";
import { composioRelayOn, meetingBridgeOf, walletModeOf } from "../src/start";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * What every way of running DougBot gets, held against DougBot's own server (OVH): the Docker install on a VPS
 * (`docker-compose.yml` and `packages/setup`), the managed clients (`deploy/swas`), Coolify, the desktop app's server on
 * a Mac and on Windows, the terminal's native package and the phone app. Each one is read from the files that ship it
 * (compose files, the image, the installer's constants) and run through the server's own helpers (`loadConfig`, the
 * relays' switches, the programs' finders), so a way that drifts fails here instead of in someone's install.
 */

const ROOT = join(import.meta.dir, "../../..");
const text = (file: string) => readFileSync(join(ROOT, file), "utf8");
const SECRET = "parity-secret-".padEnd(48, "x");
const quiet = { info() {}, warn() {} };
const TALOS = "https://talos.app/";

let t: TestServer | null = null;
let f: Fixture | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await t?.close();
  t = null;
  await f?.close();
  f = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `dougbot-parity-${name}-`));
  dirs.push(dir);
  return dir;
};

// ─── compose files, read as `docker compose` reads them ───────────────────────

type Service = {
  image?: string;
  environment?: Record<string, string | number | boolean | null> | string[];
  env_file?: string | string[];
  networks?: string[] | Record<string, unknown>;
  logging?: { driver?: string; options?: Record<string, string> };
  mem_limit?: string;
  cpus?: string | number;
  depends_on?: Record<string, { condition?: string }> | string[];
  profiles?: string[];
  volumes?: Array<string | Record<string, unknown>>;
  group_add?: Array<string | number>;
};
type Compose = {
  services: Record<string, Service>;
  networks?: Record<string, { internal?: boolean; name?: string } | null>;
};
const compose = (file: string) => Bun.YAML.parse(text(file)) as Compose;

/** A service's `environment`, as a map whichever way the file writes it. */
function environmentOf(service: Service | undefined): Record<string, string> {
  const env = service?.environment ?? {};
  if (Array.isArray(env))
    return Object.fromEntries(
      env.map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)];
      }),
    );
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v === null ? "" : String(v)]));
}

const networksOf = (service: Service | undefined): string[] =>
  Array.isArray(service?.networks) ? service.networks : Object.keys(service?.networks ?? { default: null });

/**
 * Compose's variables as `docker compose` resolves them against the .env: `${X}`, `${X:-default}`, `${X-default}`,
 * `${X:?error}`, `${X:+other}`, with defaults that hold variables themselves, and `$$` for a dollar.
 */
function interpolate(value: string, vars: Record<string, string | undefined>): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value.startsWith("$$", i)) {
      out += "$";
      i += 2;
    } else if (value.startsWith("${", i)) {
      let depth = 0;
      let end = i;
      for (; end < value.length; end++) {
        if (value.startsWith("${", end)) {
          depth++;
          end++;
        } else if (value[end] === "}" && --depth === 0) break;
      }
      out += resolveVariable(value.slice(i + 2, end), vars);
      i = end + 1;
    } else {
      out += value[i];
      i++;
    }
  }
  return out;
}

function resolveVariable(inner: string, vars: Record<string, string | undefined>): string {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/.exec(inner);
  if (!match) throw new Error(`compose can't read \${${inner}}`);
  const [, name = "", op, rest = ""] = match;
  const value = vars[name];
  const blank = value === undefined || value === "";
  switch (op) {
    case undefined:
      return value ?? "";
    case ":-":
      return blank ? interpolate(rest, vars) : (value as string);
    case "-":
      return value === undefined ? interpolate(rest, vars) : value;
    case ":?":
    case "?":
      if (op === ":?" ? blank : value === undefined) throw new Error(`${name}: ${rest}`);
      return value as string;
    case ":+":
      return blank ? "" : interpolate(rest, vars);
    default:
      return value === undefined ? "" : interpolate(rest, vars);
  }
}

/** The image's own ENV (Dockerfile), under everything a compose file sets. */
const IMAGE_ENV = { NODE_ENV: "production", PORT: "3000" };

/** What a service's container gets: the image's ENV, then the .env (`env_file`), then `environment` resolved. */
function containerEnv(file: string, service: string, dotenv: Record<string, string>, image = IMAGE_ENV) {
  const s = compose(file).services[service];
  const env: Record<string, string> = { ...image };
  if (s?.env_file) Object.assign(env, dotenv);
  for (const [key, value] of Object.entries(environmentOf(s))) env[key] = interpolate(value, dotenv);
  return env;
}

/** Every DougBot relay the server would use with nothing set, read from its config. */
function relaysOn(config: Config) {
  return {
    agentMail: agentMailModeOf(config),
    wallet: walletModeOf(config),
    composio: composioRelayOn(config),
    push: config.PUSH_RELAY_URL.startsWith(TALOS),
    marketplace: config.MARKETPLACE_FEED_URL === "https://talos.app",
    jev: config.JEV_RELAY_URL === "https://talos.app",
  };
}
const DEFAULT_RELAYS: ReturnType<typeof relaysOn> = {
  agentMail: "relay",
  wallet: "off",
  composio: true,
  push: true,
  marketplace: true,
  jev: true,
};

/**
 * The parts every Docker way shares with `docker-compose.yml`: the whatsmeow gateway, the meeting bot behind its
 * egress on an internal network, Firecrawl Local, and the keys and addresses the app and its neighbors must agree on.
 * SQLite is embedded in the app and the gateway, so no Docker way runs a database service.
 */
function assertDockerParity(file: string, app: string, dotenv: Record<string, string>) {
  const c = compose(file);
  const env = containerEnv(file, app, dotenv);
  const config = loadConfig(env);
  expect([file, config.NODE_ENV]).toEqual([file, "production"]);
  expect([file, relaysOn(config)]).toEqual([file, DEFAULT_RELAYS]);
  expect([file, config.FIRECRAWL_LOCAL]).toEqual([file, "on"]);
  expect([file, config.DATABASE_URL.startsWith("sqlite:///")]).toEqual([file, true]);
  expect([file, c.services.postgres]).toEqual([file, undefined]);
  expect([file, c.services["whatsapp-db"]]).toEqual([file, undefined]);

  // WhatsApp: the app reaches the gateway at its own port, with the key the gateway checks, and gets its events back.
  const whatsapp = c.services.whatsapp;
  const whatsappEnv = Object.fromEntries(
    Object.entries(environmentOf(whatsapp)).map(([k, v]) => [k, interpolate(v, dotenv)]),
  );
  expect([file, whatsapp?.image]).toEqual([file, `\${WHATSAPP_GATEWAY_IMAGE:-${WHATSAPP_GATEWAY_IMAGE}}`]);
  const listen = whatsappEnv.LISTEN_ADDR ?? `:${whatsappEnv.SERVER_PORT}`;
  const port = listen.startsWith(":") ? listen.slice(1) : new URL(`http://${listen}`).port;
  expect(config.WHATSAPP_GATEWAY_URL).toBe(`http://whatsapp:${port}`);
  expect(config.WHATSAPP_GATEWAY_KEY?.length).toBeGreaterThanOrEqual(16);
  expect(config.WHATSAPP_GATEWAY_KEY).toBe(whatsappEnv.WHATSAPP_GATEWAY_KEY ?? whatsappEnv.GLOBAL_API_KEY);
  expect(new URL(config.WHATSAPP_HOOK_URL ?? "").host).toBe(`${app}:3000`);

  // The meeting bot: the app's bridge is the egress's control port with the egress's key; the bot reaches the
  // internet only through the egress's proxy, on a network with no way out.
  const egress = c.services["meeting-egress"];
  const bot = c.services["meeting-bot"];
  const egressEnv = Object.fromEntries(
    Object.entries(environmentOf(egress)).map(([k, v]) => [k, interpolate(v, dotenv)]),
  );
  const botEnv = Object.fromEntries(Object.entries(environmentOf(bot)).map(([k, v]) => [k, interpolate(v, dotenv)]));
  expect(meetingBridgeOf(config, quiet)).not.toBeNull();
  expect(config.MEETING_BRIDGE_URL?.map((url) => new URL(url).host)).toEqual([
    `meeting-egress:${egressEnv.CONTROL_PORT}`,
  ]);
  expect(config.MEETING_BRIDGE_KEY).toBe(egressEnv.MEETING_BRIDGE_KEY);
  expect(new URL(egressEnv.MEETING_BOT_URL ?? "").host).toBe(`meeting-bot:${botEnv.PORT}`);
  expect(new URL(botEnv.MEETING_EGRESS_PROXY_URL ?? "").host).toBe(`meeting-egress:${egressEnv.PROXY_PORT}`);
  expect(networksOf(bot)).toEqual(["meeting-media"]);
  expect(c.networks?.["meeting-media"]?.internal).toBe(true);
  expect(networksOf(egress)).toContain("meeting-media");
  // The egress also stands on a network that leaves the machine.
  expect(networksOf(egress).some((n) => n !== "meeting-media" && c.networks?.[n]?.internal !== true)).toBe(true);
  for (const name of ["meeting-egress", "meeting-bot"]) {
    expect([file, name, c.services[name]?.image]).toEqual([
      file,
      name,
      expect.stringContaining(`ghcr.io/personed/${name}:edge`),
    ]);
  }
  return { config, compose: c };
}

// ─── OVH: DougBot's own server ──────────────────────────────────────────────

/** A real Ed25519 key in the form the feed signs with, and a Firebase account in the form the push relay reads. */
const feedKey = () =>
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const FIREBASE = JSON.stringify({
  type: "service_account",
  project_id: "parity",
  client_email: "push@parity.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
});

/** DougBot's own server: the wallet service and the agent mail domain of its own, a house key for every service. */
const OVH_ENV = {
  ZIM_MEDIA_URL: "https://wallet.test",
  ZIM_MEDIA_SECRET: "w".repeat(32),
  WALLET_RELAY_SERVE: "on",
  AGENT_MAIL_DOMAIN: "mail.parity.test",
  AGENT_MAIL_SECRET: "m".repeat(40),
  // The house keys, one per wallet service (docs/adr/doug-0135-doug-wallet.md §8).
  EMPIRIO_API_KEY: "empirio-house",
  WALLET_RELAY_HOUSE_VOICE: "on",
  LIVE_VOICE_OPENAI_KEY: "sk-house-gpt-live",
  LIVE_VOICE_GEMINI_KEY: "house-gemini",
  TYPESAFE_API_KEY: "ts-house-jev-key",
  HOUSE_AI_DEEPSEEK_KEY: "sk-house-deepseek",
  INCEPTION_API_KEY: "inception-house",
  SPEECH_ENGINES: "groq",
  GROQ_API_KEY: "gsk-house",
  ELEVENLABS_API_KEY: "el-house",
  BRAVE_SEARCH_API_KEY: "brave-house",
  FIRECRAWL_API_KEY: "fc-house",
  GOOGLE_PLACES_API_KEY: "places-house",
  PHONE_SERVICE_URL: "https://calls.house.test",
  PHONE_SERVICE_SECRET: "p".repeat(32),
  // The house craft and audio bank.
  DOUG_CRAFT_RELAY_KEY: "craft-house-key",
  SONY_AUDIO_BANK_S3_ENDPOINT: "https://s3.house.test",
  SONY_AUDIO_BANK_S3_BUCKET: "audio-bank",
  SONY_AUDIO_BANK_S3_ACCESS_KEY_ID: "ak",
  SONY_AUDIO_BANK_S3_SECRET_ACCESS_KEY: "sk",
  // The other relays it runs for every installation.
  COMPOSIO_API_KEY: "ck_house",
  COMPOSIO_RELAY_SERVE: "on",
  PUSH_RELAY_SERVE: "on",
  FIREBASE_SERVICE_ACCOUNT: FIREBASE,
  JEV_RELAY_SERVE: "on",
  MARKETPLACE_FEED_SERVE: "on",
};

/** TypeSafe answering the house Jev key's check. */
const typesafe = (async () =>
  Response.json({ answers: { ok: { noul: 1 } }, model: "jev-1.14" })) as unknown as typeof fetch;

describe("OVH, DougBot's own server", () => {
  test("its own mail domain and wallet win: direct, and the mail relay served with no setting of its own", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: "sqlite:////var/lib/talos/talos.db",
      TALOS_SECRET: SECRET,
      PUBLIC_URL: "https://talos.app",
      ...OVH_ENV,
      MARKETPLACE_FEED_SIGNING_KEY: feedKey(),
    });
    expect(config.AGENT_MAIL_RELAY_SERVE).toBe("auto");
    expect(agentMailModeOf(config)).toBe("direct");
    expect(agentMailRelayServing(config)).toBe(true);
    expect(agentMailRelayServing({ ...config, AGENT_MAIL_RELAY_SERVE: "on", WALLET_RELAY_SERVE: "off" })).toBe(true);
    expect(agentMailRelayServing({ ...config, AGENT_MAIL_RELAY_SERVE: "off" })).toBe(false);
    expect(agentMailRelayServing({ ...config, AGENT_MAIL_SECRET: undefined })).toBe(false);
    expect(walletModeOf(config)).toBe("direct");
    // Its own Composio key: it is the connector relay, never a client of it; nor of its own addresses.
    expect(composioRelayOn(config)).toBe(false);
    expect(composioRelayOn({ ...config, COMPOSIO_API_KEY: undefined })).toBe(false);
    expect(createS3AudioBankSearcher(config)).not.toBeNull();
  });

  test("serves every wallet service, GIFs, the craft and every other relay to other installations", async () => {
    const media = createFakeZimMedia();
    const composio = createFakeComposioClient();
    const agentMail: AgentMailAdapter = {
      mode: "direct",
      domain: OVH_ENV.AGENT_MAIL_DOMAIN,
      secret: OVH_ENV.AGENT_MAIL_SECRET,
      sends: true,
      blobs: createMemoryBlobStore(),
      connector: {
        open: () => {
          throw new Error("no mailbox is opened here");
        },
      },
    };
    t = await createTestServer({
      env: { ...OVH_ENV, MARKETPLACE_FEED_SIGNING_KEY: feedKey() },
      zimMedia: media,
      walletRelayTransport: media.transport(),
      jevFetch: typesafe,
      jevRelayFetch: typesafe,
      gifs: createFakeGifs(),
      mail: {
        composio: { client: composio.client, connector: createFakeMailConnector().connector },
        imap: null,
        agentMail,
      },
    });
    const app = t.app;
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const registered = await post("/api/wallet-relay/v1/instances", {
      publicUrl: "https://self.example",
      version: "1",
    });
    expect(registered.status).toBe(201);
    const { id, secret } = (await registered.json()) as { id: string; secret: string };
    const auth = { authorization: `Bearer ${id}.${secret}` };
    const services = (await (await app.request("/api/wallet-relay/v1/services", { headers: auth })).json()) as {
      services: { id: string }[];
      capabilities: { gifs: boolean };
    };
    expect(services.services.map((s) => s.id).sort()).toEqual([...WALLET_SERVICES].sort());
    expect(services.capabilities.gifs).toBe(true);
    const craft = await app.request("/api/wallet-relay/v1/craft/unlock", {
      method: "POST",
      headers: { ...auth, "x-talos-org": "0193eeee-0000-4000-8000-00000000c0c0" },
    });
    expect(craft.status).toBe(200);
    expect(((await craft.json()) as { key: string }).key).toBe(OVH_ENV.DOUG_CRAFT_RELAY_KEY);

    // Every other relay is mounted: each answers its own way, never the 404 of a server that doesn't run it.
    expect(
      (await post("/api/agent-mail-relay/v1/instances", { publicUrl: "https://self.example", version: "1" })).status,
    ).toBe(201);
    expect((await post("/api/composio-relay/v1/instances", {})).status).toBe(201);
    expect((await post("/api/push-relay/v1/instances", {})).status).toBe(201);
    expect((await post("/api/jev-relay/v1/redeem", {})).status).toBe(400);
    expect((await app.request("/api/marketplace-feed/v1/feed")).status).toBe(200);
  }, 60_000);

  test("a self-hosted server runs none of them", async () => {
    t = await createTestServer();
    const app = t.app;
    for (const [method, path] of [
      ["POST", "/api/wallet-relay/v1/instances"],
      ["POST", "/api/agent-mail-relay/v1/instances"],
      ["POST", "/api/composio-relay/v1/instances"],
      ["POST", "/api/push-relay/v1/instances"],
      ["POST", "/api/jev-relay/v1/redeem"],
      ["GET", "/api/marketplace-feed/v1/feed"],
    ] as const) {
      const res = await app.request(path, {
        method,
        ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
      });
      expect([path, res.status]).toEqual([path, 404]);
    }
  }, 30_000);
});

// ─── Docker on a VPS: docker-compose.yml and the installer ─────────────────────

describe("the Docker install on a VPS (docker-compose.yml, packages/setup, install.sh)", () => {
  /** The .env the setup writes on a first run for this machine only. */
  const firstRun = () => ({ ...secretEntries(null), ...wayIn(null, "local", null).entries });

  test("the image runs in production, with the wallet off by default", () => {
    expect(text("Dockerfile")).toMatch(/^ENV NODE_ENV=production\b/m);
    for (const file of [
      "docker-compose.yml",
      "deploy/swas/compose.cliente.yml",
      "deploy/coolify/docker-compose.yaml",
    ]) {
      const app = Object.values(compose(file).services).find((s) => "NODE_ENV" in environmentOf(s));
      expect([file, app ? environmentOf(app).NODE_ENV : "production"]).toEqual([file, "production"]);
    }
  });

  test("the setup's first .env gives WhatsApp, the meeting bot, Firecrawl Local and the default relays", () => {
    const dotenv = firstRun();
    expect(Object.keys(dotenv).sort()).toEqual(["PUBLIC_URL", "SERVICES_SECRET", "TALOS_SECRET"]);
    const { compose: c } = assertDockerParity("docker-compose.yml", "talos", dotenv);
    expect(c.services.talos?.image).toBe(`\${TALOS_IMAGE:-\${DOUGBOT_IMAGE:-${IMAGE}}}`);
    // The optional services are pulled from DougBot's own images, the same ones the setup puts back in a .env.
    expect(c.services.backup?.image).toBe(
      `\${TALOS_BACKUP_IMAGE:-\${DOUGBOT_BACKUP_IMAGE:-${SERVICE_IMAGES.DOUGBOT_BACKUP_IMAGE}}}`,
    );
    // A fresh .env names no image, so nothing of it is rewritten on the next run.
    expect(
      ownImageEntries(
        Object.entries(dotenv)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(""),
      ),
    ).toEqual({});
  });

  test("the Kiri override turns on dedicated agent computers and exposes only Kiri's socket", () => {
    const override = compose("deploy/kiri/docker-compose.yml").services.talos;
    expect(environmentOf(override).MACHINE_PROVISIONING).toBe("${MACHINE_PROVISIONING:-kiri}");
    expect(environmentOf(override).KIRI_AGENT_IMAGE).toBe("${KIRI_AGENT_IMAGE:-ghcr.io/personed/talos-computer:edge}");
    expect(environmentOf(override).KIRI_COMPUTER_MEMORY_MB).toBe("${KIRI_COMPUTER_MEMORY_MB:-512}");
    expect(environmentOf(override).KIRI_COMPUTER_CPU).toBe("${KIRI_COMPUTER_CPU:-0.75}");
    expect(environmentOf(override).KIRI_SOCKET).toBe("/run/kiri/docker.sock");
    expect(text(".dockerignore")).toContain("!deploy/kiri/docker-compose.yml");
    expect(override?.volumes).toEqual(["${KIRI_SOCKET:-/run/kiri/docker.sock}:/run/kiri/docker.sock"]);
    expect(override?.group_add).toHaveLength(1);
    const updater = compose("deploy/kiri/docker-compose.yml").services.updater;
    expect(environmentOf(updater).UPDATER_COMPUTER_IMAGE).toBe(
      "${KIRI_AGENT_IMAGE:-ghcr.io/personed/talos-computer:edge}",
    );
    expect(updater?.volumes).toEqual(["${KIRI_SOCKET:-/run/kiri/docker.sock}:/run/kiri/docker.sock"]);
    // The base install never forwards KIRI_AGENT_IMAGE to the updater: without this overlay there is no Kiri socket
    // for such a pull, and one leftover variable must not hold every server update back. The overlay alone opts in.
    const baseUpdater = environmentOf(compose("docker-compose.yml").services.updater);
    expect(baseUpdater).not.toHaveProperty("UPDATER_COMPUTER_IMAGE");
    expect(baseUpdater.AUTO_UPDATE_KIRI_COMPOSE_URL).toBe("${AUTO_UPDATE_KIRI_COMPOSE_URL:-}");
    expect(text("Dockerfile")).toContain("tigervnc-standalone-server");
    expect(text("Dockerfile")).toContain("xfce4-session");
    for (const pkg of ["python3-gi", "python3-xlib", "xdotool", "scrot", "at-spi2-core"]) {
      expect(text("Dockerfile")).toContain(pkg);
    }
    const config = loadConfig({
      ...secretEntries(null),
      DATABASE_URL: "sqlite:////tmp/talos.db",
      MACHINE_PROVISIONING: "kiri",
      PUBLIC_URL: "https://talos.example",
    });
    expect(config.MACHINE_PROVISIONING).toBe("kiri");
    expect(config.KIRI_SOCKET).toBe("/run/kiri/docker.sock");
    expect(config.KIRI_COMPUTER_MEMORY_MB).toBe(512);
    expect(config.KIRI_COMPUTER_CPU).toBe(0.75);
  });

  test("neither the installer nor the setup turns a relay, Firecrawl Local or production off", () => {
    const installer = text("install.sh");
    const setupSource = ["lib.ts", "cli.ts"].map((file) => text(`packages/setup/src/${file}`)).join("\n");
    for (const source of [installer, setupSource]) {
      expect(source).not.toMatch(/\b(AGENT_MAIL|WALLET|COMPOSIO|PUSH)_RELAY_URL\s*[:=]\s*["']?off/);
      expect(source).not.toMatch(/\bMARKETPLACE_FEED_URL\s*[:=]\s*["']?off/);
      expect(source).not.toMatch(/\bFIRECRAWL_LOCAL\s*[:=]\s*["']?off/);
      expect(source).not.toMatch(/\bNODE_ENV\s*[:=]\s*["']?(development|test)/);
    }
    // The installer runs the setup its own server serves (`/install/setup.js`, built from this package).
    expect(installer).toMatch(/^\s*INSTALL_URL=https:\/\/talos\.app\/install$/m);
    expect(installer).toContain('fetch "$INSTALL_URL/setup.js"');
    expect(text("Dockerfile")).toMatch(
      /bun build packages\/setup\/src\/index\.ts .*--outfile apps\/web\/dist\/install\/setup\.js/,
    );
  });
});

// ─── SWAS: the managed clients ─────────────────────────────────────────────

describe("SWAS, the clients the team runs (deploy/swas)", () => {
  const SWAS = "deploy/swas/compose.cliente.yml";

  /** A client's .env as `doug-cliente` fills `cliente.env.example`. */
  const clientEnv = () => {
    const fill: Record<string, string> = {
      __CODIGO__: "064",
      __IMAGEM__: IMAGE,
      __UID__: "1000000064",
      __REDE__: "10.64.64",
      __PUBLIC_URL__: "https://cliente.example.com",
      __AGENTES_SECRET__: randomBytes(48).toString("base64"),
      __OWNER_CLAIM_SHA256__: "a".repeat(64),
      __CHAVE_DA_CASA__: "",
      __TETO_DA_CASA__: "",
      __SERVICES_SECRET__: randomBytes(24).toString("hex"),
      __PORTA__: "4164",
    };
    const filled = text("deploy/swas/cliente.env.example").replace(/__[A-Z0-9_]+__/g, (p) => fill[p] ?? p);
    expect(filled).not.toMatch(/__[A-Z0-9_]+__/);
    return Object.fromEntries(envEntries(filled));
  };

  test("the client's .env keeps production and leaves the default relays and Firecrawl Local on", () => {
    const example = text("deploy/swas/cliente.env.example");
    expect(example).toMatch(/^NODE_ENV=production$/m);
    expect(example).not.toMatch(/^[A-Z_]*_RELAY_URL=off/m);
    expect(example).not.toMatch(/^MARKETPLACE_FEED_URL=off/m);
    expect(example).not.toMatch(/^FIRECRAWL_LOCAL=off/m);
  });

  test("the same services as docker-compose.yml, each one capped and with its log rotated", () => {
    const dotenv = clientEnv();
    const { compose: c } = assertDockerParity(SWAS, "agentes", dotenv);
    expect(Object.keys(c.services).sort()).toEqual(["agentes", "meeting-bot", "meeting-egress", "whatsapp"].sort());
    for (const [name, service] of Object.entries(c.services)) {
      expect([name, service.logging?.options?.["max-size"]]).toEqual([name, "10m"]);
      expect([name, Boolean(service.mem_limit && service.cpus !== undefined)]).toEqual([name, true]);
    }
    // The meeting bot's network is the client's own and has no way out.
    expect(c.networks?.["meeting-media"]).toMatchObject({ internal: true });
    expect(c.networks?.["meeting-media"]?.name).toContain(`\${DOUG_CLIENT_CODE}`);
    // The logs' anchor is defined once and used by the others (`logging: *logs`).
    const raw = text(SWAS);
    expect((raw.match(/logging: \*logs/g) ?? []).length).toBe(Object.keys(c.services).length - 1);
  });
});

// ─── Coolify ─────────────────────────────────────────────────────────────

describe("Coolify (deploy/coolify/docker-compose.yaml)", () => {
  test("the same services as docker-compose.yml, wired with Coolify's own secrets", () => {
    // What Coolify fills from its magic variables.
    const coolify = {
      SERVICE_URL_AGENTES: "https://talos.coolify.example",
      SERVICE_HEX_64_SERVICESSECRET: randomBytes(32).toString("hex"),
      SERVICE_HEX_64_AGENTESSECRET: randomBytes(32).toString("hex"),
    };
    const { config, compose: c } = assertDockerParity("deploy/coolify/docker-compose.yaml", "agentes", coolify);
    expect(config.PUBLIC_URL).toBe(coolify.SERVICE_URL_AGENTES);
    for (const name of ["whatsapp", "meeting-egress", "meeting-bot"])
      expect([name, Boolean(c.services[name])]).toEqual([name, true]);
  });
});

// ─── the desktop app on a Mac ──────────────────────────────────────────────

/** The desktop app's modules, loaded as its own tests load them (its tsconfig, not this package's, types them). */
async function desktop() {
  const main = join(ROOT, "apps/desktop/electron/main");
  const paths = (await import(join(main, "paths.ts"))) as {
    configurePaths(
      next: { home: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv; resources: string } | null,
    ): void;
  };
  const server = (await import(join(main, "local-server.ts"))) as {
    launchEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  };
  return { paths, server };
}

/** The server a desktop app starts: `launchEnv`'s environment, then native mode's settings in its folder. */
async function desktopServer(platform: NodeJS.Platform, source: NodeJS.ProcessEnv, programs: string[]) {
  const resources = tempDir("app");
  const bin = join(resources, "bin");
  mkdirSync(bin);
  for (const name of programs) writeFileSync(join(bin, name), "");
  const { paths, server } = await desktop();
  paths.configurePaths({ home: tempDir("home"), platform, env: {}, resources });
  try {
    const env = server.launchEnv(source);
    const launched = { ...env };
    // The app's runner binary is the server's Bun (`BUN_BE_BUN=1`), from the app's `bin/`, on its copy's entry.
    await nativeEnv(tempDir("data"), env, {
      platform,
      execPath: join(bin, platform === "win32" ? "agentes-runner.exe" : "agentes-runner"),
      argv1: join(tempDir("copy"), "server", "native.js"),
    });
    return { bin, launched, env, config: loadConfig(env) };
  } finally {
    paths.configurePaths(null);
  }
}

describe("the desktop app's server on a Mac (native.ts + launchEnv)", () => {
  test("production with the default relays, Firecrawl Local, the app's programs named and Homebrew on the PATH", async () => {
    const { bin, launched, env, config } = await desktopServer(
      "darwin",
      { PATH: "/usr/bin:/bin", HOME: "/Users/ana", DOUGBOT_SECRET: "the-app-s-own", ANTHROPIC_API_KEY: "sk-leak" },
      ["agentes-runner", "agent-browser", "firecrawl-local", "ffmpeg"],
    );
    expect(launched.PATH?.split(":").slice(0, 3)).toEqual([bin, "/opt/homebrew/bin", "/usr/local/bin"]);
    expect(launched.SERVER_BROWSER_BIN).toBe(join(bin, "agent-browser"));
    expect(launched.FIRECRAWL_LOCAL_BIN).toBe(join(bin, "firecrawl-local"));
    expect(launched.ANTHROPIC_API_KEY).toBeUndefined();
    expect(launched.DOUGBOT_SECRET).toBeUndefined();
    expect(config.NODE_ENV).toBe("production");
    expect(config.HOST).toBe("127.0.0.1");
    expect(relaysOn(config)).toEqual(DEFAULT_RELAYS);
    expect(config.FIRECRAWL_LOCAL).toBe("on");
    // ffmpeg, which the app doesn't name, is found beside the server's own program.
    expect(env.FFMPEG_PATH).toBe(join(bin, "ffmpeg"));
    expect(config.SERVER_BROWSER_BIN).toBe(join(bin, "agent-browser"));
    // No Evolution gateway on a computer: WhatsApp goes through Meta's Cloud API.
    expect(config.WHATSAPP_GATEWAY_URL).toBeUndefined();
  });

  test("finds the Mac's Chrome, Edge, Brave or Chromium, and Homebrew's or the app's ffmpeg", () => {
    const app = (bundle: string) => `/Applications/${bundle}.app/Contents/MacOS/${bundle}`;
    for (const bundle of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) {
      const found = findChromeExecutable({
        platform: "darwin",
        env: {},
        homeDir: "/Users/ana",
        exists: (file) => file === app(bundle),
        which: () => null,
      });
      expect(found).toBe(app(bundle));
    }
    const none = { platform: "darwin" as const, env: {}, which: () => null, execPath: "/x/bun", argv1: undefined };
    expect(findFfmpeg({ ...none, exists: (file) => file === "/opt/homebrew/bin/ffmpeg" })).toBe(
      "/opt/homebrew/bin/ffmpeg",
    );
    expect(findFfmpeg({ ...none, exists: (file) => file === "/usr/local/bin/ffmpeg" })).toBe("/usr/local/bin/ffmpeg");
    const bundled = "/Applications/DougBot.app/Contents/Resources/bin";
    expect(
      findFfmpeg({ ...none, execPath: `${bundled}/agentes-runner`, exists: (file) => file === `${bundled}/ffmpeg` }),
    ).toBe(`${bundled}/ffmpeg`);
  });

  test("WhatsApp is on with no Evolution gateway: Meta's Cloud API is the way in", async () => {
    t = await createTestServer();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const overview = (await (await owner(`/api/app/organizations/${orgId}/whatsapp`)).json()) as {
      on: boolean;
      qr: boolean;
    };
    expect(overview).toMatchObject({ on: true, qr: false });
  }, 30_000);
});

// ─── the desktop app on Windows ──────────────────────────────────────────

describe("the desktop app's server on Windows (native.ts + launchEnv)", () => {
  const base = {
    NODE_ENV: "production",
    DATABASE_URL: "sqlite:///C:/Users/ana/.agentes/talos.db",
    TALOS_SECRET: SECRET,
    PUBLIC_URL: "http://127.0.0.1:4310",
  };

  test("its paths are Windows paths: drive letters and network shares are taken", () => {
    const paths = {
      FILES_DIR: "C:\\Users\\ana\\.agentes\\files",
      SERVER_BROWSER_BIN: "C:\\Program Files\\DougBot\\resources\\bin\\agent-browser.exe",
      SERVER_BROWSER_DIR: "C:\\Users\\ana\\AppData\\Local\\Temp\\dougbot-browser",
      FIRECRAWL_LOCAL_BIN: "C:\\Program Files\\DougBot\\resources\\bin\\firecrawl-local.exe",
      FIRECRAWL_CHROME_PATH: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      FFMPEG_PATH: "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
    };
    expect(loadConfig({ ...base, ...paths })).toMatchObject(paths);
    const shares = Object.fromEntries(Object.keys(paths).map((key) => [key, `\\\\nas\\dougbot\\${key.toLowerCase()}`]));
    expect(loadConfig({ ...base, ...shares })).toMatchObject(shares);
    expect(() => loadConfig({ ...base, FILES_DIR: "relative\\files" })).toThrow("FILES_DIR");
  });

  test("production with the default relays, Firecrawl Local and the browser's profiles in Windows' own temporary folder", async () => {
    const { launched, config } = await desktopServer(
      "win32",
      { Path: "C:\\Windows\\system32", SystemRoot: "C:\\Windows", DOUGBOT_SECRET: "the-app-s-own" },
      ["agentes-runner.exe", "agent-browser.exe"],
    );
    expect(launched.SERVER_BROWSER_DIR).toBe(join(tmpdir(), "dougbot-browser"));
    expect(launched.SystemRoot).toBe("C:\\Windows");
    expect(launched.DOUGBOT_SECRET).toBeUndefined();
    expect(config.NODE_ENV).toBe("production");
    expect(relaysOn(config)).toEqual(DEFAULT_RELAYS);
    expect(config.FIRECRAWL_LOCAL).toBe("on");
  });

  test("native mode on Windows: Firecrawl Local on, the browser in Windows' temp, `.exe` programs beside the server", () => {
    const bin = "C:\\Program Files\\DougBot\\resources\\bin";
    const files = [`${bin}\\agent-browser.exe`, `${bin}\\firecrawl-local.exe`, `${bin}\\ffmpeg.exe`];
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };
    nativeSidecars(env, {
      platform: "win32",
      execPath: `${bin}\\agentes-runner.exe`,
      argv1: "C:\\Users\\ana\\.agentes\\app\\1\\server\\native.js",
      exists: (file) => files.includes(file),
      tmp: "C:\\Users\\ana\\AppData\\Local\\Temp",
    });
    expect(env).toMatchObject({
      Path: `${bin};C:\\Windows`,
      FIRECRAWL_LOCAL: "on",
      SERVER_BROWSER_DIR: "C:\\Users\\ana\\AppData\\Local\\Temp\\dougbot-browser",
      SERVER_BROWSER_BIN: `${bin}\\agent-browser.exe`,
      FIRECRAWL_LOCAL_BIN: `${bin}\\firecrawl-local.exe`,
      FFMPEG_PATH: `${bin}\\ffmpeg.exe`,
    });
    expect(loadConfig({ ...base, ...env })).toMatchObject({ FIRECRAWL_LOCAL: "on", FFMPEG_PATH: `${bin}\\ffmpeg.exe` });
  });

  test("the Doug's browser gets Windows' own folders inside its own, and none of the server's secrets", () => {
    const dir = "C:\\Users\\ana\\AppData\\Local\\Temp\\dougbot-browser";
    const env = agentBrowserEnv({
      dir,
      sockets: `${dir}\\sockets`,
      chrome: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      platform: "win32",
      env: {
        Path: "C:\\Windows\\system32",
        SystemRoot: "C:\\Windows",
        windir: "C:\\Windows",
        ComSpec: "C:\\Windows\\system32\\cmd.exe",
        PATHEXT: ".COM;.EXE",
        DOUGBOT_SECRET: "must-not-leak",
        DATABASE_URL: "postgres://secret@db/x",
        ANTHROPIC_API_KEY: "sk-leak",
        USERPROFILE: "C:\\Users\\ana",
      },
    });
    const home = win32.join(dir, "home");
    expect(env).toMatchObject({
      PATH: "C:\\Windows\\system32",
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: win32.join(home, "AppData", "Local"),
      APPDATA: win32.join(home, "AppData", "Roaming"),
      TEMP: win32.join(dir, "temp"),
      TMP: win32.join(dir, "temp"),
      SYSTEMROOT: "C:\\Windows",
      WINDIR: "C:\\Windows",
    });
    expect(JSON.stringify(env)).not.toMatch(/must-not-leak|secret@db|sk-leak|C:\\\\Users\\\\ana"/);
  });

  test("finds Windows' Chrome, Edge or Brave, ffmpeg.exe and firecrawl-local.exe", () => {
    const env = {
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local",
      PROGRAMDATA: "C:\\ProgramData",
    };
    for (const exe of [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    ]) {
      expect(findChromeExecutable({ platform: "win32", env, exists: (file) => file === exe, which: () => null })).toBe(
        exe,
      );
    }
    const bin = "C:\\Program Files\\DougBot\\resources\\bin";
    const sources = { platform: "win32" as const, execPath: `${bin}\\agentes-runner.exe`, argv1: undefined };
    expect(
      findFfmpeg({ ...sources, env: {}, which: () => null, exists: (file) => file === `${bin}\\ffmpeg.exe` }),
    ).toBe(`${bin}\\ffmpeg.exe`);
    expect(
      findFfmpeg({
        ...sources,
        execPath: "C:\\bun\\bun.exe",
        env,
        which: () => null,
        exists: (file) => file === "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
      }),
    ).toBe("C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe");
    expect(
      findFirecrawlLocal(undefined, {
        ...sources,
        homeDir: "C:\\Users\\ana",
        which: () => null,
        exists: (file) => file === `${bin}\\firecrawl-local.exe`,
      }),
    ).toBe(`${bin}\\firecrawl-local.exe`);
  });
});

// ─── the terminal's native package ────────────────────────────────────────

describe("the terminal's native package (native.ts + scripts/native-package.ts)", () => {
  test("production, Firecrawl Local and the default relays on; the package's bin/ first and searched", async () => {
    const pkg = tempDir("pkg");
    mkdirSync(join(pkg, "bin"));
    for (const name of ["agent-browser", "firecrawl-local", "ffmpeg"]) writeFileSync(join(pkg, "bin", name), "");
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const { publicUrl } = await nativeEnv(tempDir("data"), env, {
      platform: "linux",
      execPath: join(pkg, "runtime", "bun"),
      argv1: join(pkg, "server", "native.js"),
    });
    const config = loadConfig(env);
    expect(config).toMatchObject({ NODE_ENV: "production", HOST: "127.0.0.1", FIRECRAWL_LOCAL: "on" });
    expect(config.PUBLIC_URL).toBe(publicUrl);
    expect(config.DATABASE_URL.startsWith("sqlite:///")).toBe(true);
    expect(relaysOn(config)).toEqual(DEFAULT_RELAYS);
    expect(env.PATH?.split(":")[0]).toBe(join(pkg, "bin"));
    expect(config.SERVER_BROWSER_BIN).toBe(join(pkg, "bin", "agent-browser"));
    expect(config.FIRECRAWL_LOCAL_BIN).toBe(join(pkg, "bin", "firecrawl-local"));
    expect(config.FFMPEG_PATH).toBe(join(pkg, "bin", "ffmpeg"));
    // The launcher puts the same folder first for anything the server starts.
    expect(LAUNCHER).toContain('PATH="$here:$PATH"');
    // The finders reach the same programs from the package's own Bun.
    const sources = { platform: "linux" as const, execPath: join(pkg, "runtime", "bun"), argv1: undefined };
    expect(findAgentBrowser(undefined, { ...sources, which: () => null })).toBe(join(pkg, "bin", "agent-browser"));
    expect(findFirecrawlLocal(undefined, { ...sources, which: () => null, homeDir: pkg })).toBe(
      join(pkg, "bin", "firecrawl-local"),
    );
    expect(findFfmpeg({ ...sources, env: {}, which: () => null })).toBe(join(pkg, "bin", "ffmpeg"));
  });

  test("Firecrawl Local on with no program stays off cleanly, with a line in the log", async () => {
    const lines: string[] = [];
    const log = { info: (message: string) => lines.push(message), warn: (message: string) => lines.push(message) };
    const missing = join(tempDir("none"), "firecrawl-local");
    expect(existsSync(missing)).toBe(false);
    const local = await startFirecrawlLocal(
      { FIRECRAWL_LOCAL: "on", FIRECRAWL_LOCAL_BIN: missing, FIRECRAWL_LOCAL_PORT: 0, FIRECRAWL_LOCAL_CLOUD: "off" },
      log,
    );
    expect(local).toBeNull();
    expect(lines).toEqual(["firecrawl local off: firecrawl-local not found"]);
  });

  test("Chrome on Linux from the PATH, then the distributions' places", () => {
    for (const name of ["google-chrome", "chromium", "microsoft-edge", "brave-browser"]) {
      const found = findChromeExecutable({
        platform: "linux",
        env: {},
        exists: () => false,
        which: (n) => (n === name ? `/usr/bin/${name}` : null),
      });
      expect(found).toBe(`/usr/bin/${name}`);
    }
    expect(
      findChromeExecutable({ platform: "linux", env: {}, exists: (f) => f === "/usr/bin/chromium", which: () => null }),
    ).toBe("/usr/bin/chromium");
  });
});

// ─── the phone app ───────────────────────────────────────────────────────

describe("the phone app (apps/mobile): an agent's own mailbox", () => {
  const mobile = (file: string) => join(ROOT, "apps/mobile", file);

  test("its screens and routes exist and the agent's profile opens them", () => {
    for (const file of [
      "app/(app)/agent-mail/[id].tsx",
      "app/(app)/agent-mail-message/[id].tsx",
      "src/features/agents/AgentMailScreen.tsx",
      "src/features/agents/AgentMailMessageScreen.tsx",
    ])
      expect([file, existsSync(mobile(file))]).toEqual([file, true]);
    expect(readFileSync(mobile("app/(app)/agent-mail/[id].tsx"), "utf8")).toContain("<AgentMailScreen");
    expect(readFileSync(mobile("app/(app)/agent-mail-message/[id].tsx"), "utf8")).toContain("<AgentMailMessageScreen");
    const profile = readFileSync(mobile("src/features/agents/AgentProfileScreen.tsx"), "utf8");
    expect(profile).toMatch(/import \{[^}]*\bopenAgentMail\b[^}]*\} from "\.\/AgentMailScreen"/);
    expect(profile).toContain("openAgentMail(id)");
  });

  test("every word its screens read exists in English and Portuguese", async () => {
    type Tree = { [key: string]: string | Tree };
    const load = async (file: string, name: string) =>
      ((await import(mobile(file))) as Record<string, Tree>)[name] ?? {};
    const phone = {
      en: {
        ...(await load("src/i18n/keys.en.ts", "mobileEn")),
        ...(await load("src/features/i18n/keys.en.ts", "featureKeysEn")),
      },
      pt: {
        ...(await load("src/i18n/keys.pt-BR.ts", "mobilePtBR")),
        ...(await load("src/features/i18n/keys.pt-BR.ts", "featureKeysPtBR")),
      },
    };
    const at = (tree: Tree, key: string): unknown =>
      key.split(".").reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], tree);
    const lookup = (lang: "en" | "pt", key: string) =>
      key.startsWith("mobile.")
        ? at(phone[lang], key.slice("mobile.".length))
        : at((lang === "en" ? en : ptBR) as Tree, key);
    // A word read with a count is i18next's plural pair.
    const word = (lang: "en" | "pt", key: string) =>
      typeof lookup(lang, key) === "string" ||
      [`${key}_one`, `${key}_other`].every((k) => typeof lookup(lang, k) === "string")
        ? "word"
        : undefined;
    const keys = new Set(
      ["src/features/agents/AgentMailScreen.tsx", "src/features/agents/AgentMailMessageScreen.tsx"].flatMap((file) =>
        [...readFileSync(mobile(file), "utf8").matchAll(/\bt\(\s*["'`]([A-Za-z][\w-]*(?:\.[\w-]+)+)["'`]/g)].map(
          (m) => m[1] ?? "",
        ),
      ),
    );
    expect(keys.size).toBeGreaterThan(10);
    const missing = [...keys].filter(
      (key) => typeof word("en", key) !== "string" || typeof word("pt", key) !== "string",
    );
    expect(missing).toEqual([]);
  });
});

// ─── what a server's own always wins over ──────────────────────────────────

describe("precedence: what a server or a workspace has of its own always wins over DougBot's relay", () => {
  const base = {
    NODE_ENV: "production",
    DATABASE_URL: "sqlite:////var/lib/talos/talos.db",
    TALOS_SECRET: SECRET,
    PUBLIC_URL: "https://self.example",
  };

  test("its own agent mail domain and Worker, and its own wallet service", () => {
    expect(agentMailModeOf(loadConfig(base))).toBe("relay");
    expect(
      agentMailModeOf(loadConfig({ ...base, AGENT_MAIL_DOMAIN: "mail.self.test", AGENT_MAIL_SECRET: "m".repeat(40) })),
    ).toBe("direct");
    // Even with the relay named outright.
    const both = loadConfig({
      ...base,
      AGENT_MAIL_DOMAIN: "mail.self.test",
      AGENT_MAIL_SECRET: "m".repeat(40),
      AGENT_MAIL_RELAY_URL: "https://talos.app/api/agent-mail-relay/v1",
      ZIM_MEDIA_URL: "https://wallet.self.test",
      ZIM_MEDIA_SECRET: "w".repeat(32),
      WALLET_RELAY_URL: "https://relay.example/api/wallet-relay/v1",
    });
    expect(agentMailModeOf(both)).toBe("direct");
    expect(walletModeOf(loadConfig(base))).toBe("off");
    expect(walletModeOf(both)).toBe("direct");
    // And a Composio key of its own over the connector relay.
    expect(composioRelayOn(loadConfig(base))).toBe(true);
    expect(composioRelayOn(loadConfig({ ...base, COMPOSIO_API_KEY: "ck_self" }))).toBe(false);
  });

  test("its own GIPHY key (the environment's or the one saved in Settings) over the relay's GIFs", async () => {
    const relayed = createFakeGifs();
    const rendition = { url: "https://media0.giphy.com/media/mine1/200w.gif", width: "200", height: "113", size: "9" };
    const giphy = (async () =>
      Response.json({
        data: [
          {
            type: "gif",
            id: "mine1",
            title: "Mine",
            rating: "g",
            images: {
              fixed_width: rendition,
              fixed_width_still: rendition,
              downsized: rendition,
              downsized_still: rendition,
            },
          },
        ],
        pagination: { total_count: 1, count: 1, offset: 0 },
        meta: { status: 200 },
      })) as unknown as typeof fetch;
    const page = (key: string | null) =>
      createKeyedGifs({ key: () => key, fetch: giphy, fallback: relayed }).search({
        query: "party",
        rating: "g",
        limit: 5,
        offset: 0,
      });
    expect((await page("own-key")).gifs.map((g) => g.id)).toEqual(["mine1"]);
    expect((await page(null)).gifs[0]?.id).not.toBe("mine1");
  });

  test("a workspace's Gemini key, then LIVE_VOICE_GEMINI_KEY, over Gemini Live through the relay", async () => {
    f = await setup();
    const fx = f;
    let relayAsked = 0;
    // No socket is opened here: only who pays is read.
    const open: OpenHouseSocket = () => {
      throw new Error("no socket in this test");
    };
    const relay: NonNullable<GeminiVoiceDeps["relay"]> = {
      served: async () => true,
      ready: async () => {
        relayAsked++;
        return "ready";
      },
      open,
    };
    const deps = (apiKey: string | null): LiveVoiceDeps => ({
      db: fx.db,
      pubsub: fx.pubsub,
      keyWrapper: fx.keyWrapper,
      keyWrappers: [fx.keyWrapper],
      gemini: { apiKey, open, relay },
    });
    expect((await geminiKey(deps(null), fx.org.id)).paidBy).toBe("wallet");
    expect(await geminiKey(deps("house-gemini"), fx.org.id)).toMatchObject({ paidBy: "platform", key: "house-gemini" });
    await createCredential(
      fx.db,
      fx.keyWrapper,
      fx.owner.id,
      fx.org.id,
      { provider: "gemini", label: "Gemini", apiKey: "AIza-workspace-own" },
      { fetch: (async () => Response.json({ models: [] })) as unknown as typeof fetch },
    );
    const before = relayAsked;
    expect(await geminiKey(deps(null), fx.org.id)).toMatchObject({ paidBy: "own", key: "AIza-workspace-own" });
    expect(await geminiKey(deps("house-gemini"), fx.org.id)).toMatchObject({ paidBy: "own" });
    expect(relayAsked).toBe(before);
  });

  test("the owner's own phone line over the house line through the relay", async () => {
    f = await setup();
    const fx = f;
    const asked: string[] = [];
    const relay: PhoneRelay = {
      url: "https://relay.example/api/wallet-relay/v1",
      served: async () => true,
      ready: async () => "ready",
      request: async (_orgId, path) => {
        asked.push(path);
        return Response.json({ from: "+15555550100", engines: ["gpt-live"], capabilities: ["recording"] });
      },
    };
    const own = (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.pathname.endsWith("/line"))
        return Response.json({ from: "+5511999990000", engines: ["gpt-live"], capabilities: ["end"] });
      return new Response("?", { status: 404 });
    }) as typeof fetch;
    const d: PhoneDeps = {
      db: fx.db,
      pubsub: fx.pubsub,
      keyWrapper: fx.keyWrapper,
      keyWrappers: [fx.keyWrapper],
      publicUrl: "https://self.example",
      houseLine: null,
      relay,
      fetch: own,
    };
    expect(await phoneLineView(d, fx.owner.id, fx.org.id)).toMatchObject({ source: "house", hasHouseLine: true });
    await savePhoneLine(d, fx.owner.id, fx.org.id, {
      url: "https://calls.mine.test",
      token: "own-line-token-0123456789",
    });
    asked.length = 0;
    const view = await phoneLineView(d, fx.owner.id, fx.org.id);
    expect(view).toMatchObject({ source: "owner", fromNumber: "+5511999990000" });
    // The relay isn't even asked about its line.
    expect(asked).toEqual([]);
  });

  test("PHONE_SERVICE_URL, the server's own house line, over the house line through the relay", async () => {
    f = await setup({ rightHand: true });
    const fx = f;
    const asked: string[] = [];
    const relay: PhoneRelay = {
      url: "https://relay.example/api/wallet-relay/v1",
      served: async () => true,
      ready: async () => "ready",
      request: async (_orgId, path) => {
        asked.push(path);
        return Response.json({ from: "+15555550100", engines: ["gpt-live"], capabilities: ["recording"] });
      },
    };
    const houseAsked: string[] = [];
    const house = (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.origin !== "https://calls.self.test") return new Response("?", { status: 404 });
      houseAsked.push(url.pathname);
      if (url.pathname === "/line")
        return Response.json({ from: "+5511977770000", engines: ["gpt-live"], capabilities: ["end"] });
      if (url.pathname === "/call") return Response.json({ sid: "CA-own-house", from: "+5511977770000" });
      return new Response("?", { status: 404 });
    }) as typeof fetch;
    const d: PhoneDeps = {
      db: fx.db,
      pubsub: fx.pubsub,
      keyWrapper: fx.keyWrapper,
      keyWrappers: [fx.keyWrapper],
      publicUrl: "https://self.example",
      houseLine: { url: "https://calls.self.test", token: "house-own-token-0123456789" },
      relay,
      fetch: house,
      // The server's own wallet service (the house line's GPT-Live is paid in its credits).
      media: createFakeZimMedia({ credits: 10_000 }),
      charges: null,
    };
    const view = await phoneLineView(d, fx.owner.id, fx.org.id);
    expect(view).toMatchObject({ source: "house", hasHouseLine: true, fromNumber: "+5511977770000" });
    // The call goes out on the server's own house line, never through the relay.
    const placed = await requestPhoneCall(d, fx.owner.id, fx.org.id, {
      target: "other",
      to: "+5511999990101",
      about: "oi",
    });
    const [row] = await fx.db.select().from(schema.phoneCalls).where(eq(schema.phoneCalls.id, placed.call.id));
    expect(row).toMatchObject({ providerCallId: "CA-own-house", relayEventSeq: null });
    expect(houseAsked).toContain("/call");
    expect(asked).toEqual([]);
  });

  test("INCEPTION_API_KEY or NAVIGATOR_OPENROUTER_KEY over the navigator through the relay", async () => {
    f = await setup();
    const fx = f;
    const gateway = (keys: { navigatorKey?: string; navigatorInceptionKey?: string }) =>
      createModelGateway({
        db: fx.db,
        keyWrappers: [fx.keyWrapper],
        platformCredentials: noPlatformCredentials,
        providers: { openrouter: fx.provider, anthropic: fx.provider },
        navigatorKey: keys.navigatorKey ?? null,
        navigatorInceptionKey: keys.navigatorInceptionKey ?? null,
        navigatorRelay: {
          ready: async () => true,
          baseURL: (orgId) => `https://relay.example/api/wallet-relay/v1/ai/navigator/${orgId}`,
          key: async () => "inst-id.inst-secret",
          models: async () => ["mercury-3"],
        },
      });
    expect(await gateway({}).navigatorSource(fx.org.id)).toBe("wallet");
    expect(await gateway({ navigatorKey: "sk-or-server" }).navigatorSource(fx.org.id)).toBe("server");
    expect(await gateway({ navigatorInceptionKey: "inception-server" }).navigatorSource(fx.org.id)).toBe("server");
  });
});
