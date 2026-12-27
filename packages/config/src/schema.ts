import { isIP } from "node:net";
import { z } from "zod";
import { parseFirebaseServiceAccount, parsePemKey } from "./pem";

/**
 * Every environment variable TALOS reads is declared here, exactly once.
 *
 * This list is the single source of truth for:
 * - runtime validation (see `loadConfig`)
 * - `.env.example` (`bun run docs:env`)
 *
 * Adding a variable anywhere else is a bug (docs/adr/0004-configuration.md).
 */
export interface EnvVarDefinition {
  /** Zod schema that parses the raw string value. Include `.default()` for optional vars. */
  schema: z.ZodType;
  /** Shown in `.env.example`. Write it for a self-hoster, not for us. */
  description: string;
  /** Grouping used in `.env.example`. */
  section:
    | "Server"
    | "Database"
    | "Security"
    | "Sign-in"
    | "Agents"
    | "Connectors"
    | "Search"
    | "Chat"
    | "Storage"
    | "Sandbox"
    | "Email"
    | "Composio"
    | "Email for agents"
    | "Push"
    | "Operator"
    | "Usage report"
    | "Observability"
    | "Legal";
  /** Example value for docs. Never a real secret. */
  example?: string;
  /** Secret values are never logged and are masked in diagnostics. */
  secret?: boolean;
}

/** An absolute path on POSIX (`/…`) or Windows (`C:\…`, `C:/…`, `\\server\share\…`). */
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;

/** A Sentry DSN: `https://<public key>@<host>/<project id>`. */
const DSN = /^https?:\/\/[^@/\s]+@[^/\s]+\/(?:[^\s]*\/)?\d+$/;
const DSN_MESSAGE = "must be a DSN such as https://<key>@errors.example.com/1";

/** `host=secret` pairs: a bare lower-case host name, and a secret of 32 characters or more with no comma or space. */
const HOST_NAME = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*";
const HOST_SECRET = `${HOST_NAME}=[^\\s,]{32,}`;
const HOST_SECRETS = new RegExp(`^${HOST_SECRET}(?:,${HOST_SECRET})*$`);

/** Whether `value` is a web origin alone (http or https, host and port), the form a browser sends in `Origin`. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

/** Claude model ids accepted as defaults. Prices live in `@talos/providers` (`MODEL_CATALOG`). */
const modelId = z.string().regex(/^[a-z0-9][a-z0-9.-]*$/, "must be a model id such as claude-sonnet-5-5");

/** TALOS's own browser extension (apps/extension) loaded unpacked: the id the key in its manifest gives it. */
export const TALOS_EXTENSION_ID = "hildbhfekmjjhjfbhcjoofmmgnckbjnj";

/** The same extension installed from the Chrome Web Store, which gives it its own id (the store package has no key). */
export const TALOS_STORE_EXTENSION_ID = "faacnnilogpdgohkdemnppmmbfjnfkgf";

export const envVars = {
  NODE_ENV: {
    schema: z.enum(["development", "test", "production"]).default("development"),
    description: "Runtime mode. Use `production` for any real deployment.",
    section: "Server",
    example: "production",
  },
  HOST: {
    schema: z.string().default("0.0.0.0"),
    description: "Interface the HTTP server binds to.",
    section: "Server",
  },
  PORT: {
    schema: z.coerce.number().int().min(1).max(65535).default(3000),
    description: "Port the HTTP and WebSocket server listens on.",
    section: "Server",
  },
  PUBLIC_URL: {
    schema: z.url().default("http://localhost:3000"),
    description:
      "Public base URL of this instance, without a trailing slash. Used for sign-in callbacks, invitation links and the allowed browser origin.",
    section: "Server",
    example: "https://chat.example.com",
  },
  DOUG_COMPOSE_SERVICE: {
    schema: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "must be a compose service name, such as talos")
      .optional(),
    description:
      "The app's service name in the compose file that runs it, which the apps name in the command that makes a new-password link on a server with no email (`docker compose run --rm <service> password-link <email>`, ADR 0158). `docker-compose.yml` sets it. Unset (a compose file from before this, or no compose): the apps show the command under both names it has had, `talos` and `agentes`.",
    section: "Server",
  },
  EXTRA_TRUSTED_ORIGINS: {
    schema: z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim().replace(/\/+$/, ""))
          .filter(Boolean),
      )
      .pipe(
        z
          .array(
            z
              .string()
              .refine(isOrigin, "must be an http or https origin such as https://chat.example.com, with no path"),
          )
          .optional(),
      ),
    description:
      "Other origins this instance is opened at, comma-separated (`http://192.168.0.10:3000`, `https://agentes.tail1234.ts.net`). `PUBLIC_URL` is always trusted; these are too, for sign-in and for saving from those addresses (the sign-in origin check, the app's writes and its WebSockets). Each is http or https, host and port, with no path; a trailing slash is dropped. Unset (default): `PUBLIC_URL` only.",
    section: "Server",
    example: "http://192.168.0.10:3000,https://agentes.tail1234.ts.net",
  },
  BROWSER_EXTENSION_IDS: {
    schema: z
      .string()
      // TALOS's own extension: from the Chrome Web Store, and unpacked from apps/extension (its manifest's key).
      .default(`${TALOS_STORE_EXTENSION_ID},${TALOS_EXTENSION_ID}`)
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[a-p]{32}$/, "must be a Chrome extension id: 32 letters from a to p"))),
    description:
      "The TALOS browser extensions that may show this server's app in Chrome's side panel, comma-separated (their ids, from chrome://extensions or the Chrome Web Store), docs/adr/doug-0078-browser-extension.md. Only these may frame the app's pages (`frame-ancestors`); every other site still may not. In development any extension may. Default: TALOS's own extension, from the Chrome Web Store (faacnnilogpdgohkdemnppmmbfjnfkgf) and unpacked (hildbhfekmjjhjfbhcjoofmmgnckbjnj, the id the key in its manifest gives). A list replaces it: name them there too to keep them.",
    section: "Server",
    example: "abcdefghijklmnopabcdefghijklmnop",
  },
  LANDING_URL: {
    schema: z.url().optional(),
    description:
      "Public URL of the TALOS landing page (its own site), without a trailing slash. That origin may call the waiting lists, the product's and the partner program's (CORS on `/api/waitlist` and `/api/partners/waitlist` only), and the confirmation email links there. With the bot check on, a token its page makes on this host counts for these lists and nothing else. Unset: the product's list takes the email field of this server's own landing (`/empresas`; on TALOS's own servers only with `LANDING_PAGE`) and its link opens there; no partner list.",
    section: "Server",
    example: "https://talos.app",
  },
  APP_VERSION: {
    schema: z
      .string()
      .regex(/^[\w.+-]{1,64}$/, "must be a version such as 2026.10.31.4")
      .optional(),
    description:
      "This deploy's version: the release error reports are filed under, and `version` in `GET /api/instance` and `/api/health`. `deploy/deploy.sh` sets it in the image it deploys, from its second argument. Unset (default): the image's name from `DOUG_BUILT_AT` and `DOUG_COMMIT` (`2026.12.04-132086b`), else the server's own version.",
    section: "Server",
    example: "2026.10.31.4",
  },
  DOUG_COMMIT: {
    schema: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/, "must be a git commit")
      .optional(),
    description:
      "The commit of the official repository this image was built from. The Dockerfile sets it from its `DOUG_COMMIT` build argument; set it by hand only on an image built without it. The owner's update button compares it with the newest published image (docs/adr/doug-0063-update-from-the-app.md). Unset: this server doesn't know its version, and any published image with a commit is offered as newer.",
    section: "Server",
    example: "fd3e405a272758ed9d67a0b533b9da906cf3edfe",
  },
  DOUG_BUILT_AT: {
    schema: z.iso.datetime({ offset: true }).optional(),
    description:
      "When the commit this image was built from was made (ISO 8601). The Dockerfile sets it from its `DOUG_BUILT_AT` build argument, beside `DOUG_COMMIT`. TALOS's own site names it as the newest server's date in `GET /api/server/latest` (docs/adr/doug-0071-outdated-server-notice.md). Unset: no date.",
    section: "Server",
    example: "2026-11-27T12:00:00Z",
  },
  TALOS_IMAGE: {
    schema: z.string().optional(),
    description:
      "The image the compose file runs (`ghcr.io/personed/talos:edge` unset), which it also passes to the app with the rest of `.env`. A version tag, a digest or an image of this machine holds that version: the updater leaves it, and the notice of a newer server takes this line out in its command. An existing install's `DOUGBOT_IMAGE` is read when this is unset, with a deprecation warning that names the variable only.",
    section: "Server",
    example: "ghcr.io/personed/talos:2026.12.15",
  },
  SERVER_UPDATE_CHECK: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "Once a day, ask TALOS's site (`SERVER_UPDATE_URL`) which server version is the newest, and show this server's workspace owners and administrators a notice while this one is older, with the command that updates it (docs/adr/doug-0071-outdated-server-notice.md). The request carries only this server's commit, so the answer lists what changed since. `off`: no check and no notice. TALOS's own servers never check.",
    section: "Server",
  },
  SERVER_UPDATE_URL: {
    schema: z
      .url()
      .refine((u) => u.startsWith("https://"), "must be an https URL")
      .transform((u) => new URL(u).origin)
      .default("https://talos.app"),
    description:
      "The site `SERVER_UPDATE_CHECK` asks, at `/api/server/latest`. Default: TALOS's own. A fork that publishes its own server points it at a server of its own that answers the same.",
    section: "Server",
    example: "https://talos.app",
  },
  UPDATES: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "Look for a newer published image (`UPDATE_IMAGE`) every few hours and offer the installation's owner the update in the app, which the machine's updater (`deploy/update/doug-update.sh`) carries out (docs/adr/doug-0063-update-from-the-app.md). `off`: no check and no button. Only Docker installs with `FILES_DIR` have it; never on TALOS's own servers.",
    section: "Server",
  },
  UPDATE_IMAGE: {
    schema: z
      .string()
      .regex(/^[a-z0-9.-]+(:\d+)?\/[a-z0-9._/-]+:[\w.-]+$/, "must be an image such as ghcr.io/org/name:tag")
      .default("ghcr.io/personed/talos:edge"),
    description:
      "The published image `UPDATES` compares this server with, read from its registry without an account (a registry that hands out anonymous pull tokens at `/token`, as ghcr.io does). Set it to your own image when you run a modified version.",
    section: "Server",
    example: "ghcr.io/your-org/your-fork:latest",
  },
  TALOS_PREBUILT_URL: {
    schema: z.url().optional(),
    description:
      "URL of the verified linux-x64 tarball `scripts/vertra-build.sh` installs instead of compiling the server, gateway and web assets locally. Vertra Cloud's generated deploy branch sets it to the commit-pinned `vertra-latest` release asset built by GitHub Actions; leave unset in manual builds that intentionally compile locally.",
    section: "Server",
  },
  // Mirror: PUBLIC_SOURCE_URL in packages/client/src/lib/about.ts.
  SOURCE_URL: {
    schema: z.url().default("https://github.com/TALOSAPP/talos"),
    description:
      "Where people get this server's source code, shown as \"Source code\" on the About screen of every app (AGPL-3.0 section 13). Running a modified version: point it at your modified source. Default: TALOS's official repository (docs/adr/doug-0044-talos-official-repo.md).",
    section: "Server",
    example: "https://github.com/your-org/your-fork",
  },
  SOURCE_ARCHIVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      '`on` (the default): this server offers the source of the commit it was built from as a download at `/source/talos-source-<commit>.tar.gz`, and the About screen\'s "Source code" points at it instead of `SOURCE_URL` (AGPL-3.0 section 13, docs/adr/doug-0125-source-offer.md). Anyone who reaches the server can download it, without an account. `off` turns it off. Only an image built with the archive offers it (`.source-offer/commit.tar` and `DOUG_COMMIT`): with none, or one that does not match, the server says `SOURCE_URL` as before, and logs why.',
    section: "Server",
  },
  SOURCE_ARCHIVE_DIR: {
    schema: z.string().default("./source-offer"),
    description:
      "Where the source archive `SOURCE_ARCHIVE` serves is, with its `source-offer.json`. The Docker image sets it.",
    section: "Server",
  },
  IOS_TESTFLIGHT_URL: {
    schema: z.union([z.literal("off"), z.url()]).default("https://testflight.apple.com/join/AEMk4kub"),
    description:
      "The public TestFlight link of TALOS's iPhone app (docs/adr/doug-0055-plug-and-play-install.md): Settings › TALOS apps shows it with its code (the link's last part) and the steps to link the phone to this server, and the setup's last screen names it. Default: TALOS's own beta. `off` hides it, for a build of your own or once the App Store lists the app.",
    section: "Server",
  },
  ANDROID_APK_URL: {
    schema: z
      .union([z.literal("off"), z.url()])
      .default("https://pub-d5869872b1f7426ba9aacb30ed325b04.r2.dev/doug-android.apk"),
    description:
      "Where to download TALOS's Android app as an APK before Google Play lists it: Settings › TALOS apps and the public `/download` page offer it. Default: TALOS's own build. `off` hides it, for a build of your own or once Google Play lists the app.",
    section: "Server",
  },
  WEB_DIR: {
    schema: z.string().default("./public"),
    description:
      "Directory containing the built web app (single-page app). Served by this server when it exists; otherwise only the API runs.",
    section: "Server",
  },
  SHUTDOWN_DELAY_MS: {
    schema: z.coerce.number().int().min(0).max(5_000).default(0),
    description:
      "On SIGTERM, how long the server keeps serving while `/api/health` answers 503, before it stops taking requests. Behind a reverse proxy with an active health check (and a retry window), set it above the check's interval so the proxy stops sending requests here first and holds them for the next instance instead of failing them (2000 for a check every second). 0 (default): stop taking requests at once.",
    section: "Server",
  },
  OUTBOX_MAX_IN_FLIGHT: {
    schema: z.coerce.number().int().min(1).default(48),
    description:
      "How many jobs one server process runs at once besides its requests: agents' runs, routines, a message's routing, notifications, emails. Agents' runs spend most of their time waiting for their model or their computer, so this can be far above the number of CPUs. A job holds a database connection only while it reads or writes (`DATABASE_POOL_MAX`).",
    section: "Server",
  },
  OUTBOX_QUICK_SLOTS: {
    schema: z.coerce.number().int().min(0).default(12),
    description:
      "Of `OUTBOX_MAX_IN_FLIGHT`, the slots only quick jobs may take (a message's routing, notifications, push, emails, search indexing), so they never wait behind agents' runs and routines, which hold the rest at most. Must be below `OUTBOX_MAX_IN_FLIGHT`. 0: no slots of their own.",
    section: "Server",
  },
  OUTBOX_MAX_IN_FLIGHT_CEILING: {
    schema: z.coerce.number().int().min(1).optional(),
    description:
      "At most this many jobs at once in one process, however far the slots could grow. While jobs wait for a slot (a burst of routines, a busy hour), the slots double every 30 seconds from `OUTBOX_MAX_IN_FLIGHT`: agents' runs as far as half the process's memory holds them (about 4 MB each while they wait), quick jobs to 4 per database connection (`DATABASE_POOL_MAX`); they shrink back once nothing waits. Unset (default): only those limits. Set it to `OUTBOX_MAX_IN_FLIGHT` to keep the slots fixed. With the built-in database they never grow.",
    section: "Server",
  },
  SERVER_ROLE: {
    schema: z.enum(["all", "worker"]).default("all"),
    description:
      "What this process does. `all` (default): serves the app and its API, and runs jobs. `worker`: only runs jobs (agents' runs, routines, notifications, emails; pushes stay with the app, which knows who has it open), and answers nothing over HTTP but its health check (`/api/health` on `PORT`). When jobs keep waiting for a slot (the log says so), start one more process with `SERVER_ROLE=worker` and the same settings: jobs share out across every process on the database, each workspace taking its turn. Processes booting together take turns on the migrations; a worker may leave them to the app (`RUN_MIGRATIONS_ON_BOOT=false`).",
    section: "Server",
  },
  DATABASE_URL: {
    schema: z.string().regex(/^sqlite:\/\/\//, "must be sqlite:/// and an absolute database file"),
    description:
      "Embedded SQLite database file as `sqlite:///<absolute-file>`. Native mode (`agentes-server`, no Docker) sets it to the instance's `data/talos.db`; no database server or external daemon is required.",
    section: "Database",
    example: "sqlite:////var/lib/talos/data/talos.db",
    secret: true,
  },
  DATABASE_POOL_MAX: {
    schema: z.coerce.number().int().min(1).default(20),
    description:
      "Legacy sizing knob kept for configuration compatibility. SQLite storage uses one serialized embedded connection, so this value is ignored.",
    section: "Database",
  },
  RUN_MIGRATIONS_ON_BOOT: {
    schema: z.stringbool().default(true),
    description:
      "Apply pending database migrations when the server starts. Disable only if you run migrations as a separate deployment step.",
    section: "Database",
  },
  TALOS_SECRET: {
    schema: z.string().min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`"),
    description:
      "Master secret. Session signing and the key that encrypts stored provider credentials (API keys of model providers) derive from it. Generate with `openssl rand -base64 48`. **Changing it makes stored credentials unreadable.** Back it up. An existing install's `DOUGBOT_SECRET` or an older install's `AGENTES_SECRET` counts as this one; the fallback warning never logs its value.",
    section: "Security",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  AGENTES_SECRET: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "The master secret under the original project's name, read when `TALOS_SECRET` is unset, so an older install keeps its .env. The server reads both as one value: never set them to different ones.",
    section: "Security",
    secret: true,
  },
  TALOS_ADMIN_EMAIL: {
    schema: z.email().optional(),
    description:
      "Email of the installation administrator seeded once when the database has no users. Must be set together with `TALOS_ADMIN_PASSWORD`; after the first account exists these variables are ignored.",
    section: "Sign-in",
    example: "admin@example.com",
  },
  TALOS_ADMIN_PASSWORD: {
    schema: z.string().min(8).max(128).optional(),
    description:
      "Password of the installation administrator seeded once with `TALOS_ADMIN_EMAIL` when the database has no users. Keep it secret and change it after the first sign-in.",
    section: "Sign-in",
    secret: true,
  },
  ALLOW_SIGNUP: {
    schema: z.stringbool().default(false),
    description:
      "Forces sign-up open: anyone can create an account. When off (default), the first account is created only through the protected owner setup (`TALOS_ADMIN_*` or the owner link), and after it sign-up is by invitation only until the operator API's sign-up mode is set to open, live, with no restart (ADR 0078). Keep it off on a self-hosted instance reachable from the internet.",
    section: "Sign-in",
  },
  OWNER_CLAIM_SHA256: {
    schema: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "must be 64 hex characters (the SHA-256 of the owner link's token)")
      .optional(),
    description:
      "SHA-256 (hex) of the token in an owner link (`<PUBLIC_URL>/owner#claim=<token>`). While no account exists and `ALLOW_SIGNUP` is off, only that link, the boot-derived owner setup token, or `TALOS_ADMIN_*` creates the first account. Unset: the boot log prints the owner setup link derived from `TALOS_SECRET` until setup completes.",
    section: "Sign-in",
  },
  OWNER_KEY_SHA256: {
    schema: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "must be 64 hex characters (the SHA-256 of the owner key)")
      .optional(),
    description:
      "SHA-256 (hex) of the key the TALOS desktop app keeps when it runs this server on the same computer. Only that key creates the first account (the owner, with no password), and the app signs that owner in with it again whenever the session ends. Set by the desktop app.",
    section: "Sign-in",
  },
  TERMS_URL: {
    schema: z.url({ protocol: /^https?$/ }).optional(),
    description:
      "Your terms of service, linked on the sign-in and sign-up screens when `PRIVACY_URL` is set too, and where this server's /terms leads. Default when `LEGAL_COMPANY_NAME` is set: this server's own Terms, `/termos` (`docs/legal/`, the English at `/terms`). With neither, the sign-in screen links nothing.",
    section: "Sign-in",
    example: "https://example.com/terms",
  },
  PRIVACY_URL: {
    schema: z.url({ protocol: /^https?$/ }).optional(),
    description:
      "Your privacy policy, linked on the sign-in and sign-up screens together with `TERMS_URL`, and where this server's /privacy leads. Default when `LEGAL_COMPANY_NAME` is set: this server's own Privacy Policy, `/privacidade` (`docs/legal/`, the English at `/privacy`, with the Data Processing Addendum as an annex). With neither, the sign-in screen links nothing.",
    section: "Sign-in",
    example: "https://example.com/privacy",
  },
  TRUSTED_PROXIES: {
    schema: z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
    description:
      "Comma-separated IPs/CIDRs of your reverse proxies (load balancer, Cloudflare…). Used to find the real client IP for every rate limit. Leave empty if TALOS is reached directly.",
    section: "Sign-in",
    example: "10.0.0.0/8,172.16.0.0/12",
  },
  TURNSTILE_SITE_KEY: {
    schema: z.string().optional(),
    description:
      "For TALOS Cloud. Unset by default. Cloudflare Turnstile's site key. With `TURNSTILE_SECRET_KEY`, a bot check runs before email lookup, sign-in, sign-up, password reset, the code to ask to join and the waiting lists. The widget's hostnames in Cloudflare hold `PUBLIC_URL`'s host, and `LANDING_URL`'s when it is set. Unset: no check, and no page loads anything from Cloudflare.",
    section: "Sign-in",
  },
  TURNSTILE_SECRET_KEY: {
    schema: z.string().optional(),
    description:
      "For TALOS Cloud. Unset by default. Cloudflare Turnstile's secret key, which this server uses to check each answer with Cloudflare. A token counts only for the form it was made for, on `PUBLIC_URL`'s host. One made on `LANDING_URL`'s host counts only for the waiting lists. Set both keys or neither. A secret Cloudflare refuses stops the server at boot.",
    section: "Sign-in",
    secret: true,
  },
  GOOGLE_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Enables “Sign in with Google” when set together with `GOOGLE_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/auth/callback/google`.",
    section: "Sign-in",
  },
  GOOGLE_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "OAuth client secret for Google sign-in.",
    section: "Sign-in",
    secret: true,
  },
  GOOGLE_RELAY_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://talos.app"),
    description:
      "“Continue with Google” with no Google client of your own (docs/adr/doug-0061-google-relay.md): a server without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, whose `PUBLIC_URL` is https, sends Google sign-in through TALOS's site, which holds the Google client and hands back only who signed in. TALOS's site then learns which Google account signs in to which server address, and keeps it a few minutes at most. Default: `https://talos.app`. `off` turns it off; a Google client of your own always takes its place.",
    section: "Sign-in",
  },
  GOOGLE_RELAY_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Runs the Google sign-in relay at `/api/google-relay` for other servers (docs/adr/doug-0061-google-relay.md), with this server's `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: TALOS's own site only. The Google client needs `{PUBLIC_URL}/api/google-relay/callback` among its redirect URIs. `on` without a Google client serves nothing.",
    section: "Sign-in",
  },
  GITHUB_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Enables “Sign in with GitHub” when set together with `GITHUB_CLIENT_SECRET`. Callback URL: `{PUBLIC_URL}/api/auth/callback/github`.",
    section: "Sign-in",
  },
  GITHUB_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "OAuth client secret for GitHub sign-in.",
    section: "Sign-in",
    secret: true,
  },
  APPLE_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Services ID for “Sign in with Apple” (e.g. `app.talos.signin`). Enabled when set together with `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY`. Return URL: `{PUBLIC_URL}/api/auth/callback/apple`. Someone who hides their address behind Apple gets email from this server only once `EMAIL_FROM`'s domain is registered in Apple Developer › Sign in with Apple for Email Communication, with SPF and DKIM passing: until then they get no code to delete their account, nor any other email.",
    section: "Sign-in",
  },
  APPLE_TEAM_ID: {
    schema: z.string().optional(),
    description:
      "Apple Developer team id (10 characters) for Sign in with Apple and, with `APPLE_APP_BUNDLE_ID`, for links that open the iOS app.",
    section: "Sign-in",
  },
  APPLE_KEY_ID: {
    schema: z.string().optional(),
    description: "Key id of the Sign in with Apple private key.",
    section: "Sign-in",
  },
  APPLE_PRIVATE_KEY: {
    schema: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return value;
        try {
          return parsePemKey(value);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    description:
      "Sign in with Apple private key (.p8): PEM, PEM with `\\n`, or base64 of the PEM file. The server signs Apple's client secret with it at boot (valid 150 days: restart at least that often).",
    section: "Sign-in",
    secret: true,
  },
  APPLE_APP_BUNDLE_ID: {
    schema: z.string().optional(),
    description:
      "Bundle id of the iOS app (e.g. `app.talos`), so it can sign in with Apple natively. With `APPLE_TEAM_ID`, links to this server's pages the app has a screen for (conversations, messages, threads, agents, tasks, routines, approvals, the inbox, settings; invitations and password resets) open the app: `/.well-known/apple-app-site-association`, also at `/apple-app-site-association`. Comma-separated for several builds (e.g. `app.talos,app.talos.preview`): all get the links, the first signs in with Apple. The app must be built with this server's host in its Associated Domains (`EXPO_PUBLIC_API_URL`).",
    section: "Sign-in",
  },
  ANDROID_APP_PACKAGE: {
    schema: z.string().optional(),
    description:
      "Package of the Android app (e.g. `app.talos`). With `ANDROID_APP_CERT_SHA256`, links to this server's pages the app has a screen for open the app, as on iOS (`/.well-known/assetlinks.json`). Comma-separated for several builds (e.g. `app.talos,app.talos.preview`). The app must be built with this server's host (`EXPO_PUBLIC_API_URL`).",
    section: "Sign-in",
  },
  ANDROID_APP_CERT_SHA256: {
    schema: z.string().optional(),
    description:
      "SHA-256 fingerprints of the Android app's signing certificates (`AA:BB:…`), comma-separated: Google Play's app signing key (Play Console › Test and release › App integrity › App signing), and the upload key's for builds installed outside Play.",
    section: "Sign-in",
  },
  AGENT_DEFAULT_MODEL: {
    schema: modelId.default("claude-sonnet-5-5"),
    description:
      "Unused: new agents start on Automático (`auto`, each run picks the model and effort), whatever this says. Still checked when set; to be removed.",
    section: "Agents",
  },
  ALLOW_AGENT_CREATION: {
    schema: z.stringbool().default(true),
    description:
      "Whether people may create agents. Off: only each workspace's built-in right hand stays active \u2014 creating an agent (or bringing an archived one back) is refused for everyone, owners included, and at boot every other active agent is archived. For a single-agent installation whose operator wants exactly the right hand.",
    section: "Agents",
  },
  REMOTE_SANDBOX: {
    schema: z.enum(["off", "e2b"]).default("off"),
    description:
      "Run an agent's commands in a short-lived E2B sandbox when it has no connected computer. Each tool call starts a fresh environment; files do not persist between calls.",
    section: "Agents",
  },
  E2B_API_KEY: {
    schema: z.string().trim().min(1).optional(),
    description: "E2B API key. Required when `REMOTE_SANDBOX=e2b`; never sent to agents or clients.",
    section: "Agents",
    secret: true,
  },
  E2B_TEMPLATE: {
    schema: z.string().trim().min(1).default("base"),
    description: "E2B template used for short-lived remote sandboxes.",
    section: "Agents",
  },
  E2B_SANDBOX_TIMEOUT_SECONDS: {
    schema: z.coerce.number().int().min(30).max(900).default(120),
    description: "Maximum lifetime of an E2B sandbox in seconds, including the fallback self-destruct.",
    section: "Agents",
  },
  ROUTER_ENABLED: {
    schema: z.stringbool().default(true),
    description:
      "Let the router pick which agents (at most 4) answer messages that mention nobody. Off = agents answer only when @mentioned.",
    section: "Agents",
  },
  ROUTER_MODEL: {
    schema: modelId.default("claude-haiku-5-5"),
    description:
      "Small model the router uses on a Claude key when Jev doesn't decide. An OpenAI key uses `OPENAI_CHEAP_MODEL`, other providers their catalog's routing pick. Any model in the catalog. An organization can override it in its settings.",
    section: "Agents",
  },
  ROUTER_STRATEGY: {
    schema: z.enum(["jev", "llm"]).optional(),
    description:
      "How the router starts: `jev` (TypeSafe Jev, with the server's Jev key from `TYPESAFE_API_KEY` or Settings › AI accounts) or `llm` (skips Jev). When a step can't decide, the next one does: a small model on the organization's keys, then, on a self-hosted server, the author's own plan, then simple rules. Default: `jev` when a Jev key is set.",
    section: "Agents",
  },
  TYPESAFE_API_KEY: {
    schema: z.string().optional(),
    description:
      "Your TypeSafe key for Jev (https://console.typesafe.ai/keys), optional. Jev picks who answers messages nobody @mentioned, keeps memory tidy and finds what agents look for on their screens. An OpenRouter key (sk-or-…) works too: the same Jev, called and billed through OpenRouter. The installation's owner can also add one in Settings › AI accounts. This variable wins over that one. Never sent to a browser. Calls are billed to the key's account.",
    section: "Agents",
    secret: true,
  },
  JEV_TIMEOUT_MS: {
    schema: z.coerce.number().int().min(200).max(30_000).default(2000),
    description:
      "Timeout for each Jev call: picking who answers and its judgments (memory, stops, hand-offs, the tools a turn loads). Screen judgments wait at least 6 s. After it, the next step decides, as without Jev.",
    section: "Agents",
  },
  JEV_VISION_MODEL: {
    schema: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
      .default("jev-preview"),
    description:
      "Jev model for judgments over images (an agent finding a target on a screenshot of its browser or desktop). Needs a release that takes images.",
    section: "Agents",
  },
  JEV_RELAY_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://talos.app"),
    description:
      "Jev's courtesy week (docs/adr/doug-0105-jev-courtesy-relay.md): a server with no Jev key of its own may use TALOS's Jev for 7 days, once per TALOS account, while its owner connects their own. Started by the owner in Settings › AI accounts; during the week, the messages Jev reads go through TALOS's site to TypeSafe (nothing is stored there but a count). Default: `https://talos.app`. `off` hides the offer; a key of your own always takes its place.",
    section: "Agents",
  },
  JEV_RELAY_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Runs the Jev relay at `/api/jev-relay/v1` and its consent page for other installations' courtesy week (docs/adr/doug-0105-jev-courtesy-relay.md), with this server's own Jev key: TALOS's own site only. `on` without a Jev key serves nothing.",
    section: "Agents",
  },
  SERVER_BROWSER: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "The Doug's browser on this server (docs/adr/doug-0062-doug-server-browser.md): a headless Chrome driven by `agent-browser` in this process, for the Doug's `web_task` when it has no place on the workspace's computer. Chrome reaches only public addresses, through a proxy in this process. On when `agent-browser` and a Chrome are found (the image ships both); `off` turns it off.",
    section: "Agents",
  },
  SERVER_BROWSER_BIN: {
    schema: z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional(),
    description:
      "Where `agent-browser` is on this server (POSIX or Windows absolute path). Unset: a `bin/` beside the running program, `/usr/local/bin/agent-browser`, then `agent-browser` on the PATH.",
    section: "Agents",
  },
  SERVER_BROWSER_DIR: {
    schema: z.string().regex(ABSOLUTE_PATH, "must be an absolute path").default("/tmp/talos-browser"),
    description:
      "Where the server's browser keeps each Doug browser's profile (its cookies and sign-ins): one per person who asked it, one shared per workspace. Under `/tmp` they go with the container; a volume keeps them. On Windows native installs, defaults to `dougbot-browser` under the OS temp folder.",
    section: "Agents",
  },
  FFMPEG_PATH: {
    schema: z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional(),
    description:
      "Absolute path to `ffmpeg` (POSIX or Windows) for video previews, audio durations, animated agent pictures and WhatsApp media prep. Unset: `ffmpeg` on the PATH, a `bin/` beside the running program, Homebrew (`/opt/homebrew/bin/ffmpeg`, `/usr/local/bin/ffmpeg`) on macOS, or standard install folders on Windows.",
    section: "Server",
  },
  STORYBOARD_PREVIEWS: {
    schema: z.stringbool().default(false),
    description:
      "Enable asynchronous storyboard previews. Requires Linux, prlimit and FFmpeg with drawtext and libx264.",
    section: "Server",
  },
  SERVER_BROWSER_SESSIONS: {
    schema: z.coerce.number().int().min(1).max(32).default(3),
    description:
      "Most Chromes the server's browser keeps open at once (about 300 MB each): past it, the one used longest ago closes. Each also closes after 10 idle minutes.",
    section: "Agents",
  },
  NAVIGATOR_OPENROUTER_KEY: {
    schema: z.string().optional(),
    description:
      "OpenRouter key (sk-or-…) for the Doug's navigator, optional (docs/adr/doug-0062-doug-server-browser.md): the fast model that plans `web_task`'s steps, while Jev finds each target and checks it. Its calls are billed to the Doug's budget like its own. Unset: a workspace's own OpenRouter key, else no `web_task`. Never sent to a browser.",
    section: "Agents",
    secret: true,
  },
  INCEPTION_API_KEY: {
    schema: z.string().optional(),
    description:
      "Inception key for Mercury, optional (docs/adr/doug-0062-doug-server-browser.md, addendum 2026-12-09): the navigator's first model, with no thinking, before NAVIGATOR_MODELS. Where this server reaches Doug Wallet itself, each call is paid by the workspace's wallet. Never sent to a browser.",
    section: "Agents",
    secret: true,
  },
  NAVIGATOR_MODELS: {
    schema: z
      .string()
      .regex(
        /^[a-z0-9~][\w.:~-]*\/[\w.:~-]+(,[a-z0-9~][\w.:~-]*\/[\w.:~-]+)*$/,
        "must be OpenRouter model ids, comma separated",
      )
      .default("inception/mercury-2.5,openai/gpt-oss-120b"),
    description:
      "OpenRouter models for the Doug's navigator, fastest first: when one can't answer (no provider serves it now, an outage) the next one does.",
    section: "Agents",
  },
  OPENAI_CHEAP_MODEL: {
    schema: modelId.default("gpt-6-luna"),
    description:
      "Small OpenAI model for the organization's own calls on an OpenAI key: picking who answers when Jev doesn't, summaries, reflection.",
    section: "Agents",
  },
  ROUTER_MIN_SCORE: {
    schema: z.coerce.number().min(0).max(1).default(0.5),
    description: "Minimum router score (0–1) for an agent to answer a message without mentions.",
    section: "Agents",
  },
  ROUTER_MENTION_THRESHOLD: {
    schema: z.coerce.number().min(0).max(1).default(0.6),
    description:
      "When an agent @mentions another, minimum probability (0–1) that the message plainly asks that agent to do something for it to answer. A mention is credit or a reference unless it asks: agents ask each other with ask_agent and tell_agent.",
    section: "Agents",
  },
  READ_CACHE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "The hottest API reads kept in memory per person and workspace (`apps/server/src/http/read-cache.ts`, docs/adr/doug-0139-http-read-cache-and-precompressed-delivery.md). `on` (default) serves them from memory until a write or an event changes them; `off` answers every read from the database, the switch to use if a screen shows something old.",
    section: "Server",
  },
  QUICK_ACK: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Opt-in opening line before an agent's first reply on a work request (`quick_ack`, docs/adr/doug-0037-conversation-pace.md, docs/adr/doug-0098-agent-communication-policy.md). `off` (default): agents start work directly without a stock confirmation or extra judge call; `on` enables it.",
    section: "Agents",
  },
  STATUS_JUDGE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Opt-in judge calls (`agent_status` and `status_fits`, ADR 0084, docs/adr/doug-0098-agent-communication-policy.md) that pick an agent's status line at the start of a run and recheck custom `set_status` lines mid-run. `off` (default): status lines come deterministically from tasks, missions, routines, tool activity and `set_status` with zero judge calls; `on` enables the judge.",
    section: "Agents",
  },
  CONDUCT_JUDGES: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "End-of-turn and question conduct judgments (`follow_through` conduct verdicts, `held_reply`, `holdUntried`, and `ask_check` findable/none, docs/adr/doug-0098-agent-communication-policy.md). `on` (default) keeps them active while evaluated; `off` disables conduct nudges while keeping every safety gate active (secret-in-chat guards, gated actions, purchase checks, run policy).",
    section: "Agents",
  },
  AGENT_MAX_OUTPUT_TOKENS: {
    schema: z.coerce.number().int().min(256).max(128_000).default(16_000),
    description: "Upper bound on tokens an agent may generate in one reply.",
    section: "Agents",
  },
  AGENT_MAX_TOOL_TURNS: {
    schema: z.coerce.number().int().min(1).max(200).default(200),
    description:
      "Maximum model calls in one agent run (each tool round trip is one, browser and desktop steps included). A backstop for runaway runs: a run that goes in circles stops long before it. Near it the agent wraps up, and a conversation run ends with Continuar.",
    section: "Agents",
  },
  AGENT_WORKSPACES_DIR: {
    schema: z
      .string()
      .regex(/^(\/|[A-Za-z]:[\\/]|\\\\)/, "must be an absolute path")
      .optional(),
    description:
      "Absolute path for agents' private, persistent workspaces. Unset: `/app/data/workspaces`, or alongside `FILES_DIR` when that is configured (the desktop server sets its own files folder).",
    section: "Agents",
    example: "/app/data/workspaces",
  },
  AGENT_WORKSPACE_MAX_MB: {
    schema: z.coerce.number().int().min(1).max(1_000_000).default(50),
    description: "Maximum persistent workspace files per agent, in MiB. Defaults to 50 MiB.",
    section: "Agents",
  },
  AGENT_WORK_MAX_PER_ORG: {
    schema: z.coerce.number().int().min(1).max(1000).default(10),
    description:
      "How many background works (long tasks agents moved out of a conversation) may run at once in one workspace. Past it a new one waits in line and starts by itself when one ends. Each agent runs at most 3 at once.",
    section: "Agents",
  },
  AGENT_CONTEXT_MESSAGES: {
    schema: z.coerce.number().int().min(1).max(500).default(30),
    description: "How many recent channel (or thread) messages are included in an agent's context.",
    section: "Agents",
  },
  AGENT_MAX_HOPS: {
    schema: z.coerce.number().int().min(1).max(500).default(100),
    description:
      "Depth backstop: the most agent replies in a row along one chain without a person. The per-stretch limit (50 runs agents start on their own since a person last acted) stops them long before; reaching this means some path lost its stretch.",
    section: "Agents",
  },
  PLATFORM_ANTHROPIC_API_KEY: {
    schema: z.string().optional(),
    description:
      "The server's own Claude API key. Workspaces without a key of their own can use it (the setup's key step offers it beside the providers), and the router uses its small model when a workspace has no key with one. Usage is still recorded per organization.",
    section: "Agents",
    secret: true,
  },
  PLATFORM_AI_USD_PER_MONTH: {
    schema: z.coerce.number().positive().optional(),
    description:
      "What the server's own AI keys may cost each workspace in a calendar month (US$), for a workspace the operator set no cap for. Past it the workspace's agents find no platform key and the apps ask it to connect its own. Unset: no cap.",
    section: "Agents",
  },
  PLATFORM_ANTHROPIC_WORKSPACE_ID: {
    schema: z.string().optional(),
    description:
      "Workspace id for the platform key, when the key is not scoped to a workspace (sent as `anthropic-workspace-id`).",
    section: "Agents",
  },
  MODEL_ENDPOINTS_PRIVATE: {
    schema: z.stringbool().optional(),
    description:
      "Whether a workspace's own model endpoint (Settings › AI keys › Other provider) may be on this server's network or over http: an Ollama, vLLM, LM Studio or LiteLLM next to it. The same switch covers the other addresses a workspace names: custom MCP servers and their sign-in, its own bucket, server icons and the pages agents read. Unset: allowed, except with `ALLOW_SIGNUP=true` (and on the original project's hosted service), where only public https addresses are, checked again at every connection.",
    section: "Agents",
  },
  SUMMARY_MODEL: {
    schema: modelId.default("claude-haiku-5-5"),
    description:
      "Model that writes thread and channel summaries and extracts decisions, facts and lessons (reflection). An organization can override it. Billed to the organization (usage kind `summary`).",
    section: "Agents",
  },
  REFLECT_EVERY_MESSAGES: {
    schema: z.coerce.number().int().min(2).max(500).default(20),
    description: "Reflect on a thread (extract decisions, facts, lessons) each time it grows by this many replies.",
    section: "Agents",
  },
  REFLECT_IDLE_MINUTES: {
    schema: z.coerce.number().int().min(5).max(10_080).default(120),
    description: "Also reflect on a thread once it has been quiet this long.",
    section: "Agents",
  },
  REFLECT_MAX_PER_THREAD: {
    schema: z.coerce.number().int().min(1).max(100).default(5),
    description: "Upper bound on reflections per thread (bounds cost and agent-to-agent loops).",
    section: "Agents",
  },
  LEARN_MAX_PER_AGENT_DAY: {
    schema: z.coerce.number().int().min(0).max(1000).default(20),
    description:
      "Upper bound on background learning jobs per agent and day (an agent's run that figured something out or was corrected). 0 turns them off.",
    section: "Agents",
  },
  LEARN_MIN_TOOL_CALLS: {
    schema: z.coerce.number().int().min(1).max(100).default(6),
    description:
      "Without a judge, a run learns after a failed tool call later fixed only when it made at least this many tool calls.",
    section: "Agents",
  },
  LEARN_SKILL_AFTER: {
    schema: z.coerce.number().int().min(2).max(100).default(3),
    description: "A how-to an agent reused successfully this many times becomes one of its skills.",
    section: "Agents",
  },
  EMBEDDINGS_PROVIDER: {
    schema: z.enum(["none", "voyage", "openai"]).default("none"),
    description:
      "Vector embeddings for search, so a request finds what was written in other words or another language (ADR 0167). `none`: full-text search only. `voyage`: Voyage AI (needs `VOYAGE_API_KEY`). `openai`: any server with OpenAI's embeddings API at `EMBEDDINGS_URL`: DeepInfra, OpenAI, or one of your own such as the compose file's `embeddings` profile. Usage is recorded per organization (kind `embedding`). When the server can't answer, search goes on with words alone.",
    section: "Search",
  },
  VOYAGE_API_KEY: {
    schema: z.string().optional(),
    description: "Voyage AI API key, used when `EMBEDDINGS_PROVIDER=voyage`.",
    section: "Search",
    secret: true,
  },
  EMBEDDINGS_URL: {
    schema: z.url().optional(),
    description:
      "With `EMBEDDINGS_PROVIDER=openai`: the base of the embeddings API, requests go to `/embeddings` under it. DeepInfra: `https://api.deepinfra.com/v1/openai`. The compose file's `embeddings` profile: `http://embeddings:8080/v1`. It may be on your own network: only this server calls it.",
    section: "Search",
    example: "https://api.deepinfra.com/v1/openai",
  },
  EMBEDDINGS_API_KEY: {
    schema: z.string().optional(),
    description:
      "The key that embeddings server asks for, sent as `Authorization: Bearer` (with `EMBEDDINGS_PROVIDER=openai`). A server of your own may need none.",
    section: "Search",
    secret: true,
  },
  EMBEDDING_MODEL: {
    schema: z.string().optional(),
    description:
      "Embedding model, with at most 1024 numbers per vector (fewer are padded with zeros). Default: `voyage-3.5` for `voyage`, `Qwen/Qwen3-Embedding-0.6B` for `openai`. Also `Qwen/Qwen3-Embedding-8B`, `BAAI/bge-m3` and `ibm-granite/granite-embedding-311m-multilingual-r2`, or any other the server knows. After a change, each workspace's documents of `EMBEDDINGS_KINDS` get vectors again in the background from the next start; until then search finds them by their words.",
    section: "Search",
  },
  EMBEDDINGS_KINDS: {
    schema: z
      .string()
      .default("context_item")
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.enum(["message", "context_item", "issue", "file", "wiki", "action"]))),
    description:
      "What gets vectors, comma-separated, from context_item (memories), wiki, file, issue, action and message. The rest is found by its words alone. Messages are most of what is indexed, and their vectors would take most of the disk.",
    section: "Search",
    example: "context_item,wiki,file,issue,action",
  },
  EMBEDDINGS_QUERY_TIMEOUT_MS: {
    schema: z.coerce.number().int().min(100).max(60_000).default(1500),
    description:
      "How long a search waits for its query's vector before it goes on with words alone, in milliseconds. An agent's run searches its memory before it starts, so a run may start this much later. A model on a small CPU may need more.",
    section: "Search",
  },
  BRAVE_SEARCH_API_KEY: {
    schema: z.string().optional(),
    description:
      "Brave Search API key (https://brave.com/search/api), optional. Agents' `web_search` uses it first when set. Without it: `SEARXNG_URL` when set, else the agent's own browser on its computer (Google, then Bing or DuckDuckGo), else DuckDuckGo's HTML page, with no key.",
    section: "Search",
    secret: true,
  },
  SEARXNG_URL: {
    schema: z.url().optional(),
    description:
      "Base URL of a SearXNG instance with the JSON format turned on (`search.formats: [html, json]`), optional. Agents' `web_search` uses it when `BRAVE_SEARCH_API_KEY` isn't set. It may be on your own network: only this server calls it.",
    section: "Search",
  },
  FIRECRAWL_LOCAL: {
    schema: z.enum(["on", "off"]).default("off"),
    description:
      "Firecrawl Local on this server (docs/adr/doug-0113-firecrawl-local.md): the `firecrawl-local` program, started by this process on loopback, reads pages as Markdown for agents' `web_fetch` (JavaScript pages and PDFs included) and gives them `web_map` and `web_crawl`, at no credits and with no account. It reaches public addresses only. Off by default here, so a server with no program starts nothing; every Docker compose file and native/desktop mode set `on` (and stay cleanly off when the binary is absent).",
    section: "Search",
  },
  FIRECRAWL_LOCAL_BIN: {
    schema: z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional(),
    description:
      "Where `firecrawl-local` is on this server (POSIX or Windows absolute path). Unset: `firecrawl-local` on the PATH, a `bin/` beside the running program, `/usr/local/bin/firecrawl-local`, then `~/.cargo/bin/firecrawl-local` (`.exe` on Windows).",
    section: "Search",
  },
  FIRECRAWL_LOCAL_PORT: {
    schema: z.coerce.number().int().min(0).max(65535).default(0),
    description:
      "The port Firecrawl Local listens on, on `127.0.0.1` only. `0` picks a free one at each start, so two servers on one machine never collide.",
    section: "Search",
  },
  FIRECRAWL_LOCAL_CLOUD: {
    schema: z.enum(["off", "auto", "search"]).default("off"),
    description:
      "What Firecrawl Local may pass on to the hosted Firecrawl by itself (its `FIRECRAWL_CLOUD`). `off`: nothing leaves this server. `auto`: pages it can't load. `search`: its search only. It gets no key of this server's: `FIRECRAWL_API_KEY` is used by this server itself, below.",
    section: "Search",
  },
  FIRECRAWL_CHROME_PATH: {
    schema: z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional(),
    description:
      "The Chromium Firecrawl Local renders JavaScript pages with (POSIX or Windows absolute path). Unset: `/usr/local/bin/firecrawl-chromium` (the image's), `AGENT_BROWSER_EXECUTABLE_PATH`, standard Chrome/Edge/Brave/Chromium install folders on macOS and Windows, then the PATH. Without one, pages that need JavaScript are read another way (`FIRECRAWL_API_KEY`, a plain GET).",
    section: "Search",
  },
  FIRECRAWL_API_KEY: {
    schema: z.string().optional(),
    description:
      "Firecrawl API key (https://firecrawl.dev), optional (docs/adr/doug-0068-firecrawl.md). Agents' `web_fetch`, `web_map` and `web_crawl` ask Firecrawl Local on this server first, at no credits (`FIRECRAWL_LOCAL`), and the hosted Firecrawl only when that can't read the site. With Firecrawl Local off, `web_fetch` reads a page with this server's own GET first and asks Firecrawl only when that read is blocked, fails or finds a page with no text (one that needs JavaScript). Each page Firecrawl reads is one of its credits. Never for a private or internal address.",
    section: "Search",
    secret: true,
  },
  FIRECRAWL_URL: {
    schema: z.url().optional(),
    description:
      "Base URL of your own Firecrawl (self-hosted), optional, asked in place of the hosted one when Firecrawl Local can't read a site; `FIRECRAWL_API_KEY` goes with it if yours asks for one. Without it, the key uses the hosted service (https://api.firecrawl.dev). Your Firecrawl opens the addresses agents ask for from its own network: put it where it can't reach your internal services.",
    section: "Search",
  },
  GOOGLE_PLACES_API_KEY: {
    schema: z.string().optional(),
    description:
      "Google Places API (New) key, optional (docs/adr/doug-0054-rich-answers.md). Agents' `place_search` uses it first: places with their ratings, reviews, photos and whether they are open now, shown as cards and on a map in replies. Each search is billed by Google (Text Search Pro). Without it: OpenStreetMap's Nominatim, with names, addresses, positions and sites but no ratings nor photos.",
    section: "Search",
    secret: true,
  },
  MAP_TILES_URL: {
    schema: z.string().optional(),
    description:
      "Where the maps in agents' replies take their tiles, optional (docs/adr/doug-0054-rich-answers.md): an https address with `{z}`, `{x}` and `{y}`, of a service in a light look (the apps dim it in dark mode). This server fetches and keeps them, and the apps ask only this server, so no person's address reaches the tile service. Default: OpenStreetMap's own tiles (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`), fine for light use under its tile policy; set your own service (a key in its address) for heavy use. `off` turns the maps off (the cards stay).",
    section: "Search",
  },
  APPROVAL_PORTAL_URL: {
    schema: z.url().optional(),
    description:
      "Address of your own approval portal's bridge, optional: a small HTTP service you run next to a portal where your clients approve what the team made for them. With it and `APPROVAL_PORTAL_TOKEN`, the workspace gets the Portal page (each client's board: to do, in production, waiting for approval, adjustments, ready, posted) and agents get `send_for_approval`, which sends Drive files to the portal with no model in the way. It may be on your own network: only this server calls it. Unset (default): the installation gets its own portal kept in this server's database, served at `<PUBLIC_URL>/p/<token>` (docs/adr/doug-0031-embedded-approval-portal.md), and every client's own page works with no extra service.",
    section: "Connectors",
    example: "http://127.0.0.1:8978",
  },
  APPROVAL_PORTAL_TOKEN: {
    schema: z.string().min(24, "must be at least 24 characters").optional(),
    description:
      "The bearer token your approval portal's bridge expects. Goes with `APPROVAL_PORTAL_URL`; it never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  BACKUP_GOOGLE_DRIVE_FOLDER_ID: {
    schema: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,200}$/, "must be a Google Drive folder id (the end of the folder's address)")
      .optional(),
    description:
      "Google Drive folder where approved final videos get a backup copy, optional (docs/adr/doug-0012-editor-delivery.md): its id, the end of the folder's address. With `BACKUP_GOOGLE_DRIVE_CLIENT_ID`, `BACKUP_GOOGLE_DRIVE_CLIENT_SECRET` and `BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN`, every final an editor delivers is copied there, in a folder per workspace and client, after it is kept in the workspace's storage. Unset (default): finals stay in the workspace's storage only.",
    section: "Connectors",
    example: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
  },
  BACKUP_GOOGLE_DRIVE_CLIENT_ID: {
    schema: z.string().min(10).optional(),
    description:
      "OAuth client id of the Google app the backup signs in with. Goes with `BACKUP_GOOGLE_DRIVE_FOLDER_ID`.",
    section: "Connectors",
  },
  BACKUP_GOOGLE_DRIVE_CLIENT_SECRET: {
    schema: z.string().min(10).optional(),
    description: "OAuth client secret of that Google app. Goes with `BACKUP_GOOGLE_DRIVE_FOLDER_ID`.",
    section: "Connectors",
    secret: true,
  },
  BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN: {
    schema: z.string().min(20).optional(),
    description:
      "A refresh token of the Google account that owns the backup folder, with Drive access, for that Google app. Goes with `BACKUP_GOOGLE_DRIVE_FOLDER_ID`; it never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  ZIM_MEDIA_URL: {
    schema: z.url({ protocol: /^https?$/ }).optional(),
    description:
      "Address of the Zim Mídia service, optional: image and video generation (Seedance, Kling, Veo, Nano Banana, GPT Image, Muse and others) paid from a credit wallet per workspace, topped up with Mercado Pago. With it and `ZIM_MEDIA_SECRET`, the workspace gets the Mídia page and agents get `generate_image` and `generate_video`. The provider keys and the wallet stay in that service; only this server calls it. Unset (default): no media generation anywhere.",
    section: "Connectors",
    example: "https://media.example.com",
  },
  ZIM_MEDIA_SECRET: {
    schema: z.string().min(32, "must be at least 32 characters").optional(),
    description:
      "The secret this server signs its Zim Mídia calls with (HMAC, client `talos`). Goes with `ZIM_MEDIA_URL`; it never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  WALLET_RELAY_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://talos.app/api/wallet-relay/v1"),
    description:
      "Doug Wallet through TALOS (docs/adr/doug-0135-doug-wallet.md): a server without `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET` reaches the credit wallet and the paid services that aren't an agent's brain (images and videos, the fixed IP, and the house services as TALOS adds them) through TALOS's wallet relay, paid by each workspace in credits. The server registers there on first use, no account needed, sending its `PUBLIC_URL` and version; what a wallet-paid service needs then passes through TALOS's site to its provider, which keeps only what each call cost. Default: `https://talos.app/api/wallet-relay/v1` with `NODE_ENV=production` (the image, the installer's compose file, the desktop app); `off` otherwise, so a test or a development server registers nowhere unless this is set. `off` turns it off (no wallet, as before).",
    section: "Connectors",
  },
  MARKETPLACE_FEED_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://talos.app"),
    description:
      "The Marketplace's catalog over the internet (docs/adr/doug-0151-marketplace-feed.md): every hour this server reads the bots and skills TALOS's site serves at `/api/marketplace-feed/v1/feed`, checks the feed's signature (`MARKETPLACE_FEED_PUBLIC_KEY`) and offers them in every workspace's Marketplace beside the ones built in, so a new item shows up with no update of this server; an item installed with automatic updates takes its new versions the same way. Workspaces send their own listings there to be reviewed. The request carries nothing of this server's but its address when a listing is sent. Default: TALOS's own site with `NODE_ENV=production`; `off` otherwise, so a test or a development server reads nothing unless this is set. `off`: only the built-in catalog and this server's own listings.",
    section: "Connectors",
    example: "https://talos.app",
  },
  MARKETPLACE_FEED_PUBLIC_KEY: {
    schema: z.string().min(40).optional(),
    description:
      "The Ed25519 public key (SPKI, base64) the Marketplace feed must be signed with (docs/adr/doug-0151-marketplace-feed.md). Unset (default): TALOS's own, built in. A fork that serves its own feed (`MARKETPLACE_FEED_URL`) sets the key of its `MARKETPLACE_FEED_SIGNING_KEY`.",
    section: "Connectors",
  },
  MARKETPLACE_FEED_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Serves the Marketplace feed at `/api/marketplace-feed/v1` for every other server (docs/adr/doug-0151-marketplace-feed.md): the items approved through the operator API's review (`/api/operator/v1/review/marketplace-feed/*`), signed with `MARKETPLACE_FEED_SIGNING_KEY`, and the queue of listings other servers send. TALOS's own site. This server's own workspaces read the feed from its database.",
    section: "Connectors",
  },
  MARKETPLACE_FEED_REVIEW: {
    schema: z.enum(["auto", "people"]).default("auto"),
    description:
      "How a bot or skill sent to the Marketplace feed reaches every server (`MARKETPLACE_FEED_SERVE=on`, docs/adr/doug-0151-marketplace-feed.md, addendum 2026-12-09). `auto` (default): live at once once its checks pass (sizes, no secrets, no reserved author), signed with its publisher's name; an operator withdraws one through the operator API, and a withdrawn item's next version waits for a person. `people`: every submission waits for an operator's approval.",
    section: "Connectors",
  },
  MARKETPLACE_FEED_SIGNING_KEY: {
    schema: z.string().min(40).optional(),
    description:
      "The Ed25519 private key (PKCS#8, base64) the served Marketplace feed is signed with (`MARKETPLACE_FEED_SERVE=on`, docs/adr/doug-0151-marketplace-feed.md). Its public key is the one every server checks (`MARKETPLACE_FEED_PUBLIC_KEY`). Never logged. Unset: the feed answers 503 `feed_unsigned`.",
    section: "Connectors",
    secret: true,
  },
  WALLET_RELAY_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Runs TALOS's wallet relay at `/api/wallet-relay/v1` for other installations (docs/adr/doug-0135-doug-wallet.md), with this server's `ZIM_MEDIA_URL`, `ZIM_MEDIA_SECRET` and house keys: TALOS's own servers. `on` without the wallet service serves nothing.",
    section: "Connectors",
  },
  WALLET_RELAY_HOUSE_VOICE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Whether TALOS's wallet relay (`WALLET_RELAY_SERVE=on`) serves the house voice to other installations (docs/adr/doug-0135-doug-wallet.md §8.2). `on`: their calls on the house voice are billed at least the list price by the minute, more when a call's provider cost plus the margin is more, and ended when what a call owes reaches what its wallet holds. Default `off` until a real long call was measured at the provider: other installations aren't offered the house voice. This server's own workspaces are not affected (their house voice depends on `EMPIRIO_API_KEY` alone).",
    section: "Connectors",
  },
  PHONE_SERVICE_URL: {
    schema: z.url({ protocol: /^https?$/ }).optional(),
    description:
      "Address of the server's built-in calling service, optional (docs/adr/doug-0035-phone-calls.md): when set with `PHONE_SERVICE_SECRET`, workspaces can place phone calls immediately without any owner connecting their own line. An owner's own line in `phone_lines` still wins when set. Unset (default): only workspaces whose owner connected a calling service can place phone calls.",
    section: "Connectors",
    example: "https://phone.example.com",
  },
  PHONE_SERVICE_SECRET: {
    schema: z.string().min(16, "must be at least 16 characters").optional(),
    description:
      "Bearer token for the built-in calling service (`PHONE_SERVICE_URL`). Goes with `PHONE_SERVICE_URL`; it never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  DOUG_TEAM_TEXTS: {
    schema: z.string().min(1).optional(),
    description:
      "Where this server gets the Doug team's texts at boot, optional (docs/adr/doug-0063-protected-house-material.md): each template's instructions and each house skill's body, which are not in the repository. An `https://` address answering the bundle as JSON (`{\"agents\": {handle: text}, \"skills\": {slug: text}}`, such as a private repository's raw file, read with `DOUG_TEAM_TEXTS_TOKEN`), a `.json` file of it, or a folder laid out as the material (`agents/<handle>.md`, `skills/<slug>/SKILL.md`). The texts stay in this server's memory and reach only the models' prompts. Unset (default): the file the image was built with (`/usr/local/share/talos/doug-team-texts.json`, public in the published image), so the published image offers the team; a server built without it fetches the sealed bundle from TALOS's wallet relay (`WALLET_RELAY_URL`) and opens it with the relay's key, and without the relay says the team is away (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md, addendum 2026-12-06). `off`: the Doug team is not offered, and nothing is said of it.",
    section: "Connectors",
    example: "https://raw.githubusercontent.com/acme/doug-texts/main/texts.json",
  },
  DOUG_TEAM_TEXTS_TOKEN: {
    schema: z.string().min(1).optional(),
    description:
      "Bearer token for an `https://` `DOUG_TEAM_TEXTS` (a read-only token of the private repository that holds them). It never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  DOUG_TEAM_TEXTS_KEY: {
    schema: z.string().min(1).optional(),
    description:
      "Key that opens the Doug team's texts when they come sealed, optional (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): a `DOUG_TEAM_TEXTS` file or address answering an encrypted house craft bundle (`DOUGCRAFT1`, made by `packages/engine/scripts/doug-team-seal.ts`), or the sealed file an image carries (`/usr/local/share/talos/doug-team-texts.enc`). 64 hex characters or a passphrase. The bundle is opened only in this server's memory; nothing opened is written. Unset (default): a sealed bundle is opened with the key TALOS's wallet relay hands this installation, and without the relay the Doug team is not offered.",
    section: "Connectors",
    secret: true,
  },
  DOUG_CRAFT_RELAY_KEY: {
    schema: z.string().min(1).optional(),
    description:
      "The key TALOS's wallet relay hands registered installations to open the sealed Doug team texts its published image carries (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md), at `POST /api/wallet-relay/v1/craft/unlock`. Only on a server with `WALLET_RELAY_SERVE=on`: TALOS's own. Never logged. Unset (default): the relay answers `craft_unavailable`.",
    section: "Connectors",
    secret: true,
  },
  SONY_AUDIO_BANK_URL: {
    schema: z.union([z.literal("off"), z.string().url()]).optional(),
    description:
      "Where the house's audio bank lives, optional (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): an `https://` root that serves `index.json` (made by `bun run audio-bank:build`) and the recorded sound effects and tracks it lists, such as a storage machine of one's own. The video editor finds sounds there with `search_audio_bank` before it looks anywhere else, so effects are real recordings, never made in code. Read through the public-address guard with `SONY_AUDIO_BANK_TOKEN`, the index kept in memory for five minutes. Unset (default): `SONY_AUDIO_BANK_DIR`, `SONY_AUDIO_BANK_S3_*`, or TALOS's wallet relay when reachable; `off`: no audio bank.",
    section: "Connectors",
    example: "https://audio.example.com/bank",
  },
  SONY_AUDIO_BANK_TOKEN: {
    schema: z.string().min(1).optional(),
    description: "Bearer token for an `https://` `SONY_AUDIO_BANK_URL`, sent only to it. It never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  SONY_AUDIO_BANK_DIR: {
    schema: z.string().min(1).optional(),
    description:
      "A folder on this server holding the house's audio bank, optional: its `index.json` (made by `bun run audio-bank:build`) and the audio files it lists, read by `search_audio_bank` when `SONY_AUDIO_BANK_URL` is unset. Unset (default): no local bank.",
    section: "Connectors",
    example: "/srv/audio-bank",
  },
  SONY_AUDIO_BANK_S3_ENDPOINT: {
    schema: z.url({ protocol: /^https?$/ }).optional(),
    description:
      "S3 API endpoint for the house's audio bank bucket (`SONY_AUDIO_BANK_S3_BUCKET`), optional: used with path-style SigV4 signing to read `index.json` and hand presigned URLs to `search_audio_bank` (and serve `/api/wallet-relay/v1/audio-bank/search` when `WALLET_RELAY_SERVE=on`). Unset: falls back to `STORAGE_HOST_ENDPOINT` when `SONY_AUDIO_BANK_S3_BUCKET` is set.",
    section: "Connectors",
    example: "https://s3.example.com",
  },
  SONY_AUDIO_BANK_S3_REGION: {
    schema: z.string().min(1).optional(),
    description: "S3 region for `SONY_AUDIO_BANK_S3_BUCKET`. Unset: `STORAGE_HOST_REGION` or `garage`.",
    section: "Connectors",
    example: "garage",
  },
  SONY_AUDIO_BANK_S3_BUCKET: {
    schema: z.string().min(1).optional(),
    description:
      "S3 bucket holding the house's audio bank (`index.json` and recorded `sfx/` / `music/` files). Unset: no S3 audio bank.",
    section: "Connectors",
    example: "doug-audio-bank",
  },
  SONY_AUDIO_BANK_S3_ACCESS_KEY_ID: {
    schema: z.string().min(1).optional(),
    description: "Access key ID for `SONY_AUDIO_BANK_S3_BUCKET` (read-only is enough for the server).",
    section: "Connectors",
  },
  SONY_AUDIO_BANK_S3_SECRET_ACCESS_KEY: {
    schema: z.string().min(1).optional(),
    description: "Secret access key for `SONY_AUDIO_BANK_S3_BUCKET`. It never leaves this server.",
    section: "Connectors",
    secret: true,
  },
  EMPIRIO_API_KEY: {
    schema: z.string().optional(),
    description:
      "Empirio Labs key for the house voice, optional (docs/adr/doug-0036-house-voice.md): Qwen Audio 3.1 Realtime Flash on calls, Ouvir and voice samples, paid by each workspace in Zim Mídia credits by the minute. Needs `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET`. The apps' audio goes through this server to Empirio Labs; the key never leaves this server. Unset (default): calls use the workspace's own GPT-Live key.",
    section: "Connectors",
    secret: true,
  },
  LIVE_VOICE_OPENAI_KEY: {
    schema: z.string().optional(),
    description:
      "The house's OpenAI key for GPT-Live, optional (docs/adr/doug-0135-doug-wallet.md §8.3): a workspace with no GPT-Live key of its own (and no owner's OpenAI speech key) calls on it, paid by its Doug Wallet by the second (GPT-Live's price plus the wallet's margin). Needs `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET`; with `WALLET_RELAY_SERVE=on` it also answers other installations' GPT-Live sessions. The key never leaves this server. Unset (default): GPT-Live only on a workspace's own key, or through TALOS's wallet relay.",
    section: "Connectors",
    secret: true,
  },
  LIVE_VOICE_GEMINI_KEY: {
    schema: z.string().optional(),
    description:
      "The server's Gemini key for Gemini Live, optional (docs/adr/doug-0157-gemini-live-voice.md): a workspace that picks Gemini Live as its call voice and has no Gemini key of its own calls on it, billed to the agent's budget like any model call. The apps' audio goes through this server to Google; the key never leaves this server. Unset (default): Gemini Live only on a workspace's own Gemini key.",
    section: "Connectors",
    secret: true,
  },
  GEMINI_LIVE_MODEL: {
    schema: z.string().min(1).optional(),
    description:
      "The Gemini Live model calls use (docs/adr/doug-0157-gemini-live-voice.md), optional: a native audio model of Google's Live API, by its id. Unset (default): `gemini-2.5-flash-native-audio-preview-12-2025`.",
    section: "Connectors",
  },
  HOUSE_AI_DEEPSEEK_KEY: {
    schema: z.string().optional(),
    description:
      "DeepSeek key for the house AI, optional (docs/adr/doug-0047-house-ai.md): when every AI a workspace has fails (its plans, its stand-in accounts, its own API key), the Doug and the WhatsApp agent answer with DeepSeek Flash on this key, paid by the workspace in Zim Mídia credits by the token. Each workspace turns it on and sets a monthly limit. Needs `ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET`; the key never leaves this server. Unset (default): no house AI.",
    section: "Connectors",
    secret: true,
  },
  GIPHY_API_KEY: {
    schema: z.string().optional(),
    description:
      "GIPHY API key (https://developers.giphy.com), optional. With it, people search and send GIFs in chat and agents may follow a light reply with one; each workspace can turn GIFs off and pick their rating in Settings › GIFs and stickers. The installation's owner can also add it there, on a server that isn't TALOS's own. This variable wins over that one. This server searches GIPHY and serves every GIF itself, so browsers and the phone app never talk to GIPHY and the key never leaves the server. With no key: no GIFs anywhere; the agents' own stickers still work.",
    section: "Chat",
    secret: true,
  },
  WHATSAPP_AGENT_NEW_CHATS_FROM: {
    schema: z
      .string()
      .regex(
        /^\s*\d{8,15}(\s*=\s*@?[a-z0-9_-]+)?(\s*,\s*\d{8,15}(\s*=\s*@?[a-z0-9_-]+)?)*\s*$/i,
        "must be numbers' digits only, with their country code, each optionally `=agent-handle`, separated by commas",
      )
      .optional(),
    description:
      "The only connected WhatsApp numbers an agent may start a conversation from, writing first to a phone number that never talked to them (`whatsapp_send` with `phone`, a person approving each message): their digits only, country code first, separated by commas. `number=handle` keeps that number's new conversations to that one agent (by its @handle); a bare number lets any agent that sees it start one. Empty: agents only write into conversations a number already has. Each start counts against the number's own limit of new conversations a day, the same one the app spends.",
    section: "Chat",
    example: "5511999990001=doug,5511999990002=rosa",
  },
  WHATSAPP_GATEWAY_URL: {
    schema: z.url().optional(),
    description:
      "Address of the local whatsmeow gateway (`gateway/whatsmeow`) as this server reaches it: the compose file's `whatsapp` profile, at `http://whatsapp:8080`. With it and `WHATSAPP_GATEWAY_KEY`, people who manage connectors connect WhatsApp numbers by QR code, and the people each number lists read and answer its conversations here. It speaks WhatsApp Web, which WhatsApp doesn't offer as an API: a number can be banned for it. The gateway keeps only the sessions; conversations are stored in this server's database. Without it: no WhatsApp anywhere in the app.",
    section: "Chat",
    example: "http://whatsapp:8080",
  },
  WHATSAPP_GATEWAY_KEY: {
    schema: z.string().optional(),
    description:
      "The whatsmeow gateway's admin key (`WHATSAPP_GATEWAY_KEY` in its environment too). It never leaves this server: browsers and the phone app talk only to this server.",
    section: "Chat",
    secret: true,
  },
  WHATSAPP_GATEWAY_EXECUTABLE: {
    schema: z.string().regex(/^\//, "must be an absolute path").optional(),
    description:
      "Absolute path of a whatsmeow gateway binary this server starts and supervises itself, for one-container deployments. Use it with `WHATSAPP_GATEWAY_URL` on a high loopback port such as `http://127.0.0.1:8080`; without it the gateway is a separate service.",
    section: "Chat",
    example: "/app/whatsmeow-gateway",
  },
  WHATSAPP_GATEWAY_DATA_DIR: {
    schema: z.string().regex(/^\//, "must be an absolute path").optional(),
    description:
      "Directory the embedded whatsmeow gateway uses for `whatsapp.db`, its media root and temporary files. Only read with `WHATSAPP_GATEWAY_EXECUTABLE`; unset means `/app/data`.",
    section: "Chat",
    example: "/app/data",
  },
  WHATSAPP_HOOK_URL: {
    schema: z.url().optional(),
    description:
      "This server's address as the whatsmeow gateway reaches it, without a trailing slash, where it posts each number's events (`/api/webhooks/whatsapp`): `http://talos:3000` with the compose file, so events never leave the machine. Empty: `PUBLIC_URL`.",
    section: "Chat",
    example: "http://talos:3000",
  },
  MEETING_BRIDGE_URL: {
    schema: z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim().replace(/\/+$/, ""))
          .filter(Boolean),
      )
      .pipe(z.array(z.url()).optional()),
    description:
      "Comma-separated base URL(s) of the optional meeting-egress control endpoint(s) (docs/adr/doug-0126-meeting-bot.md): `http://meeting-egress:8090`, which the compose file sets in every install (addendum 2026-12-10). Each URL points to an isolated `(meeting-egress, meeting-bot)` pair running at most one call at a time. Unset: meeting bot UI and tools are hidden.",
    section: "Chat",
    example: "http://meeting-egress:8090",
  },
  MEETING_BRIDGE_KEY: {
    schema: z.string().optional(),
    description:
      "Shared bearer token sent by this server to `MEETING_BRIDGE_URL` (control plane only), at least 16 characters: a shorter one leaves the meeting bot off with a line in the log, and the app still starts. Never exposed to browsers or the meeting-bot container. The compose file uses `POSTGRES_PASSWORD` when it's empty, and gives the same to `meeting-egress`.",
    section: "Chat",
    secret: true,
  },
  MEETING_EGRESS_PORTS: {
    schema: z.string().default("80,443"),
    description:
      "Comma-separated TCP ports the `meeting-egress` proxy permits for external meetings. Default `80,443`.",
    section: "Chat",
    example: "80,443",
  },
  MEETING_MAX_DURATION_MIN: {
    schema: z.coerce.number().int().min(5).max(240).default(240),
    description: "Hard duration cap in minutes for a single external meeting bot session (default 240 = 4 hours).",
    section: "Chat",
    example: "240",
  },
  MEETING_LOBBY_TIMEOUT_SEC: {
    schema: z.coerce.number().int().min(30).max(900).default(600),
    description: "Maximum seconds the meeting bot waits in a call lobby before leaving cleanly (default 600 = 10 min).",
    section: "Chat",
    example: "600",
  },
  PORTAL_WHATSAPP_TOKEN: {
    schema: z.string().min(24, "must be at least 24 characters").optional(),
    description:
      'The bearer token your approval portal sends with each WhatsApp notice it asks this server to send (`POST /api/webhooks/approval-portal/whatsapp`: "a new version of post X", "post approved"). The portal runs on another server and has no WhatsApp of its own: a connected number here sends for it. Goes with `PORTAL_WHATSAPP_FROM` and `PORTAL_WHATSAPP_TO`; without the three, that address answers 404.',
    section: "Chat",
    secret: true,
  },
  PORTAL_WHATSAPP_FROM: {
    schema: z
      .string()
      .regex(/^\d{8,15}$/, "must be the number's digits only, with its country code")
      .optional(),
    description:
      "The connected WhatsApp number that sends the portal's notices: its digits only, country code first, as the number shows once connected. While it isn't connected the notices are refused (409), never kept for later.",
    section: "Chat",
    example: "5511999990001",
  },
  PORTAL_WHATSAPP_TO: {
    schema: z
      .string()
      .regex(
        /^\s*\d{8,15}(\s*,\s*\d{8,15})*\s*$/,
        "must be phone numbers, digits only with country code, separated by commas",
      )
      .optional(),
    description:
      "The only phone numbers the portal's notices may go to: digits only with country code, separated by commas. A notice to any other number is refused (403), so a leaked token can't write to strangers from your number.",
    section: "Chat",
    example: "5511987654321,5511912345678",
  },
  SPEECH_ENGINES: {
    schema: z.string().optional(),
    description:
      "Speech engines for voice messages, in the order they are tried (ADR 0100): comma-separated, from groq, assemblyai, elevenlabs, soniox, openai, local and deepinfra. Empty: every one with a key, in that order (Groq first, the default). WHISPER_CPP_BIN and WHISPER_CPP_MODEL add a local whisper.cpp fallback after these. With none, the microphone stays hidden, unless the installation's owner sets one in Settings.",
    section: "Chat",
    example: "assemblyai,groq",
  },
  ASSEMBLYAI_API_KEY: {
    schema: z.string().optional(),
    description: "AssemblyAI key for voice messages, optional (ADR 0100). The audio goes to AssemblyAI to become text.",
    section: "Chat",
    secret: true,
  },
  ELEVENLABS_API_KEY: {
    schema: z.string().optional(),
    description:
      "ElevenLabs key for voice messages, optional (ADR 0100). The audio goes to ElevenLabs to become text; agents on WhatsApp also speak with it (docs/adr/doug-0004-whatsapp-bridge.md).",
    section: "Chat",
    secret: true,
  },
  SONIOX_API_KEY: {
    schema: z.string().optional(),
    description: "Soniox key for voice messages, optional (ADR 0100). The audio goes to Soniox to become text.",
    section: "Chat",
    secret: true,
  },
  GROQ_API_KEY: {
    schema: z.string().optional(),
    description: "Groq key for voice messages, optional (ADR 0100). The audio goes to Groq to become text.",
    section: "Chat",
    secret: true,
  },
  OPENAI_SPEECH_API_KEY: {
    schema: z.string().optional(),
    description: "OpenAI key for voice messages, optional (ADR 0100). The audio goes to OpenAI to become text.",
    section: "Chat",
    secret: true,
  },
  DEEPINFRA_API_KEY: {
    schema: z.string().optional(),
    description: "DeepInfra key for voice messages, optional (ADR 0100). The audio goes to DeepInfra to become text.",
    section: "Chat",
    secret: true,
  },
  LOCAL_SPEECH_URL: {
    schema: z.url().optional(),
    description:
      "A speech server of your own that speaks the OpenAI format, for voice messages (ADR 0100): Speaches, a local Whisper server or another compatible service. The audio stays with you.",
    section: "Chat",
    example: "http://localhost:8000/v1",
  },
  LOCAL_SPEECH_MODEL: {
    schema: z.string().optional(),
    description: "The model that speech server loads (default `whisper-1`).",
    section: "Chat",
  },
  LOCAL_SPEECH_API_KEY: {
    schema: z.string().optional(),
    description: "The key that speech server asks for, if it asks for one (sent as `Authorization: Bearer`).",
    section: "Chat",
    secret: true,
  },
  LOCAL_SPEECH_WARM: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "`on`: tell that speech server when someone starts recording (`POST <LOCAL_SPEECH_URL>/warm`, with the workspace in `X-Agentes-Org`, as every request to it has), so a model it loads on demand is ready when the recording arrives.",
    section: "Chat",
  },
  WHISPER_CPP_BIN: {
    schema: z.string().optional(),
    description:
      "Optional local fallback for voice messages (ADR 0100): the compiled whisper.cpp binary (`whisper-cli` or `main`). With WHISPER_CPP_MODEL it runs one subprocess per recording, with no Python service, worker daemon or queue.",
    section: "Chat",
    example: "/usr/local/bin/whisper-cli",
  },
  WHISPER_CPP_MODEL: {
    schema: z.string().optional(),
    description:
      "The quantized whisper.cpp model WHISPER_CPP_BIN reads (`ggml-tiny.bin` or `ggml-base.bin`, for example). Required for the local fallback; the audio stays on this machine.",
    section: "Chat",
    example: "/app/data/ggml-tiny.bin",
  },
  WHISPER_CPP_THREADS: {
    schema: z.coerce.number().int().min(1).max(16).default(1),
    description: "Threads one whisper.cpp transcription may use.",
    section: "Chat",
    example: "1",
  },
  VOICE_RETENTION_DAYS: {
    schema: z.coerce.number().int().min(0).default(90),
    description:
      "Days a voice message's recording is kept (ADR 0100). After that its audio is deleted; the message and its words stay. 0 = keep it forever.",
    section: "Chat",
  },
  VOICE_LIMIT_PERSON_MINUTES_PER_DAY: {
    schema: z.coerce.number().int().min(0).default(60),
    description:
      "TALOS's own servers: minutes of voice messages one person may send in 24 hours (ADR 0100). 0 = no limit. Never applies on a self-hosted server.",
    section: "Chat",
  },
  VOICE_LIMIT_ORG_MINUTES_PER_MEMBER: {
    schema: z.coerce.number().int().min(0).default(20),
    description:
      "TALOS's own servers: minutes of voice messages a workspace may send in 24 hours, per member (ADR 0100). 0 = no limit for the workspace.",
    section: "Chat",
  },
  VOICE_LIMIT_ORG_MIN_MINUTES_PER_DAY: {
    schema: z.coerce.number().int().min(0).default(300),
    description: "TALOS's own servers: the least a workspace's limit above may be, however few its members.",
    section: "Chat",
  },
  GENUI_SCIENCE_ORGS: {
    schema: z
      .string()
      .regex(/^(?:off|\*|[a-f0-9-]{36}(?:,[a-f0-9-]{36})*)$/i)
      .default("off"),
    description:
      "Workspace IDs (comma-separated, no spaces) allowed to create or revise scientific notes, or * for all. Off disables new writes; existing notes remain readable.",
    section: "Chat",
  },
  GENUI_SOLID_ORGS: {
    schema: z
      .string()
      .regex(/^(?:off|\*|[a-f0-9-]{36}(?:,[a-f0-9-]{36})*)$/i)
      .default("off"),
    description:
      "Workspace IDs (comma-separated, no spaces) allowed to create or revise solid notes, or * for all. Off disables new writes; existing 2D and 3D views remain readable.",
    section: "Chat",
  },
  CONNECTOR_GITHUB_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Client id of the GitHub OAuth app used to connect GitHub for agents (not sign-in). Set together with `CONNECTOR_GITHUB_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Without it, GitHub can still be connected with an API key.",
    section: "Connectors",
  },
  CONNECTOR_GITHUB_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "Client secret of the GitHub OAuth app for the GitHub connector.",
    section: "Connectors",
    secret: true,
  },
  GITHUB_APP_ID: {
    schema: z.string().optional(),
    description:
      "Id of the GitHub App agents act as on GitHub (ADR 0156). With `GITHUB_APP_PRIVATE_KEY`, every GitHub call an agent makes (tools, git pushes and fetches) goes with a short installation token for that repository where the workspace installed the app from TALOS, so pull requests, issues, comments and commits come from the app's bot; the workspace's own GitHub connection elsewhere. Each token asks only what its tool needs. Permissions: read and write on the repository ones agents use (SELF_HOSTING.md, GitHub as an app), metadata read; on organizations, members read and projects read and write. Without these variables, the server's owner can create the app from Settings › Connectors (GitHub's manifest flow); set here, they win.",
    section: "Connectors",
  },
  GITHUB_APP_PRIVATE_KEY: {
    schema: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return value;
        try {
          return parsePemKey(value);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    description: "Private key of that GitHub App: PEM, PEM with `\\n`, or base64 of the PEM file.",
    section: "Connectors",
    secret: true,
  },
  GITHUB_APP_SLUG: {
    schema: z.string().optional(),
    description:
      "URL name of that GitHub App (`github.com/apps/{slug}`). Workspaces install it from the app; only installations made that way are used.",
    section: "Connectors",
  },
  GITHUB_APP_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Client id of that GitHub App, with Request user authorization (OAuth) during installation on. Callback URL: `{PUBLIC_URL}/api/app/github-app/callback`. Used to check that the person installing can see the installation.",
    section: "Connectors",
  },
  GITHUB_APP_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "Client secret of that GitHub App.",
    section: "Connectors",
    secret: true,
  },
  GITHUB_APP_WEBHOOK_SECRET: {
    schema: z.string().optional(),
    description:
      "Webhook secret of that GitHub App. Webhook URL: `{PUBLIC_URL}/api/github-app/webhook` (uninstalls, suspensions and repository changes). Optional: without the webhook, reading the GitHub panel checks the installations with GitHub.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_SENTRY_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Client id of the Sentry integration used to connect Sentry for agents (not sign-in). Set together with `CONNECTOR_SENTRY_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Without it, Sentry can still be connected with an API key.",
    section: "Connectors",
  },
  CONNECTOR_SENTRY_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "Client secret of the Sentry integration for the Sentry connector.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_LINEAR_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "Client id of the Linear OAuth app used to connect Linear for agents (not sign-in). Set together with `CONNECTOR_LINEAR_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Without it, Linear can still be connected with an API key.",
    section: "Connectors",
  },
  CONNECTOR_LINEAR_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "Client secret of the Linear OAuth app for the Linear connector.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_X_CLIENT_ID: {
    schema: z.string().optional(),
    description:
      "OAuth 2.0 client id of this server's X app (console.x.com, type Web App, Automated App or Bot; Read and write), for the X connector (ADR 0170). Set together with `CONNECTOR_X_CLIENT_SECRET`. Callback URL: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Without it, X isn't offered. Steps: docs/social-apps-checklist.md.",
    section: "Connectors",
  },
  CONNECTOR_X_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "OAuth 2.0 client secret of this server's X app (not its API key).",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_X_CALLS_PER_MONTH: {
    schema: z.coerce.number().int().min(0).default(0),
    description:
      "X calls a workspace may make per calendar month (UTC): X bills this server's app per post written and read. At the cap its X tools stop until the next month. 0: no cap.",
    section: "Connectors",
  },
  CONNECTOR_THREADS_APP_ID: {
    schema: z.string().optional(),
    description:
      "Threads app id of this server's Meta app with the Threads use case (its own id, not the main app's), for the Threads connector (ADR 0170). Set together with `CONNECTOR_THREADS_APP_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`; uninstall and delete callbacks: `{PUBLIC_URL}/api/webhooks/meta/deauthorize` and `/api/webhooks/meta/data-deletion`. Without it, Threads isn't offered. Steps: docs/social-apps-checklist.md.",
    section: "Connectors",
  },
  CONNECTOR_THREADS_APP_SECRET: {
    schema: z.string().optional(),
    description: "Threads app secret of this server's Meta app for Threads.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_META_ADS_APP_ID: {
    schema: z.string().optional(),
    description:
      "App id of this server's Meta business app (Marketing API), for the Meta Ads connector (ADR 0170). Set together with `CONNECTOR_META_ADS_APP_SECRET` and `CONNECTOR_META_ADS_CONFIG_ID`. Valid OAuth redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`; deauthorize and data deletion callbacks as for Threads. Without them, Meta Ads isn't offered.",
    section: "Connectors",
  },
  CONNECTOR_META_ADS_APP_SECRET: {
    schema: z.string().optional(),
    description: "App secret of this server's Meta business app for Meta Ads.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_META_ADS_CONFIG_ID: {
    schema: z.string().optional(),
    description:
      "Configuration ID of the app's Facebook Login for Business configuration (a system-user token that doesn't expire; ad accounts and Pages).",
    section: "Connectors",
  },
  CONNECTOR_TIKTOK_CLIENT_KEY: {
    schema: z.string().optional(),
    description:
      "Client key of this server's TikTok for Developers app (Login Kit for Web and the Content Posting API), for the TikTok connector (ADR 0170). Set together with `CONNECTOR_TIKTOK_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Without it, TikTok isn't offered.",
    section: "Connectors",
  },
  CONNECTOR_TIKTOK_CLIENT_SECRET: {
    schema: z.string().optional(),
    description: "Client secret of this server's TikTok app.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_GOOGLE_CLIENT_ID: {
    schema: z.string().min(1).optional(),
    description:
      "OAuth 2.0 Web client id of your Google Cloud app for the integrated native Google Workspace connector (Gmail, Google Calendar and Google Drive, docs/adr/doug-0099-native-google-workspace.md). Set together with `CONNECTOR_GOOGLE_CLIENT_SECRET`. Redirect URI: `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Uses direct Google OAuth only (never `GOOGLE_RELAY`). Without it, the native Google Workspace connector isn't offered.",
    section: "Connectors",
  },
  CONNECTOR_GOOGLE_CLIENT_SECRET: {
    schema: z.string().min(1).optional(),
    description: "OAuth 2.0 client secret of your Google Cloud app for the native Google Workspace connector.",
    section: "Connectors",
    secret: true,
  },
  CONNECTOR_GOOGLE_BUNDLES: {
    schema: z.string().default(""),
    description:
      "Comma-separated Google Workspace bundles offered by the native connector (`calendar`, `drive`, `drive_file`, `gmail`). Empty (default): `calendar,drive,gmail` (for self-hosted Google Cloud Internal apps without Google verification, or verified apps). On multi-tenant clouds before CASA verification, set e.g. `calendar,drive_file`.",
    section: "Connectors",
    example: "calendar,drive,gmail",
  },
  CONNECTOR_GOOGLE_PUBSUB_TOPIC: {
    schema: z
      .string()
      .regex(/^projects\/[a-z0-9-]+\/topics\/[A-Za-z0-9-_.~+%]+$/, "must be projects/<project>/topics/<topic>")
      .optional(),
    description:
      "Optional Google Cloud Pub/Sub topic (`projects/<project>/topics/<topic>`) for Gmail `users.watch` push notifications (`POST /api/webhooks/google/gmail`). Without it, Gmail routines poll `users.history.list` on the `mailPoll` worker.",
    section: "Connectors",
    example: "projects/my-gcp-project/topics/talos-gmail",
  },
  CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE: {
    schema: z.string().min(1).optional(),
    description:
      "Optional OIDC JWT `aud` expected on Google Cloud Pub/Sub push calls to `/api/webhooks/google/gmail`. Defaults to `{PUBLIC_URL}/api/webhooks/google/gmail`.",
    section: "Connectors",
  },
  MCP_APPS: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "MCP Apps (SEP-1865, docs/adr/doug-0133-mcp-apps-inline-cards.md): the view a connected MCP server ships with a tool's result, shown inline on the agent's reply. `off` (default): MCP servers are not advertised UI capabilities, and no inline MCP App view is fetched or saved. `on`: agents' sessions advertise them, and a view runs in a sandboxed iframe with no network. A tool a server marks as its view's alone is never offered to a model, either way.",
    section: "Connectors",
  },
  MCP_CALLER_IDENTITY: {
    schema: z
      .string()
      .regex(HOST_SECRETS, {
        error:
          "must be host=secret pairs separated by commas, with no spaces: a lower-case host name, and a secret of at least 32 characters",
      })
      .refine((value) => {
        const hosts = value.split(",").map((pair) => pair.slice(0, pair.indexOf("=")));
        return new Set(hosts).size === hosts.length;
      }, "names a host more than once")
      .optional(),
    description:
      "MCP servers of your own that are told, verifiably, who is calling (ADR 0181), as `host=secret` pairs separated by commas: the host name of a server connected by address in Settings › Connectors (lower case, with no scheme, port or path) and a secret of at least 32 characters that the server holds too (`openssl rand -base64 48`). Every tool call an agent makes to that server carries, in the request's `params._meta[\"chat.agentes/caller\"]`, a statement signed with the secret (a JWT, HS256): this instance, the workspace, the agent, the run, the connection and the person the run acts for, good for 60 seconds. With it the server can refuse a call that doesn't come from the workspaces and agents it expects, even one that carries its key. Only over https on the default port; a host that isn't listed gets nothing. Unset (default): no call carries it.",
    section: "Connectors",
    example: "tools.example.com=<output of openssl rand -base64 48>",
    secret: true,
  },
  MILLIONSEND_API_KEY: {
    schema: z.string().optional(),
    description:
      "MillionSend API key (transactional email: invitations, password reset, email verification, budget and approval alerts). Without it or `SMTP_URL`, emails are written to the log instead of sent, and password reset and email verification stay off.",
    section: "Email",
    secret: true,
  },
  MILLIONSEND_API_URL: {
    schema: z.url().default("https://api.millionsend.com"),
    description:
      "Base URL of the email API used with `MILLIONSEND_API_KEY`. Any Resend-compatible API works (Resend, a self-hosted MillionSend).",
    section: "Email",
  },
  SMTP_URL: {
    // Parsed, not only prefix-checked: nodemailer prints a URL it can't parse, password included, then throws at boot.
    schema: z
      .url({
        protocol: /^smtps?$/,
        error: "must be an smtp:// or smtps:// URL, with any / # ? in the user and password percent-encoded",
      })
      .optional(),
    description:
      "SMTP server for transactional email when `MILLIONSEND_API_KEY` is not set: `smtps://` for implicit TLS (port 465), `smtp://` for STARTTLS (port 587), which is then required; `?requireTLS=false` at the end allows a relay without TLS on a trusted network. Percent-encode special characters in the user and password.",
    section: "Email",
    example: "smtps://user:password@smtp.example.com:465",
    secret: true,
  },
  EMAIL_FROM: {
    schema: z.string().optional(),
    description:
      "Sender of transactional emails, e.g. `TALOS <ping@example.com>` (its domain must be verified with your email provider). Default: `TALOS <ping@HOST>`, HOST being the host of `PUBLIC_URL`.",
    section: "Email",
  },
  EMAIL_ART: {
    schema: z.enum(["auto", "attach"]).default("auto"),
    description:
      "Where emails get their pictures. `auto`: from this server's `/email/` when its address is public, else attached to each message. `attach`: always attached, for a server that people outside can't open.",
    section: "Email",
  },
  COMPOSIO_API_KEY: {
    schema: z.string().optional(),
    description:
      "Composio project API key: Gmail and Outlook mailboxes for agents (ADR 0038) and the connectors that go through Composio, Google Drive, Slack and more (ADR 0107). Without it, Gmail and Outlook don't appear among the email connectors and those services are unavailable; IMAP mailboxes still work.",
    section: "Composio",
    secret: true,
  },
  COMPOSIO_WEBHOOK_SECRET: {
    schema: z.string().optional(),
    description:
      "Signing secret of the Composio webhook subscription (Standard Webhooks). Point the subscription at `{PUBLIC_URL}/api/webhooks/composio`. Without it, routines can't wake on new Gmail/Outlook mail, and an expired connector account is only noticed when a call fails.",
    section: "Composio",
    secret: true,
  },
  COMPOSIO_GMAIL_AUTH_CONFIG_ID: {
    schema: z.string().optional(),
    description:
      "Composio auth config for Gmail (`ac_…`). Optional: without it, one using Composio's managed Google app is created on first use. Set it to use our own Google OAuth app (white label).",
    section: "Composio",
  },
  COMPOSIO_OUTLOOK_AUTH_CONFIG_ID: {
    schema: z.string().optional(),
    description:
      "Composio auth config for Outlook (`ac_…`). Optional: without it, one using Composio's managed Microsoft app is created on first use.",
    section: "Composio",
  },
  COMPOSIO_AUTH_CONFIGS: {
    schema: z
      .string()
      .regex(/^\s*([a-z0-9_]+\s*=\s*ac_[A-Za-z0-9_-]+\s*)(,\s*[a-z0-9_]+\s*=\s*ac_[A-Za-z0-9_-]+\s*)*$/, {
        error: "must be toolkit=ac_… pairs separated by commas",
      })
      .optional(),
    description:
      "Composio auth configs for connectors, as `toolkit=ac_…` pairs separated by commas: an OAuth app of your own made in Composio's dashboard, or a white label. Each one wins over Composio's own app for its toolkit.",
    section: "Composio",
    example: "googledrive=ac_abc123,slack=ac_def456",
  },
  COMPOSIO_CALLS_PER_MONTH: {
    schema: z.coerce.number().int().min(0).default(0),
    description:
      "Composio tool calls a workspace may make per calendar month (UTC), connectors and mailboxes together; at the cap its Composio tools stop until the next month and its admins are told. 0: no cap (a self-hosted server pays its own Composio project).",
    section: "Composio",
  },
  COMPOSIO_RELAY_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://talos.app/api/composio-relay/v1"),
    description:
      "Apps through Composio (Instagram, Gmail, Outlook, Google Drive, Slack and the rest) with no Composio key of your own (docs/adr/doug-0072-connectors-via-talos.md): a server without `COMPOSIO_API_KEY` reaches them through TALOS's connector relay, which holds TALOS's Composio project. The server registers there on first use, no account needed; the apps' sign-ins (OAuth tokens) are then held in TALOS's Composio project, and each tool call's arguments and answer pass through the relay, which keeps only counts. Default: `https://talos.app/api/composio-relay/v1`. `off` turns it off (those apps are then unavailable); a `COMPOSIO_API_KEY` of your own always takes its place.",
    section: "Composio",
  },
  COMPOSIO_RELAY_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Runs TALOS's connector relay at `/api/composio-relay/v1` for other installations, with this server's `COMPOSIO_API_KEY` (docs/adr/doug-0072-connectors-via-talos.md): TALOS's own servers. `on` without the key serves nothing.",
    section: "Composio",
  },
  COMPOSIO_RELAY_CALLS_PER_MONTH: {
    schema: z.coerce.number().int().min(0).default(20000),
    description:
      "With `COMPOSIO_RELAY_SERVE`: Composio calls (tool runs and mailbox address reads) one installation may make through the relay per calendar month (UTC); past it its calls are refused until the next month. 0: no cap. Each installation is also held to 2000 calls an hour and 60 new connections an hour.",
    section: "Composio",
  },
  MAIL_IMAP_ENABLED: {
    schema: z.stringbool().default(true),
    description: "IMAP/SMTP mailboxes for agents (iCloud, hosting providers, any server). `false` hides them.",
    section: "Email for agents",
  },
  AGENT_MAIL_DOMAIN: {
    schema: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
        "must be a domain such as mail.example.com",
      )
      .optional(),
    description:
      "The domain of agents' own mailboxes, optional (docs/adr/doug-0134-agent-mailbox.md): each agent can get `<name>@<domain>`, and every message that arrives wakes the agent through its mail routine. Mail reaches this server through the Cloudflare Email Worker in `deploy/agent-mail/` (its `install.sh` sets the domain up). Goes with `AGENT_MAIL_SECRET`. Replies go out through this server's email sender (`MILLIONSEND_API_KEY` or `SMTP_URL`), which must be allowed to send as the domain. Unset (default): no agent mailboxes.",
    section: "Email for agents",
    example: "agents.example.com",
  },
  AGENT_MAIL_SECRET: {
    schema: z.string().min(32, "must be at least 32 characters").optional(),
    description:
      "The secret the Email Worker signs each message with (HMAC-SHA256), the same as its `TALOS_SECRET`. Goes with `AGENT_MAIL_DOMAIN`; it never leaves this server and the Worker.",
    section: "Email for agents",
    secret: true,
  },
  AGENT_MAIL_RELAY_URL: {
    schema: z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://talos.app/api/agent-mail-relay/v1"),
    description:
      "Agents' own mailboxes with no domain of your own (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11): a server without `AGENT_MAIL_DOMAIN` and `AGENT_MAIL_SECRET` gives its agents addresses at TALOS's mail domain through TALOS's mail relay, which works behind NAT or on `127.0.0.1` (this server only ever calls out). The server registers there the first time someone opens an agent's mailbox, no account needed, sending its `PUBLIC_URL` and version; the relay keeps which addresses are this server's, holds arriving messages until this server takes them (at most 7 days) and sends its agents' replies, keeping none of their text once taken. Default: `https://talos.app/api/agent-mail-relay/v1` with `NODE_ENV=production` (the image, the installer's compose file, the desktop app); `off` otherwise, so a test or a development server registers nowhere unless this is set. `off` turns it off; a domain of your own always takes its place.",
    section: "Email for agents",
  },
  AGENT_MAIL_RELAY_SERVE: {
    schema: z.enum(["auto", "on", "off"]).default("auto"),
    description:
      "Runs TALOS's mail relay at `/api/agent-mail-relay/v1` for other installations (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11), with this server's `AGENT_MAIL_DOMAIN`, `AGENT_MAIL_SECRET` and email sender: TALOS's own servers. `auto` (default): served where this server also runs the wallet relay (`WALLET_RELAY_SERVE=on`). `on`: served whenever the domain and its secret are set. `off`: never.",
    section: "Email for agents",
  },
  MAIL_POLL_SECONDS: {
    schema: z.coerce.number().int().min(60).max(3600).default(300),
    description: "How often IMAP folders watched by routines are checked for new mail.",
    section: "Email for agents",
  },
  EMAIL_REPLY_TO: {
    schema: z.string().optional(),
    description: "Optional Reply-To address for transactional emails.",
    section: "Email",
  },
  APPROVAL_REMINDER_HOURS: {
    schema: z.coerce.number().min(0.25).max(23).default(4),
    description: "Email approvers a digest of requests still waiting after this many hours (requests expire at 24 h).",
    section: "Email",
  },
  FIREBASE_SERVICE_ACCOUNT: {
    schema: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return value;
        try {
          return parseFirebaseServiceAccount(value);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    description:
      "Android pushes straight to Firebase Cloud Messaging: the JSON key of a service account of the Firebase project the Android app is built with (Firebase console › Project settings › Service accounts), as the file's contents or base64 of the file. Only for a server that sends with its own Firebase project (`PUSH_SENDER`) or runs the push relay (`PUSH_RELAY_SERVE`); the app from the stores is reached through the relay.",
    section: "Push",
    secret: true,
  },
  APNS_KEY: {
    schema: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return value;
        try {
          const pem = parsePemKey(value);
          if (!pem.includes("BEGIN PRIVATE KEY")) throw new Error("must be the .p8 key (-----BEGIN PRIVATE KEY-----)");
          return pem;
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    description:
      "iPhone pushes straight to Apple (APNs): an APNs auth key (the .p8 file from the Apple Developer account › Keys, with the Apple Push Notifications service on) as PEM, PEM with `\\n` for newlines, or base64 of the file. Set it with `APNS_KEY_ID` and `APNS_TEAM_ID`. Only for a server that sends to an iPhone app signed by its own Apple team (`PUSH_SENDER`) or runs the push relay (`PUSH_RELAY_SERVE`); the app from the App Store is reached through the relay.",
    section: "Push",
    secret: true,
  },
  APNS_KEY_ID: {
    schema: z
      .string()
      .regex(/^[A-Z0-9]{10}$/, "must be the 10-character id of the APNs key")
      .optional(),
    description: "The id of `APNS_KEY` (10 characters, shown beside the key in the Apple Developer account).",
    section: "Push",
    example: "ABC123DEFG",
  },
  APNS_TEAM_ID: {
    schema: z
      .string()
      .regex(/^[A-Z0-9]{10}$/, "must be the 10-character Apple team id")
      .optional(),
    description: "The Apple Developer team that owns `APNS_KEY` and the iPhone app (10 characters).",
    section: "Push",
    example: "XYZ987WVUT",
  },
  APNS_APP_IDS: {
    schema: z
      .string()
      .default("app.talos,app.talos.preview,app.talos.development")
      .transform((value, ctx) => {
        const ids = value
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        const bad = ids.find((id) => !/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+){1,10}$/.test(id) || id.length > 155);
        if (ids.length === 0 || bad !== undefined) {
          ctx.addIssue({ code: "custom", message: `must be bundle ids separated by commas${bad ? ` (${bad})` : ""}` });
          return z.NEVER;
        }
        return ids;
      }),
    description:
      "The iPhone apps (bundle ids, separated by commas) this server pushes to with `APNS_KEY`; a push for any other is refused, since one key signs for every app of its team. The first is used for a phone that didn't say which app it runs.",
    section: "Push",
  },
  PUSH_SENDER: {
    schema: z.enum(["auto", "direct", "relay", "off"]).default("auto"),
    description:
      "How pushes to the phone app are sent, each platform on its own. `auto` (default): Android straight to Firebase when `FIREBASE_SERVICE_ACCOUNT` is set and iPhones straight to Apple when `APNS_KEY` is, else through the push relay (the server that is the relay itself sends none for a platform without its credentials). `relay`: through TALOS's push relay on talos.app (`PUSH_RELAY_URL`, ADR doug-0044), which is what lets the app from the stores get this server's pushes; the server registers itself there on its first push, no account needed, and each push's text passes through it. `direct`: straight to Firebase with `FIREBASE_SERVICE_ACCOUNT` and to Apple with `APNS_KEY`, for an app built with your own Firebase project and Apple team. `off`: no phone pushes.",
    section: "Push",
  },
  PUSH_RELAY_URL: {
    schema: z
      .url()
      .refine((u) => u.startsWith("https://"), "must be an https URL")
      .default("https://talos.app/api/push-relay/v1"),
    description:
      "The push relay phone pushes go through with `PUSH_SENDER=relay` (or `auto` without the platform's own credentials).",
    section: "Push",
  },
  PUSH_RELAY_SERVE: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "Runs the push relay at `/api/push-relay/v1` for other installations' phone pushes, sent with this server's `FIREBASE_SERVICE_ACCOUNT` (Android) and `APNS_KEY` (iPhone): TALOS's own servers. `on` with neither serves nothing.",
    section: "Push",
  },
  WEB_PUSH: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "Push notifications to browsers (Web Push), for people who turn them on in the web app. Nothing to set up: the server makes its own key pair on first use and keeps it in the database. `off` turns it off.",
    section: "Push",
  },
  WEB_PUSH_VAPID_PUBLIC_KEY: {
    schema: z
      .string()
      .regex(/^[A-Za-z0-9_-]{86,88}={0,2}$/, "must be a base64url P-256 public key (65 bytes)")
      .optional(),
    description:
      "Pins the Web Push key pair (VAPID public key, base64url) instead of the one the server makes; set it with `WEB_PUSH_VAPID_PRIVATE_KEY`. Changing it makes every browser subscribe again.",
    section: "Push",
  },
  WEB_PUSH_VAPID_PRIVATE_KEY: {
    schema: z
      .string()
      .regex(/^[A-Za-z0-9_-]{42,44}={0,2}$/, "must be a base64url P-256 private key (32 bytes)")
      .optional(),
    description: "The private half of `WEB_PUSH_VAPID_PUBLIC_KEY` (base64url).",
    section: "Push",
    secret: true,
  },
  FILES_DIR: {
    // `/app/data/files`, or on Windows (the desktop app's server) `C:\…` or `\\server\share\…`.
    schema: z
      .string()
      .regex(/^(\/|[A-Za-z]:[\\/]|\\\\)/, "must be an absolute path")
      .optional(),
    description:
      "Absolute path of a folder on this server's disk for platform file storage (Drive files, uploads, photos), used when the `S3_*` bucket is not set. Without either, files are stored in the embedded SQLite database. Choose before the first upload: files stay in the store they were written to.",
    section: "Storage",
    example: "/app/data/files",
  },
  S3_BACKUP_BUCKET: {
    schema: z.string().trim().min(1).optional(),
    description:
      "The bucket the `backup` service of the compose file writes its daily database dump to (`S3_ENDPOINT` and the other `S3_*` credentials are shared). The server itself writes nothing there: it reads this only so the Privacy Policy mentions backups when there are some.",
    section: "Storage",
    example: "doug-backups",
  },
  S3_ENDPOINT: {
    schema: z.url().optional(),
    description:
      "S3-compatible endpoint for platform file storage (artifacts, uploads), e.g. a Cloudflare R2 endpoint. Used when S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are all set.",
    section: "Storage",
    example: "https://<account>.r2.cloudflarestorage.com",
  },
  S3_REGION: {
    schema: z.string().default("auto"),
    description: "Region of the platform bucket (`auto` for R2).",
    section: "Storage",
  },
  S3_BUCKET: {
    schema: z.string().optional(),
    description: "Bucket for platform file storage. Each organization gets its own key prefix; objects stay private.",
    section: "Storage",
  },
  S3_ACCESS_KEY_ID: {
    schema: z.string().optional(),
    description: "Access key id for the platform bucket.",
    section: "Storage",
  },
  S3_SECRET_ACCESS_KEY: {
    schema: z.string().optional(),
    description: "Secret access key for the platform bucket.",
    section: "Storage",
    secret: true,
  },
  S3_PATH_STYLE: {
    schema: z.stringbool().default(false),
    description:
      "Path-style bucket URLs (`https://endpoint/bucket/key`), for MinIO, Garage and similar stores. Off: virtual-hosted URLs (`https://bucket.endpoint/key`), as R2 and AWS expect.",
    section: "Storage",
  },
  STORAGE_HOST_ENDPOINT: {
    schema: z.url().optional(),
    description:
      "A storage server this server hands out to workspaces (docs/adr/doug-0010-storage-server.md): its S3 API, reached path-style over HTTPS. With `STORAGE_HOST_ADMIN_URL` and `STORAGE_HOST_ADMIN_TOKEN`, Settings › Storage offers it, and a workspace that switches it on gets a bucket of its own there with a key allowed on that bucket alone. Garage only for now. Unset: not offered.",
    section: "Storage",
    example: "https://storage.example.com",
  },
  STORAGE_HOST_REGION: {
    schema: z.string().min(1).default("garage"),
    description: "The region the storage server signs with (Garage's `s3_region`).",
    section: "Storage",
  },
  STORAGE_HOST_ADMIN_URL: {
    schema: z.url().optional(),
    description:
      "The storage server's admin API (Garage's `[admin] api_bind_addr`, behind HTTPS), where each workspace's bucket and key are made. Keep it reachable from this server alone.",
    section: "Storage",
    example: "https://storage.example.com:3904",
  },
  STORAGE_HOST_ADMIN_TOKEN: {
    schema: z.string().min(16).optional(),
    description: "The storage server's admin token (Garage's `admin_token`).",
    section: "Storage",
    secret: true,
  },
  STORAGE_HOST_NAME: {
    schema: z.string().min(1).max(60).default("Storage server"),
    description: "What people read for the storage server in Settings › Storage.",
    section: "Storage",
    example: "Storage VM",
  },
  HOST_COMPUTER_TOKEN: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "Makes the machine this server runs on a computer for its agents: `agentes-runner host` on it, with the same token, joins the organizations the installation's first account made and is an owner or admin of (one computer per organization). Can't be set with `ALLOW_SIGNUP=true` or `MACHINE_PROVISIONING=external`. Unset: off.",
    section: "Sandbox",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  DESKTOP_RELEASES_TOKEN: {
    schema: z.string().optional(),
    description:
      "Fine-grained GitHub token (read-only contents) for private desktop releases and the server's `v*` native packages. Without it native packages are off and desktop releases need `DESKTOP_RELEASES_PUBLIC`.",
    section: "Sandbox",
    secret: true,
  },
  DESKTOP_RELEASES_PUBLIC: {
    schema: z.stringbool().default(false),
    description:
      "Read published desktop installers and update manifests anonymously from `DESKTOP_RELEASES_REPO`. No token is sent for desktop requests, even if configured for native packages.",
    section: "Sandbox",
  },
  DESKTOP_RELEASES_REPO: {
    schema: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo")
      .default("TALOSAPP/talos"),
    description:
      "GitHub repository (`owner/repo`) whose releases tagged `talos-desktop-v<version>` hold the desktop app, and `v<version>` the packages without Docker.",
    section: "Sandbox",
  },
  DESKTOP_DOWNLOADS_REPO: {
    schema: z
      .union([z.literal("off"), z.string().regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo or off")])
      .default("TALOSAPP/talos"),
    description:
      "Public GitHub repository (`owner/repo`) that mirrors the desktop app's releases. A download of `/api/desktop/download/...` is sent there (a redirect to GitHub's own download, which is faster than this server passing the bytes on) when the mirror has the same file with the same size; otherwise this server streams it from `DESKTOP_RELEASES_REPO` as before. `off`: always streamed.",
    section: "Sandbox",
  },
  DESKTOP_BRIDGE_MAC: {
    schema: z.stringbool().default(false),
    description:
      "Lets the desktop apps of the Tauri era on a Mac update themselves to the Electron build (docs/adr/doug-0104-desktop-electron.md). The Electron build needs macOS 13 and the Tauri apps ran on 11, and the update request can't say which system it comes from, so while this is off `/api/desktop/update` keeps offering a Mac the newest Tauri release (nothing to install for the app it already is). Windows and Linux are not affected. Turn it on once the Mac's bridge is wanted.",
    section: "Sandbox",
  },
  DESKTOP_BRIDGE_LINUX: {
    schema: z.stringbool().default(false),
    description:
      "Lets the AppImage of the Tauri era on Linux update itself to the Electron build (docs/adr/doug-0104-desktop-electron.md), as `DESKTOP_BRIDGE_MAC` does for a Mac: while this is off `/api/desktop/update` keeps offering a Linux AppImage the newest Tauri-era release (one with no `latest-linux*.yml`), which is the build it already is. A deb is never updated in place. Windows is not affected.",
    section: "Sandbox",
  },
  DESKTOP_BRIDGE_WINDOWS: {
    schema: z.stringbool().default(false),
    description:
      "Lets the Windows apps of the Tauri era update themselves to the Electron build (docs/adr/doug-0104-desktop-electron.md), as `DESKTOP_BRIDGE_MAC` does for a Mac: while this is off `/api/desktop/update` keeps offering a Windows app (x64 and ARM64) the newest Tauri-era release (one with no `latest.yml`), which is the build it already is.",
    section: "Sandbox",
  },
  DESKTOP_BRIDGE_TEST_IPS: {
    schema: z
      .string()
      .optional()
      .transform((value, ctx) => {
        const entries = (value ?? "")
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean);
        for (const entry of entries) {
          const [address = "", bits, ...rest] = entry.split("/");
          const family = isIP(address);
          const max = family === 6 ? 128 : 32;
          const okBits = bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= max);
          if (!family || rest.length > 0 || !okBits) {
            ctx.addIssue({ code: "custom", message: `"${entry}" is not an IP address or a CIDR range` });
            return z.NEVER;
          }
        }
        return entries;
      }),
    description:
      "Comma-separated IPv4 and IPv6 addresses or CIDR ranges. A desktop app update check whose real client address is in the list gets the Tauri→Electron bridge on all three systems, whatever `DESKTOP_BRIDGE_MAC`, `DESKTOP_BRIDGE_LINUX` and `DESKTOP_BRIDGE_WINDOWS` say, so the first real updates can be made from one's own address before the switches go on. The address is the one the server finds for its rate limits (`x-forwarded-for` from the right, past `TRUSTED_PROXIES`); the proxy in front must set that header to the client alone. An entry that isn't an address or a range stops the server at boot. Empty (default): nobody.",
    section: "Sandbox",
    example: "203.0.113.7, 2001:db8::/48",
  },
  PERSON_APPS_ENABLED: {
    schema: z.stringbool().default(false),
    description:
      "Off by default. Lets agents with Desktop (`desktop:use`) and Run code inspect and operate apps on a person's connected computer via `agent-desktop` (ADR 0258: `apps_list`, `apps_read`, `apps_act`). While off, those tools are not offered and no agent can drive the person's desktop apps.",
    section: "Sandbox",
  },
  OPERATOR_API_TOKEN: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "Turns on the operator API (ADR 0056): a second listener on `OPERATOR_API_PORT` that serves `/api/operator/v1` to your own automation, called with this value as `Authorization: Bearer`. It reaches every workspace and account on the instance, so never publish that port or put it behind your reverse proxy. While it is set the server also keeps 90 days of events for it (sign-ups, sign-ins with their IP address, workspaces, agents, runs; metadata only). Unset (default): nothing listens there and nothing is recorded. Generate with `openssl rand -base64 48`.",
    section: "Operator",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  OPERATOR_API_READ_TOKEN: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "A second token for the operator API that only reads, for a caller that looks things up and changes nothing: accepted for `GET` requests alone, and never under `/review` (what a run or task did). Anything else it asks for is refused (403). It still reads every workspace's and account's names, emails and IP addresses, so keep it as private as the other. Needs `OPERATOR_API_TOKEN` and must differ from it. Unset (default): only `OPERATOR_API_TOKEN` is accepted. Generate with `openssl rand -base64 48`.",
    section: "Operator",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  OPERATOR_API_PORT: {
    schema: z.coerce.number().int().min(1).max(65535).default(3001),
    description:
      "Port of the operator API's listener, on the same `HOST`; only with `OPERATOR_API_TOKEN`. The compose file doesn't publish it: containers on the same Docker network reach it as `agentes:3001`.",
    section: "Operator",
  },
  SUPPORT_EMAIL: {
    schema: z.email().optional(),
    description:
      "Where people write to whoever runs this server, shown with a workspace's hold notice, its suspended screen and the workspace's own computer when something on it doesn't work, and in Support under the account: Support shows only with this or `SUPPORT_WHATSAPP` set. It is also where an agent's `contact_support` call sends its summary. Unset (default): they are told to ask the people who run the server.",
    section: "Operator",
    example: "support@example.com",
  },
  SUPPORT_WHATSAPP: {
    schema: z
      .string()
      .regex(/^\+?[0-9][0-9 ()-]{6,24}$/, "must be a phone number such as +55 11 99999-0000")
      .optional(),
    description:
      "WhatsApp number people reach whoever runs this server at, shown in Support under the account. Write it with its country code (`SUPPORT_EMAIL`'s companion): the apps open it as a chat (`wa.me`). Unset (default): Support shows no WhatsApp line.",
    section: "Operator",
    example: "+55 11 99999-0000",
  },
  DOUG_CLIENT_CODE: {
    schema: z
      .string()
      .regex(/^\d{3}$/, "must be a three-digit client code such as 064")
      .optional(),
    description:
      "This installation's client code, on a server a team runs for one client. The apps show it in Support, and an agent's `contact_support` and its email carry it, so whoever answers knows which installation to look at. It also names the client's folder under `clients/` of the source it was built from (`clients/064/`, ADR doug-0032): its `config.json` (today the product's name and the color the apps highlight; a color under 3:1 on either of the identity's stages is refused) and its `client.ts` (an `TALOSModule`) load at boot. A code with no such folder boots without overrides. Unset (default): no folder loads, and every server behaves the same.",
    section: "Operator",
    example: "064",
  },
  FEEDBACK_EMAIL: {
    schema: z.email().optional(),
    description:
      "For TALOS Cloud. Unset by default. The address the TALOS team reads feedback at: what people write in the apps' feedback form there, and what other servers send to its inbox (`POST /api/feedback/inbox`, there only), one email per message, nothing kept. A self-hosted server leaves it unset: its feedback goes to that team (`FEEDBACK_RELAY`).",
    section: "Operator",
    example: "feedback@example.com",
  },
  FEEDBACK_RELAY: {
    schema: z.stringbool().default(false),
    description:
      "Off by default: talos.app takes relayed feedback only once its `FEEDBACK_EMAIL` is set (docs/adr/doug-0044-talos-official-repo.md). On: what a person writes in the feedback form goes to the TALOS team, who make the app (`FEEDBACK_URL`), and the form says so. Only when someone presses Send, and only that message: their text, their name and address to answer them, the workspace's name, the app's version and the pictures they added, never a conversation (https://talos.app/docs/install-on-a-server#data). `false`: the apps show no form.",
    section: "Operator",
  },
  BUG_REPORTS_ORG_ID: {
    schema: z.uuid().optional(),
    description:
      "Unset by default. The workspace behind `/reportabug` (docs/adr/doug-0064-report-a-bug.md): whoever signs in there and sends a report joins it as a member and talks with `BUG_REPORTS_AGENT_ID` in their own DM. Make it a workspace only for this, whose members' base role reads nothing else. Needs `BUG_REPORTS_AGENT_ID`; with either unset the page says it isn't open here.",
    section: "Operator",
  },
  BUG_REPORTS_AGENT_ID: {
    schema: z.uuid().optional(),
    description:
      "Unset by default. The agent of `BUG_REPORTS_ORG_ID` that takes the reports from `/reportabug` (docs/adr/doug-0064-report-a-bug.md): its audience must take every member, and it fixes on its own computer and opens a pull request; merging stays an approval for a person.",
    section: "Operator",
  },
  BUG_REPORTS_GITHUB_TOKEN: {
    schema: z.string().min(1).optional(),
    secret: true,
    description:
      "Unset by default. A GitHub token that reads the pull requests of the repository `/reportabug`'s agent fixes, for when that repository is private (docs/adr/doug-0064-report-a-bug.md): without it GitHub answers nothing there, and no pull request reads as merged or in production, on the page or in the operator's `/bug-pulls`. Read access to pull requests and contents is enough.",
    section: "Operator",
  },
  FEEDBACK_INBOX: {
    schema: z.stringbool().default(true),
    description:
      "For TALOS Cloud. On TALOS's own servers, takes the feedback other servers send (`POST /api/feedback/inbox`) and mails each one to `FEEDBACK_EMAIL`, keeping nothing. `false` stops taking it. No other server has the route.",
    section: "Operator",
  },
  FEEDBACK_URL: {
    schema: z.url().default("https://talos.app/api/feedback/inbox"),
    description: "Where `FEEDBACK_RELAY` sends a feedback (as JSON in a POST).",
    section: "Operator",
  },
  LANDING_PAGE: {
    schema: z.stringbool().optional(),
    description:
      "Whether `/` shows TALOS's own landing page (the waiting list and the company request) to whoever isn't signed in. Unset: on only where `GOOGLE_RELAY_SERVE` is on, since only TALOS's public site serves that relay; elsewhere `/` opens sign-in, as a company's own server should. `true` or `false` decides it outright.",
    section: "Operator",
  },
  COMPANY_REQUESTS_NOTIFY_EMAIL: {
    schema: z.email().optional(),
    description:
      "Where a company's request from the page (`/empresas`, \"Quero o TALOS na minha empresa\") is emailed once its address is confirmed, to whoever runs this server. The installation's owner sees the same in the app, under Configurações › Pedidos de empresas. Needs email (`MILLIONSEND_API_KEY` or `SMTP_URL`); unset (default): only the app's notice.",
    section: "Operator",
    example: "you@example.com",
  },
  COMPANY_REQUESTS_RETENTION_DAYS: {
    schema: z.coerce.number().int().min(1).default(365),
    description:
      "Days a company's request from the page (`/empresas`) is kept after the team last moved it, while it is new, discarded or talking and never became a client (LGPD). After that it is deleted with everything it holds, the consent included; a request marked a client (`deployed`) and one already invited are kept, and so is one the person never confirmed past its link's expiry plus a week. At least 1: a value of 0 promised no retention at all, so the Policy's section 12 is left out. The form is self-hosting's own: TALOS's Cloud serves none, and the Policy says nothing of it there.",
    section: "Operator",
  },
  OPS_REPORT_EMAIL: {
    schema: z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.email()).optional()),
    description:
      "Where the daily stall-and-noise report goes, one address or several separated by commas: for each workspace, where agents stopped although someone waited on them and where they acted for nothing, over the previous UTC day and against the 7 days before it. Workspace names and counts only, never what anyone wrote. Needs email (`MILLIONSEND_API_KEY` or `SMTP_URL`). Unset (default): no report. `bun run report:autonomy` prints the same table at any time.",
    section: "Operator",
    example: "ops@example.com",
  },
  AUDIT_CHECKPOINT_SINK_URL: {
    schema: z.url({ protocol: /^https$/ }).optional(),
    description:
      "Where each workspace's daily audit checkpoint also goes (docs/adr/doug-0152-auditable-ai-governance.md): a POST of JSON with the workspace, the chain's last place and hash, the time, the Ed25519 signature and the server's public key, so a copy lives where this server can't rewrite it (an object-locked bucket's gateway, a mailer, a notary). Ids and hashes only, never what a row says. Unset (default): checkpoints stay in the database alone.",
    section: "Operator",
    example: "https://audit-sink.example.com/checkpoints",
  },
  BILLING_URL: {
    schema: z.url({ protocol: /^https$/ }).optional(),
    description:
      "Your billing service's address. With `BILLING_LINK_SECRET`, owners and admins get a Plan and billing page and buttons on billing holds and full workspaces that open it signed in. Unset (default): no billing anywhere.",
    section: "Operator",
    example: "https://billing.example.com",
  },
  ADMIN_COMMAND_KEY: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters; generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "Lets agents run a script as a computer's administrator (root) after a person who controls computers approves it on its card (`run_as_admin`, docs/adr/doug-0064-admin-commands.md). The server signs each approved script for one computer, once; the computer runs it only through its administrator door, set up with the key `admin-key <workspace or computer id>` prints. Unset (default): no `run_as_admin`.",
    section: "Operator",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  BILLING_LINK_SECRET: {
    schema: z
      .string()
      .min(32, "must be at least 32 characters; generate one with `openssl rand -base64 48`")
      .optional(),
    description:
      "Signs the link to the billing service (HMAC-SHA256, 5 minutes). The billing service holds the same value. Generate with `openssl rand -base64 48`.",
    section: "Operator",
    example: "<output of openssl rand -base64 48>",
    secret: true,
  },
  BILLING_HOLD_NEW_WORKSPACES: {
    schema: z.stringbool().default(false),
    description:
      "New workspaces start on a payment hold: their agents wait until the billing service lifts it. Needs `BILLING_URL`, `BILLING_LINK_SECRET` and `OPERATOR_API_TOKEN`.",
    section: "Operator",
  },
  AI_ACCOUNT_STAND_IN: {
    schema: z.stringbool().default(false),
    description:
      "Off by default. While an agent's AI account on a computer is at 90% of a window or at its plan's limit, another signed-in account of the same person and plan on that computer thinks for it, and its own takes over again when it resets (ADR doug-0003). A person's own backup order (Configurações › IA e uso) works without it. Not where each agent is its own system user. A provider may forbid this for its consumer plans (Google says so for personal Gemini plans): turning it on is your call.",
    section: "Operator",
  },
  SESSION_SCREENING: {
    schema: z.stringbool().default(false),
    description:
      "For TALOS Cloud. Unset by default. While a person is in control of an agent's screen, reads the screen's text to screen it for abuse (needs `OPERATOR_API_TOKEN`).",
    section: "Operator",
  },
  LOCAL_APPS: {
    schema: z.stringbool().default(false),
    description:
      "Off by default. Lets workspace members save HTML pages and HTML Live Blocks as installable Mini-Apps, run workspace starter apps, and call server-gated state/connector RPCs (docs/adr/doug-0133-mini-apps.md). Turn on only where you want installable Mini-Apps available.",
    section: "Operator",
  },
  MACHINE_PROVISIONING: {
    schema: z.enum(["off", "external", "server", "kiri", "docker"]).default("off"),
    description:
      "Where workspaces get their computer. `off` (default): people connect their own computers. `docker`: preallocated, isolated computers connect from their own Docker images using `DOCKER_ENROLLMENT_SHA256` (ADR 9015). `kiri`: each agent gets its own computer in a Kiri container (ADR 0279), stopped while idle so it consumes no CPU or memory and started again when work wants it; set `KIRI_AGENT_IMAGE` and, when the server itself runs in a container, `KIRI_SERVER_URL`. `server`: this server starts one sandboxed runner per workspace on its own host (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27), each agent in its own folder and, when the server runs as root on Linux, as its own OS user; set `SERVER_SANDBOX_DIR`. `external`: from a provisioner you run (ADR 0056 §10): every workspace without a ready computer is a request it reads on the operator API, its people see the computer being prepared, and it hands the computer a single-use code to connect with. People may still connect computers of their own under Settings › Devices: agents use them when they name them, but always live on the workspace's computer. `external` needs `OPERATOR_API_TOKEN`; `server`, `external`, `docker` and `kiri` can't be set with `HOST_COMPUTER_TOKEN`.",
    section: "Operator",
  },
  SERVER_SANDBOX_DIR: {
    schema: z.string().min(1).default("/var/lib/talos/sandboxes"),
    description:
      "With `MACHINE_PROVISIONING=server`: where each workspace's sandboxed runner keeps its home and its agents' folders, one folder per workspace (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27).",
    section: "Operator",
  },
  SERVER_SANDBOX_RUNNER: {
    schema: z.string().min(1).default("agentes-runner"),
    description:
      "With `MACHINE_PROVISIONING=server`: the runner command this server starts for each workspace (the same runner people install, the same protocol).",
    section: "Operator",
  },
  DOCKER_ENROLLMENT_SHA256: {
    schema: z
      .string()
      .regex(/^[a-f0-9]{64}(,[a-f0-9]{64})*$/)
      .optional(),
    description:
      "With `MACHINE_PROVISIONING=docker`, comma-separated SHA-256 digests of the one-time codes for dedicated computers. Give each computer only its own code. See docs/deploy-vertra-cloud.md.",
    section: "Sandbox",
    secret: true,
  },
  KIRI_SOCKET: {
    schema: z.string().min(1).default("/run/kiri/docker.sock"),
    description:
      "With `MACHINE_PROVISIONING=kiri`: Kiri's Docker Engine API socket. On Linux Kiri runs directly on the host kernel (`kiri.service`), so a stopped agent computer consumes no CPU or memory (ADR 0279).",
    section: "Operator",
  },
  KIRI_AGENT_IMAGE: {
    schema: z.string().min(1).default("ghcr.io/personed/talos-computer:edge"),
    description:
      "With `MACHINE_PROVISIONING=kiri`: the minimal image every agent's computer container runs. It contains the runner, XFCE/TigerVNC, agent-browser and Obscura, without the API server or Chrome.",
    section: "Operator",
  },
  KIRI_COMPUTER_MEMORY_MB: {
    schema: z.coerce.number().int().min(256).max(8192).default(512),
    description:
      "With `MACHINE_PROVISIONING=kiri`: the most memory one active agent computer may use, in MiB, swap included. A stopped computer uses none; raise this only for agents whose commands or pages need more.",
    section: "Operator",
  },
  KIRI_COMPUTER_CPU: {
    schema: z.coerce.number().min(0.1).max(8).default(0.75),
    description:
      "With `MACHINE_PROVISIONING=kiri`: how many CPUs one active agent computer may use, fractions included. On a 1 vCPU server the default leaves room for the API and the other services.",
    section: "Operator",
  },
  KIRI_SERVER_URL: {
    schema: z.url().optional(),
    description:
      "With `MACHINE_PROVISIONING=kiri`: the URL agent computer containers use to reach this server. Unset: the server's loopback/public URL, with loopback translated to `host.docker.internal`; set it when the containers should use another reachable address, normally the installation's public URL.",
    section: "Operator",
    example: "https://talos.example.com",
  },
  KIRI_STATE_DIR: {
    schema: z.string().min(1).default("/tmp/talos-kiri"),
    description:
      "With `MACHINE_PROVISIONING=kiri`: where the server briefly writes the archive that carries a single-use enrollment code into a new agent computer. The archive is removed after upload; the computer's persistent state is its Kiri volume.",
    section: "Operator",
  },
  SERVER_SANDBOX_IDLE_MS: {
    schema: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
    description:
      "How long a server-hosted or Kiri agent computer may stay unused before it is put in standby and stopped. Runs, screen views, browser handoffs, tasks and direct wake requests count as use. A stopped Kiri container consumes no CPU or memory and starts again when wanted.",
    section: "Operator",
  },
  CLI_SESSION_DEFAULT: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
    description:
      "`on`: an agent made from now on runs as a CLI session (docs/adr/doug-0068-agent-as-cli-session.md), unless its workspace turned that off in its settings. `off` (default): new agents don't, whatever the workspace says; existing agents never change.",
    section: "Operator",
  },
  LAB_PATH_DEFAULT: {
    schema: z.enum(["off", "free"]).default("off"),
    description:
      "Where a workspace that hasn't chosen lets its cheap API models (DeepSeek V4.1 Flash) run as OpenCode's CLI on the agent's computer, as a CLI session (docs/adr/doug-0109-cheap-models-lab-path.md). `free`: on OpenCode's free models, which need no key and may train on what they're sent, so set it only where that is acceptable for every workspace that follows it. `off` (default): they stay on the API; with a server that was on `free`, an agent this default moved goes back at its next run. A workspace's own setting wins; an agent a person moved or put back on the API is left where they put it.",
    section: "Operator",
  },
  TELEMETRY: {
    schema: z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
    description:
      "Send anonymous usage statistics to TALOS once a day: counts such as people, agents, machine sizes, AI tokens used and how much data the agents' browsers send and receive. Never messages, files, names or sites. `off` stops it, whatever the switch in Settings → General says (the installation's owner can turn it off there too). `docker compose run --rm agentes telemetry` prints exactly what would be sent (https://talos.app/docs/install-on-a-server#data).",
    section: "Usage report",
  },
  TELEMETRY_INVITE: {
    schema: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/)
      .optional(),
    description:
      "The code of the TALOS invitation this server was installed from (the setup's `--invite`, from the install email). The usage report carries it, so the team that invited you sees this server's counts (workspaces, people, agents) beside your invitation: still never a name, message or file. Unset (default): the report is anonymous. Nothing is sent while `TELEMETRY` is `off`.",
    section: "Usage report",
  },
  TELEMETRY_URL: {
    schema: z.url().default("https://painel.talos.app/v1/report"),
    description:
      "Where the usage report is sent (the report as JSON in a POST). Default: TALOS's own panel (docs/adr/doug-0055-plug-and-play-install.md).",
    section: "Usage report",
  },
  INSTALL_MODE: {
    schema: z.enum(["docker", "native", "desktop"]).optional(),
    description:
      "How this server was installed, as the usage report says it: `docker`, `native` or `desktop`. The desktop app sets it, and `agentes-server` (no Docker) when it isn't set. Unset: `docker` inside a container, else `native`.",
    section: "Usage report",
  },
  LOG_LEVEL: {
    schema: z.enum(["debug", "info", "warn", "error"]).default("info"),
    description: "Minimum log level written to stdout.",
    section: "Observability",
  },
  LOG_FORMAT: {
    schema: z.enum(["json", "gcp"]).default("json"),
    description:
      "How each log line is written. json: time, level and msg. gcp: time, severity and message, the fields Google Cloud Logging reads.",
    section: "Observability",
  },
  SENTRY_DSN: {
    schema: z.string().regex(DSN, DSN_MESSAGE).optional(),
    description:
      "Error reports from this server to a Sentry-compatible server: the DSN of a project there. Each report holds the error, its stack, the release and internal ids, never message content, emails, IP addresses, cookies or tokens (https://talos.app/docs/install-on-a-server#data). Unset (default): no reports, and the reporting code isn't loaded.",
    section: "Observability",
    example: "https://<key>@errors.example.com/1",
    secret: true,
  },
  SENTRY_WEB_DSN: {
    schema: z.string().regex(DSN, DSN_MESSAGE).optional(),
    description:
      "The same for the web and desktop apps: every browser that opens this server gets this DSN (a browser DSN is public by design) and reports its own errors there. Unset (default): browsers report nothing and load no reporting code.",
    section: "Observability",
    example: "https://<key>@errors.example.com/2",
  },
  SENTRY_MOBILE_DSN: {
    schema: z.string().regex(DSN, DSN_MESSAGE).optional(),
    description:
      "The same for the phone app, so its reports land in a project of their own. Unset (default): the phone app reports where `SENTRY_WEB_DSN` says, and nowhere without it.",
    section: "Observability",
    example: "https://<key>@errors.example.com/3",
  },
  SENTRY_ENVIRONMENT: {
    schema: z.string().min(1).max(64).default("production"),
    description: "The environment error reports are filed under (`production`, `staging`).",
    section: "Observability",
  },
  LEGAL_DRAFT: {
    schema: z.stringbool().default(true),
    description:
      'Whether the Terms of Use and the Privacy Policy (`/termos`, `/privacidade`) carry the "draft, subject to legal review" notice. Default `true`: set it to `false` once a lawyer has reviewed the documents. The notice also shows, whatever this says, while any of the `LEGAL_COMPANY_*`, `LEGAL_DPO_*` or `LEGAL_SERVER_LOCATION` fields is still unset.',
    section: "Legal",
  },
  LEGAL_COMPANY_NAME: {
    schema: z.string().trim().min(1).max(200).optional(),
    description:
      "Legal name of the company that runs this installation, shown in the published Terms of Use and Privacy Policy (`/termos`, `/privacidade`) and in the Data Processing Addendum. Setting it also makes those pages the sign-in screen's Terms and Privacy links, when `TERMS_URL` and `PRIVACY_URL` are not set. Unset (default): the pages show `[a preencher]` where it belongs, which is how they read as a draft.",
    section: "Legal",
    example: "Padaria Aurora Serviços Ltda.",
  },
  LEGAL_COMPANY_TAX_ID: {
    schema: z.string().trim().min(1).max(40).optional(),
    description: "The company's CNPJ, shown with its legal name in the Terms of Use. Unset (default): `[a preencher]`.",
    section: "Legal",
    example: "00.000.000/0001-00",
  },
  LEGAL_COMPANY_ADDRESS: {
    schema: z.string().trim().min(1).max(300).optional(),
    description:
      "The company's registered address, shown with its legal name in the Terms of Use. Unset (default): `[a preencher]`.",
    section: "Legal",
    example: "Rua das Flores, 100, São Paulo, SP",
  },
  LEGAL_DPO_NAME: {
    schema: z.string().trim().min(1).max(200).optional(),
    description:
      "Name of the company's data protection officer (encarregado, LGPD), shown in the Privacy Policy and in the rights it lists. Unset (default): `[a preencher]`.",
    section: "Legal",
    example: "Ana Lima",
  },
  LEGAL_DPO_EMAIL: {
    schema: z.email().optional(),
    description:
      "The data protection officer's e-mail address, where people ask to exercise their LGPD rights. Shown in the Privacy Policy and as a link there. Unset (default): `[a preencher]`.",
    section: "Legal",
    example: "dpo@example.com",
  },
  LEGAL_SERVER_LOCATION: {
    schema: z.string().trim().min(1).max(200).optional(),
    description:
      "Where the Customer's installation and its data sit, as the Privacy Policy says it (a country and region, or the data center). Unset (default): `[a preencher]`.",
    section: "Legal",
    example: "Brasil (São Paulo)",
  },
  LEGAL_BACKUP_RETENTION_DAYS: {
    schema: z.coerce.number().int().min(0).default(14),
    description:
      "Days the Privacy Policy says the installation's database backups are kept. Keep it equal to the `backup` service's `BACKUP_RETENTION_DAYS`. 0 = the Privacy Policy gives no number and says backups are kept until the backup bucket's own rules delete them. The paragraph shows only when `S3_BACKUP_BUCKET` is set.",
    section: "Legal",
    example: "14",
  },
  LEGAL_LOG_RETENTION: {
    schema: z.string().trim().min(1).max(120).optional(),
    description:
      "How long the Privacy Policy says this installation keeps its technical logs, in words (for example, `90 dias`). Unset (default): `[a preencher]`, since how long logs live depends on the server and the log collector.",
    section: "Legal",
    example: "90 dias",
  },
} satisfies Record<string, EnvVarDefinition>;

export type EnvVarName = keyof typeof envVars;

export const configSchema = z.object(
  Object.fromEntries(Object.entries(envVars).map(([key, def]) => [key, def.schema])) as {
    [K in EnvVarName]: (typeof envVars)[K]["schema"];
  },
);

/**
 * `AGENTES_SECRET` is always the master secret once loaded (`loadConfig` reads `TALOS_SECRET` into it): the code keeps
 * the original project's name, so merges from it stay clean.
 */
export type Config = Omit<z.infer<typeof configSchema>, "AGENTES_SECRET"> & { AGENTES_SECRET: string };
