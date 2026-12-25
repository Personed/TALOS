import { createECDH } from "node:crypto";
import { type Config, configSchema, envVars } from "./schema";

export {
  type ConnectorOAuthApp,
  composioAuthConfigs,
  connectorOAuthApps,
  GOOGLE_BUNDLES,
  type GoogleBundle,
  githubAppConfig,
  mcpCallerIdentity,
  parseGoogleBundles,
} from "./connectors";
export {
  type Config,
  type EnvVarDefinition,
  type EnvVarName,
  envVars,
  TALOS_EXTENSION_ID,
  TALOS_STORE_EXTENSION_ID,
} from "./schema";

/**
 * TALOS's own servers: their legal pages are their own, and their mail goes out from them. `talos.app` is this
 * instance's; the `agentes.chat` hosts stay for a server still on the project this one comes from, whose mail keeps
 * that domain.
 */
const OFFICIAL_HOSTS = new Set([
  "talos.app",
  "app.talos.app",
  "www.talos.app",
  "agentes.chat",
  "app.agentes.chat",
  "www.agentes.chat",
]);

/** The domain an official host's mail goes out from: its own, so talos.app sends as talos.app. */
const mailDomainOf = (hostname: string) => {
  const parts = hostname.split(".");
  return parts.length > 2 && parts[0] === "www" ? parts.slice(1).join(".") : hostname.replace(/^app\./, "");
};

/**
 * TALOS: the name a person reads as the sender. This package imports no other of the workspace, so it holds the
 * name as text; `BRAND_NAME` in `@talos/i18n/brand` is the one to change, and a test keeps the two equal
 * (`apps/server/test/brand.test.ts`).
 */
export const BRAND_NAME = "TALOS";

/** Whether a VAPID public key (an uncompressed P-256 point) belongs to this private key (`d`), both base64url. */
function vapidPairMatches(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey.replace(/=+$/, ""), "base64url"));
    return ecdh.getPublicKey().equals(Buffer.from(publicKey.replace(/=+$/, ""), "base64url"));
  } catch {
    return false;
  }
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Parses and validates configuration from environment variables.
 * Throws `ConfigError` listing every problem at once, so a self-hoster can fix
 * their `.env` in a single pass.
 */
const warnedLegacyEnv = new Set<string>();

/** Names the legacy variable once, never its value: several of these variables are secrets. */
function warnLegacyEnv(legacy: string, canonical: string) {
  if (warnedLegacyEnv.has(legacy)) return;
  warnedLegacyEnv.add(legacy);
  console.warn(`[talos] ${legacy} is deprecated; use ${canonical} instead.`);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty strings as unset so `FOO=` in a .env file falls back to the default.
  const raw = Object.fromEntries(Object.keys(envVars).map((key) => [key, env[key] === "" ? undefined : env[key]]));
  const legacyValue = (key: string) => (env[key] === "" ? undefined : env[key]);
  // TALOS_* wins when both names are present. The DougBot names stay readable for existing installations during the
  // rebrand; the warning names the variable only, so a secret's value never reaches the log.
  const legacySecret = legacyValue("DOUGBOT_SECRET");
  if (legacySecret !== undefined) {
    warnLegacyEnv("DOUGBOT_SECRET", "TALOS_SECRET");
    raw.TALOS_SECRET ??= legacySecret;
  }
  const legacyImage = legacyValue("DOUGBOT_IMAGE");
  if (legacyImage !== undefined) {
    warnLegacyEnv("DOUGBOT_IMAGE", "TALOS_IMAGE");
    raw.TALOS_IMAGE ??= legacyImage;
  }
  // The master secret's TALOS name, or the one an older install's .env has: one value, read as both.
  if (raw.TALOS_SECRET && raw.AGENTES_SECRET && raw.TALOS_SECRET !== raw.AGENTES_SECRET) {
    throw new ConfigError([
      "TALOS_SECRET and AGENTES_SECRET are both set, to different values: keep the one this server has always used and remove the other",
    ]);
  }
  raw.TALOS_SECRET ??= raw.AGENTES_SECRET;
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const key = String(issue.path[0]);
        const missing = raw[key] === undefined;
        return missing ? `${key} is required` : `${key}: ${issue.message}`;
      }),
    );
  }
  const config: Config = { ...result.data, AGENTES_SECRET: result.data.TALOS_SECRET };
  if (config.REMOTE_SANDBOX === "e2b" && !config.E2B_API_KEY) {
    throw new ConfigError(["REMOTE_SANDBOX=e2b needs E2B_API_KEY"]);
  }
  if (config.REMOTE_SANDBOX === "e2b" && config.MACHINE_PROVISIONING === "server") {
    throw new ConfigError([
      "REMOTE_SANDBOX=e2b can't be set with MACHINE_PROVISIONING=server: user code must not run on this server's host",
    ]);
  }
  if (config.REMOTE_SANDBOX === "e2b" && config.HOST_COMPUTER_TOKEN) {
    throw new ConfigError([
      "REMOTE_SANDBOX=e2b can't be set with HOST_COMPUTER_TOKEN: user code must not run on this server's host",
    ]);
  }
  // An old .env can still name a public default. Never register there or fall back to a relay from local media.
  if (config.TALOS_MEDIA_DIR && config.ZIM_MEDIA_URL) {
    throw new ConfigError(["TALOS_MEDIA_DIR and ZIM_MEDIA_URL cannot be used together"]);
  }
  if (config.WALLET_RELAY_URL !== "off") {
    const host = new URL(config.WALLET_RELAY_URL).hostname.replace(/\.$/, "");
    if (config.TALOS_MEDIA_DIR || host === "talos.app" || host === "dougbot.app") config.WALLET_RELAY_URL = "off";
  }
  // A test reads no Marketplace catalog off the internet.
  if (raw.MARKETPLACE_FEED_URL === undefined && config.NODE_ENV !== "production") config.MARKETPLACE_FEED_URL = "off";
  if (Boolean(config.TALOS_ADMIN_EMAIL) !== Boolean(config.TALOS_ADMIN_PASSWORD)) {
    throw new ConfigError(["TALOS_ADMIN_EMAIL and TALOS_ADMIN_PASSWORD go together: set both or neither"]);
  }
  if (config.HOST_COMPUTER_TOKEN && config.ALLOW_SIGNUP) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with ALLOW_SIGNUP=true: this server's computer runs agents on the machine itself, so people join only by invitation",
    ]);
  }
  // Its requests are read only through the operator API: without it every workspace would wait forever.
  if (config.MACHINE_PROVISIONING === "external" && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["MACHINE_PROVISIONING=external needs OPERATOR_API_TOKEN"]);
  }
  // The screen's text leaves only through the operator API's review door: without it nobody could read it.
  if (config.SESSION_SCREENING && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["SESSION_SCREENING needs OPERATOR_API_TOKEN"]);
  }
  // The listener exists only with the full token: alone, the read-only one would open nothing, in silence.
  if (config.OPERATOR_API_READ_TOKEN && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["OPERATOR_API_READ_TOKEN needs OPERATOR_API_TOKEN"]);
  }
  // Equal, the token that should only read would hold every operator power.
  if (config.OPERATOR_API_READ_TOKEN && config.OPERATOR_API_READ_TOKEN === config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["OPERATOR_API_READ_TOKEN must differ from OPERATOR_API_TOKEN"]);
  }
  if (
    (config.MACHINE_PROVISIONING === "server" || config.MACHINE_PROVISIONING === "kiri") &&
    config.HOST_COMPUTER_TOKEN
  ) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with MACHINE_PROVISIONING=server or kiri: this server already starts the workspace's agent computers",
    ]);
  }
  if (config.MACHINE_PROVISIONING === "docker") {
    if (!config.DOCKER_ENROLLMENT_SHA256)
      throw new ConfigError(["MACHINE_PROVISIONING=docker needs DOCKER_ENROLLMENT_SHA256"]);
    if (config.HOST_COMPUTER_TOKEN || config.ALLOW_SIGNUP || config.REMOTE_SANDBOX !== "off") {
      throw new ConfigError([
        "Dedicated Docker computers require private sign-up, no HOST_COMPUTER_TOKEN and REMOTE_SANDBOX=off",
      ]);
    }
    const hashes = config.DOCKER_ENROLLMENT_SHA256.split(",");
    if (new Set(hashes).size !== hashes.length)
      throw new ConfigError(["Every Docker computer needs a distinct enrollment code"]);
  }
  if (config.MACHINE_PROVISIONING === "external" && config.HOST_COMPUTER_TOKEN) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with MACHINE_PROVISIONING=external: every workspace gets its own computer, and no other computer joins it",
    ]);
  }
  if (Boolean(config.APPROVAL_PORTAL_URL) !== Boolean(config.APPROVAL_PORTAL_TOKEN)) {
    throw new ConfigError(["APPROVAL_PORTAL_URL and APPROVAL_PORTAL_TOKEN go together: set both or neither"]);
  }
  const backup = [
    config.BACKUP_GOOGLE_DRIVE_FOLDER_ID,
    config.BACKUP_GOOGLE_DRIVE_CLIENT_ID,
    config.BACKUP_GOOGLE_DRIVE_CLIENT_SECRET,
    config.BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN,
  ].filter(Boolean).length;
  if (backup !== 0 && backup !== 4) {
    throw new ConfigError([
      "BACKUP_GOOGLE_DRIVE_FOLDER_ID, _CLIENT_ID, _CLIENT_SECRET and _REFRESH_TOKEN go together: set all four or none",
    ]);
  }
  if (Boolean(config.ZIM_MEDIA_URL) !== Boolean(config.ZIM_MEDIA_SECRET)) {
    throw new ConfigError(["ZIM_MEDIA_URL and ZIM_MEDIA_SECRET go together: set both or neither"]);
  }
  if (Boolean(config.PHONE_SERVICE_URL) !== Boolean(config.PHONE_SERVICE_SECRET)) {
    throw new ConfigError(["PHONE_SERVICE_URL and PHONE_SERVICE_SECRET go together: set both or neither"]);
  }
  if (Boolean(config.BILLING_URL) !== Boolean(config.BILLING_LINK_SECRET)) {
    throw new ConfigError(["BILLING_URL and BILLING_LINK_SECRET go together: set both or neither"]);
  }
  // Only the billing service lifts that hold, through the operator API: without them a new workspace would wait forever.
  if (config.BILLING_HOLD_NEW_WORKSPACES && !(config.BILLING_URL && config.OPERATOR_API_TOKEN)) {
    throw new ConfigError([
      "BILLING_HOLD_NEW_WORKSPACES=true needs BILLING_URL, BILLING_LINK_SECRET and OPERATOR_API_TOKEN",
    ]);
  }
  // With no slot left over, no agent run would ever start.
  if (config.OUTBOX_QUICK_SLOTS >= config.OUTBOX_MAX_IN_FLIGHT) {
    throw new ConfigError(["OUTBOX_QUICK_SLOTS must be below OUTBOX_MAX_IN_FLIGHT: agents' runs need the slots left"]);
  }
  if (
    config.OUTBOX_MAX_IN_FLIGHT_CEILING !== undefined &&
    config.OUTBOX_MAX_IN_FLIGHT_CEILING < config.OUTBOX_MAX_IN_FLIGHT
  ) {
    throw new ConfigError([
      "OUTBOX_MAX_IN_FLIGHT_CEILING can't be below OUTBOX_MAX_IN_FLIGHT, where the job slots start",
    ]);
  }
  // Half a pair means the bot check was meant to be on: it never runs quietly off.
  if (Boolean(config.TURNSTILE_SITE_KEY) !== Boolean(config.TURNSTILE_SECRET_KEY)) {
    throw new ConfigError(["TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY go together: set both, or neither"]);
  }
  // A key pair or nothing (ADR 0071): half a pair can't sign.
  if (Boolean(config.WEB_PUSH_VAPID_PUBLIC_KEY) !== Boolean(config.WEB_PUSH_VAPID_PRIVATE_KEY)) {
    throw new ConfigError([
      "WEB_PUSH_VAPID_PUBLIC_KEY and WEB_PUSH_VAPID_PRIVATE_KEY go together: set both or neither",
    ]);
  }
  // Halves of two pairs would get every push refused, with nothing at boot to say why.
  if (
    config.WEB_PUSH_VAPID_PUBLIC_KEY &&
    config.WEB_PUSH_VAPID_PRIVATE_KEY &&
    !vapidPairMatches(config.WEB_PUSH_VAPID_PUBLIC_KEY, config.WEB_PUSH_VAPID_PRIVATE_KEY)
  ) {
    throw new ConfigError(["WEB_PUSH_VAPID_PUBLIC_KEY isn't the public half of WEB_PUSH_VAPID_PRIVATE_KEY"]);
  }
  const site = new URL(config.PUBLIC_URL);
  if (OFFICIAL_HOSTS.has(site.hostname)) {
    config.TERMS_URL ??= `${site.origin}/terms`;
    config.PRIVACY_URL ??= `${site.origin}/privacy`;
    config.EMAIL_FROM ??= `${BRAND_NAME} <ping@${mailDomainOf(site.hostname)}>`;
  }
  // TALOS ships its own Terms and Privacy Policy (`docs/legal/`, `/termos` and `/privacidade`). A server that names the
  // company running it (`LEGAL_COMPANY_NAME`) and sets no address of its own links them on the sign-in screen; one
  // that does neither keeps the sign-in screen as it was, with no legal links.
  if (config.LEGAL_COMPANY_NAME) {
    config.TERMS_URL ??= `${site.origin}/termos`;
    config.PRIVACY_URL ??= `${site.origin}/privacidade`;
  }
  return config;
}

/**
 * How this server gives agents their own mailboxes (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11):
 * `direct` with a domain and its Worker's secret of its own, which always win; else `relay` through DougBot's mail
 * relay, unless it is turned off or is this server itself; else `off`.
 */
export function agentMailModeOf(
  config: Pick<Config, "AGENT_MAIL_DOMAIN" | "AGENT_MAIL_SECRET" | "AGENT_MAIL_RELAY_URL" | "PUBLIC_URL">,
): "direct" | "relay" | "off" {
  if (config.AGENT_MAIL_DOMAIN && config.AGENT_MAIL_SECRET) return "direct";
  if (config.AGENT_MAIL_RELAY_URL === "off") return "off";
  try {
    return new URL(config.AGENT_MAIL_RELAY_URL).host !== new URL(config.PUBLIC_URL).host ? "relay" : "off";
  } catch {
    return "off";
  }
}

/**
 * Whether this server runs DougBot's mail relay for other installations: it needs a domain and a Worker of its own;
 * `auto` serves it where the wallet relay is served too, so DougBot's own site serves it with no setting of its own.
 */
export function agentMailRelayServing(
  config: Pick<Config, "AGENT_MAIL_RELAY_SERVE" | "AGENT_MAIL_DOMAIN" | "AGENT_MAIL_SECRET" | "WALLET_RELAY_SERVE">,
): boolean {
  if (config.AGENT_MAIL_RELAY_SERVE === "off" || !config.AGENT_MAIL_DOMAIN || !config.AGENT_MAIL_SECRET) return false;
  return config.AGENT_MAIL_RELAY_SERVE === "on" || config.WALLET_RELAY_SERVE === "on";
}

/** Returns a copy of the config safe to log: secret values are masked. */
export function redactConfig(config: Config): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => {
      const def = envVars[key as keyof typeof envVars] as { secret?: boolean };
      return [key, def.secret ? "********" : value];
    }),
  );
}

/**
 * Config for tests: fixed secret, no real database. Never use outside tests.
 * Lets `bun test` run with no `.env` present.
 */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "sqlite:////tmp/talos-test-config.db",
    TALOS_SECRET: "test-secret-".padEnd(48, "x"),
    PUBLIC_URL: "http://localhost:3000",
    ...overrides,
  });
}
