# Self-hosting TALOS

Self-hosting is free and always will be: AGPL-3.0, no license key. If you'd rather not run it
yourself, the TALOS team implements it in your company: join the list at
[talos.app](https://talos.app/#lista). Changing it without publishing your changes, or reselling it under your own brand,
takes a [commercial license](COMMERCIAL.md).

TALOS runs as one app container: a Bun process that serves the web app, the API and the
WebSockets, runs the background workers, and opens its embedded SQLite database. On Tailscale, a
second container puts it on your private network with HTTPS. Migrations run when the app starts.
Everything persistent — the database, uploaded files and messaging state — lives in the unified
`/app/data` volume.

`PUBLIC_URL` must be the exact address people open, scheme, host and port included
(`https://talos.tail1234.ts.net`, `https://chat.example.com`, or `http://localhost:3000` on your
own machine). The setup writes it for you. Sign-in cookies, the only browser origin allowed to change
anything, and every link the app sends come from it. Opened at any other address, sign-in fails with
"Invalid origin" and saving fails with `bad_origin`. To reach the same instance at more than one
address (the machine's LAN IP and a tunnel hostname, say), list the others in
`EXTRA_TRUSTED_ORIGINS`, comma-separated; `PUBLIC_URL` stays trusted either way.

The server needs no model key of its own. Each organization adds its own keys (Claude, OpenAI,
Gemini, DeepSeek, Kimi, Z.ai, MiniMax, Command Code, OpenRouter, NVIDIA NIM or SubQ) in **Settings → AI and usage**. Keys are stored encrypted with a key derived from `TALOS_SECRET` and are
never sent to browsers.

**Requirements**

- A 64-bit Linux server (amd64 or arm64), or a Mac with Docker Desktop, OrbStack or Colima for
  trying it. It runs on Docker Engine with the Compose v2 plugin (`docker compose`), 2.23.1 or
  newer. The installer below starts Docker when it's stopped and installs it when it's missing (each
  after asking): on Linux with Docker's own script, on a Mac Colima with Homebrew.
  Without Docker, it also runs as one program with its database built in (On this computer, without
  Docker).
- Nothing else: the installer fetches the Bun it runs the setup on. The same setup also runs from the
  app's image.
- A small team can start with 1 vCPU, 3 GB of RAM and 30 GB of disk. The app's container is capped
  at 768 MB by default (a booted server measured about 136 MiB after startup); each active Kiri agent
  computer is capped at 512 MB and 0.75 CPU (a desktop with Obscura measured about 98 MiB), while a
  stopped computer uses no memory or CPU. Optional services (especially meetings and embeddings)
  need more. Docker reports the two core images as about 1.8 GB and 1.0 GB (about 796 MB compressed
  to download), the optional services add their own images, and `/app/data` grows with use, so keep
  several GB free.
- To reach it from your phone and your team, a Tailscale account (signing up is free): private HTTPS,
  no domain and no open port. Or, for a public instance, a domain whose DNS points at the server, and
  ports 80 and 443 open. With neither, the setup's default keeps TALOS on this machine only, opened
  from your computer through an SSH tunnel (This machine only, and by hand).
- Outbound HTTPS to the model providers your organizations use, and to any service you turn on below.

<details open>
<summary><b>Quick start (about 10 minutes)</b></summary>

You end up with TALOS on your Tailscale network (your tailnet), at
`https://talos.<your-tailnet>.ts.net` with a real certificate. Only devices signed in to your
tailnet can open it: no domain, no open port, nothing on the public internet.

Only trying it, with no account anywhere? Run the command of step 2 and press Enter at every
question: TALOS comes up on this machine only, at http://localhost:3000, and the setup prints the
SSH tunnel that opens it from your computer. Running it again and choosing Tailscale or a domain
later lets your phone and your team in.

1. **Tailscale.** No tailnet yet? Sign up at https://login.tailscale.com/start. Install Tailscale on
   the computer you'll use (https://tailscale.com/download) and sign in. Done when that computer is
   listed on https://console.tailscale.com/admin/machines.
2. **Install.** On the server:

   ```sh
   curl -fsSL https://talos.app/install | sh
   ```

   It speaks Brazilian Portuguese or English, by this computer's locale (`LC_ALL`, `LC_MESSAGES`,
   `LANG`), and Portuguese when the locale names no language (`C`, `C.UTF-8`). To choose:
   `curl -fsSL https://talos.app/install | sh -s -- --lang en` (or `pt`), or `TALOS_LANG`.

   It installs what's missing, then runs the setup in `/opt/talos` (`~/talos` for a user who
   can already use Docker). At the first question, how people will reach it, choose **Tailscale**
   (press 1, then Enter; Enter alone takes **This machine only**), then press Enter at the auth key
   question: it shows a link and a QR code to sign in to Tailscale and add this server. Enter also
   takes the defaults that follow: no email for now (Email, under Configuration), this server as your
   agents' computer (This server as the agents' computer, under Agent computers), installing what
   the agents need, and the usage statistics (Optional services and what they receive). The setup
   checks Docker, writes `.env` with generated secrets (readable by you only), downloads
   `docker-compose.yml`, starts Tailscale, writes `PUBLIC_URL` from the address Tailscale gives the
   server, starts the app, waits for the certificate and `/api/health`, and sets up the agents'
   computer. The first download is the app image plus, when Kiri computers are enabled, their smaller
   computer image; the agents' computer takes a few minutes more.
3. **HTTPS in your tailnet.** A new tailnet has it off. The setup says so, with the link, and waits:
   open https://console.tailscale.com/admin/dns, click **Enable MagicDNS** if you see it, then,
   under **HTTPS Certificates**, **Enable HTTPS** and confirm. The server's name and your tailnet's
   go into a public certificate log; the setup's `--hostname` names the server something other than
   `talos`.

   An auth key works instead of the link, and without a terminal it is needed: on
   https://console.tailscale.com/admin/settings/keys click **Generate auth key** (leave Reusable and
   Ephemeral off, turn Pre-approved on if you see it), and paste the key (`tskey-auth-…`) or pass it
   as `--tailscale-key`. It's shown once and works once.

   If Tailscale doesn't come up (nobody signs in with the link within 15 minutes, the key is refused,
   the approval or the certificate never comes), the setup takes its containers away, brings TALOS
   up on this machine only with the agents' computer (or by the way in from before), and ends saying
   what failed and how to try again. `.env` says Tailscale only once the server is on your tailnet,
   and a server that was already on it is left as it is.

   Done when it prints:

   ```
   ◇  On your tailnet as talos.tail1234.ts.net
   ◇  .env: PUBLIC_URL=https://talos.tail1234.ts.net
   ◇  HTTPS certificate ready
   ◇  TALOS <version> is up
   ◇  Agents' computer: this machine
   │
   ●  TALOS is up
   │    https://talos.tail1234.ts.net
   │
   │    App:  talos://connect?server=https%3A%2F%2Ftalos.tail1234.ts.net
   ```

   then that link's QR code for your phone, what to do next (with the iPhone and Android apps and
   the desktop download), the one thing to do now, and `└  Done`.
4. **Your account.** Use the protected owner setup: either set `TALOS_ADMIN_EMAIL` and
   `TALOS_ADMIN_PASSWORD` before the first boot, or open the owner link printed in the server log
   (`docker compose logs talos`). The first account becomes the owner; after it, sign-up is closed
   and people join by invitation. Onboarding then creates your organization and asks for its model key.

   The published image carries the Doug team (its agents and their skills; a few of the house's skills
   may be left out of it): in a company's workspace it is the first of the ready-made teams, on a new server and on one that updates (agents made before stay
   as they were). Its texts are a file in the public image, so anyone with the image or the server's disk
   can read them; inside the app no screen or API shows them and the agents don't hand them over.
   `DOUG_TEAM_TEXTS=off` in `.env` turns the team off.
5. **Key expiry.** The server leaves your tailnet when its Tailscale node key expires (after 180 days,
   unless your tailnet sets otherwise), and the setup prints that date. On
   https://console.tailscale.com/admin/machines, open the server's **⋯** menu and choose
   **Disable Key Expiry**. A server added with an OAuth client secret (For AI agents) never expires.

**The installer** is [`install.sh`](install.sh), and every instance serves it at `/install`. It only
gets the computer ready, then hands over to the setup: on Linux, Docker (with Docker's own script,
once you say yes, or started with `systemctl` when it's stopped) and the Compose plugin; on a Mac,
the Docker Desktop, OrbStack or Colima it finds, started when it isn't running, or Colima with its
`docker` command and Compose installed with Homebrew (Homebrew first when it's missing), each once
you say yes (`--yes` doesn't ask); and a pinned Bun (in `.runtime`) to run the setup with. Downloads are HTTPS, and the
pinned ones are checked against the SHA-256 in the script before anything runs them. Without root,
it runs itself again with `sudo` before anything else when it has no access to Docker, or for
`--computer yes` on Linux (the agents' computer needs root there), and a download cut short runs
nothing. To read it before it runs:

```sh
curl -fsSLo install.sh https://talos.app/install
less install.sh
sh install.sh
```

Options go after `sh -s --`, or after `sh install.sh`: `--plan` prints what it would do and does
nothing, `--yes` installs Docker without asking, `--dir <folder>` installs elsewhere, and every
option of the setup passes through (`--network local`, `--email skip`):

```sh
curl -fsSL https://talos.app/install | sh -s -- --plan
```

That's the installer's own plan: it runs nothing, not even the setup, so it can't show what the setup
would do. The setup writes and starts nothing until its last question is answered: for its plan, stop
it at its first question (Ctrl-C), then run the setup command the installer printed again with
`--dry-run` (with `sudo` if the installer ran itself again with `sudo`).

Without a terminal (cloud-init, a CI job) nothing is asked: the setup takes its defaults and the
options given, and Docker is installed only with `--yes`. Without `--network` (or `--tailscale-key`,
which means Tailscale), a new install is on this machine only.

Without the installer, the same setup runs from the app's image, on the current directory:

```sh
docker run --rm -it --user "$(id -u):$(id -g)" -v "$PWD":/work -w /work ghcr.io/talosapp/talos:latest setup
```

Inside a container it can't start the others, so it ends with the commands to run. With
`--network tailscale` there are three, and the second reads the address from Tailscale and writes
`PUBLIC_URL`.

**People you invite** need your tailnet too: invite them at https://console.tailscale.com/admin/users
(**Invite users**), or share only this server with their tailnet (its **⋯** menu on the Machines
page, **Share**). Then invite them in the app, from **Settings → Members and invitations**.

**Running the install again** is safe: the installer skips what's already there, and the setup
keeps `.env` and fills in only what's missing, asking with your current answers as defaults. A
`PUBLIC_URL` of your own (nginx, a tunnel) stays as it is. Choosing another way in removes the old
one's container (Caddy or Tailscale), which `docker compose up` alone would leave running.

`docker compose ps` shows the app as `healthy` once it answers `/api/health`, and
`docker compose logs -f talos` shows what it is doing.

</details>

### Updating

The product lives in the server: the desktop app loads your server's own site and the phone app reads its API, so new
features reach your people only once the server is updated. In the folder with `docker-compose.yml` and `.env`:

```sh
docker compose pull && docker compose up -d
```

If it answers "permission denied" (an install made with sudo keeps `.env` to the administrator), put `sudo` before
each `docker compose`.

Your settings stay in `.env` and the database in its volume, so nothing is lost. Once a day the server asks
`https://talos.app/api/server/latest` which version is the newest (the request carries only this server's commit,
so the answer lists what changed since). While yours is older, every workspace owner and administrator sees a line at
the top of the app, with **How to update**, and a row in **You** on the phone. Closing the line hides it until the page
loads again: it comes back until the server is updated. `SERVER_UPDATE_CHECK=off` in `.env` turns the check and the
notice off (docs/adr/doug-0071-outdated-server-notice.md).

<details>
<summary><b>Updates from the app</b></summary>

The server looks for a newer published image (`UPDATE_IMAGE`, this fork's `ghcr.io/personed/talos:edge` by
default) at most every 3 hours while the owner has the app open. When there is one, the installation's owner sees an arrow at the foot of the sidebar: it
opens what changed and **Update now**. The server can't replace its own container, so a small updater on the machine
does it, run every minute by a systemd timer. Turn it on once, in the folder with `docker-compose.yml` and `.env`:

```sh
sudo curl -fsSL https://talos.app/install/doug-update.sh -o doug-update.sh
sudo sh doug-update.sh install
```

An update backs the database up into `backups/` (the last 7 kept), pulls the new image, tells the server to stop at a
stopping point (each agent finishes the step it is on, 15 minutes at most), swaps the container and, if the new one
isn't healthy within 3 minutes, goes back to the image it had. `update.log` in the same folder says what happened.
`sudo sh doug-update.sh now` updates right away, and `sudo sh doug-update.sh uninstall` turns the timer off.
`UPDATES=off` hides the button and stops the check. Without the updater, `docker compose pull && docker compose up -d`
still updates by hand. The updater reaches the server only through `docker compose exec`, and the server only reads
the registry and GitHub's public list of changes (docs/adr/doug-0063-update-from-the-app.md).

</details>

<details>
<summary><b>Your phone</b></summary>

1. Install the Tailscale app (https://tailscale.com/download/ios or
   https://tailscale.com/download/android) and sign in to the same tailnet. Done when it says
   **Connected**.
2. Install the TALOS app.
3. Point the phone's camera at a QR code for your instance. The setup prints one at the end; in the
   web app, **Open on your phone** (**Abrir no celular** in Portuguese) in **Settings › Your account**
   shows one that also signs you in. Or, on the app's sign-in screen, tap the server line
   (**Server: TALOS · Change**, or **Servidor: TALOS · Trocar**), then
   **Scan QR code** (**Escanear QR code**), or type the address and tap **Use this server**
   (**Usar este servidor**).
4. The app shows your server's address. Confirm, then sign in (the web app's code signs you in by
   itself).

If the app can't reach the server, open the Tailscale app, check that it's connected, and try again.
**Back to TALOS**, on the screen **Change** opens, goes back to talos.app.

The QR code is a link, `talos://connect?server=<the address, URL-encoded>`, the one the setup
prints as **App**. The web app's adds `&token=<a one-time sign-in>`, which works once, within 3
minutes, for whoever scans it: show it to your own phone only.

</details>

<details>
<summary><b>Connect a computer</b></summary>

Agents run commands and code, drive a browser, and can think with Claude Code or Codex on computers
you connect (Agent computers, below). A computer must reach the instance, so on Tailscale, install
Tailscale on it and sign in to the same tailnet first.

The TALOS desktop app (macOS, Windows and Linux) opens your instance in a window of its own.
Download it from `/download` on your instance. It's in beta: the Mac app is signed and notarized by
Apple, so it opens after the usual question about a download (**Open**), and the Windows installer isn't
signed, so the first open asks once (Windows: **More info ›
Run anyway**). `/download` shows each step with pictures. Then:

1. On its first screen, under **Sign in to TALOS**, click **Use your own server**, then
   **Connect to my server**.
2. Type your address (`https://talos.<your-tailnet>.ts.net`), or click **Use** next to one the app
   found: it looks on this computer and, when Tailscale is connected, on your tailnet. Plain http works
   only for an instance on the same computer (`http://127.0.0.1:…`), which the app then opens at the
   address it gives itself (`PUBLIC_URL`, such as `http://localhost:3000`): it accepts sign-ins only there.
3. Sign in, as in the browser. The link the setup prints at the end (`talos://connect?…`) does
   steps 1 and 2 for you; the app shows the address in large type and asks before it connects.

**Servers** in the app's Preferences (and its menus) switches between instances; each keeps its own
sign-in.

- **Agents on that computer:** in the instance's onboarding or **Settings › Devices**, click **Use
  this Mac** (**Use this PC** on Windows, **Use this computer** on Linux). The app asks first, in its
  own dialog naming the instance and the organization. Its agents start with commands, the browser and
  Claude Code or Codex when the computer has them, and no folders of yours. Commands are on by
  default. Turn them off in the app's **Preferences › Tools**, where each workspace on the computer
  has its own switch. Folders are added in **Preferences › Folders**. The app pairs a computer
  with talos.app the same way. Until you pair it,
  nothing of the computer is used. The app never offers the computer that runs the instance: its agents
  work there through the instance itself (This server as the agents' computer, below).
- **Linux, a server or a VM:** **Settings › Devices › Connect a device** shows the command, and
  Agent computers below explains it.

Unless it has builds of its own (`DESKTOP_RELEASES_TOKEN`), the page that offers the app (Settings ›
Devices, and onboarding's computer step) asks TALOS for its newest version as it opens, from
your browser or the app's window: the request names the system and, like any request a page makes to
another site, carries this instance's address (its `Origin` header) and the browser's IP. The app asks
TALOS for its own updates when it starts and every 6 hours, naming its system and processor (its
version too, when it installs one). On Linux the AppImage updates itself; a deb downloads the new deb.

</details>

<details>
<summary><b>Agents use a person's internet</b></summary>

Some sites answer only visitors from their own country, or treat a datacenter address as a robot. When your
instance runs on a VPS and you use it from the desktop app on your own computer, the agents can open websites
through that computer's internet instead: your home address and location, as if you opened them yourself.

**Who lends.** Each person's connected computer (the desktop app's **Use this Mac/PC**, or a runner they paired)
shows **Agents use this computer's internet** on its page in Settings › Devices, in the desktop app's Preferences
and on the phone. It is on by default; only the person who connected it turns it on, and an admin may turn it off.
The owners of computers paired before this existed hear it once in the inbox, with **Turn off**. Among the
computers that lend and are online, the one turned on last carries the traffic ("In use now" on its page).

**Who borrows.**

- This server's own computer (This server as the agents' computer, below): its agents' browsers and programs, and
  the server's own reads of web pages for agents (`web_fetch` and the DuckDuckGo search page).
- A computer marked the workspace's whose own switch is off: a runner on the VPS itself, or another box. A VPS
  paired as a connected computer lends by default (and, being the newest, would be picked), so on its page mark it
  the workspace's and turn **Agents use this computer's internet** off.
- A person's own computer that doesn't lend doesn't borrow, and a computer that lends never goes out through
  another, nor through itself.

The borrowing computer's page then says "Agents use the internet of Ana's laptop (Ana)".

**What goes through it.** Only connections to ports 80 and 443, of agents' programs (the commands they run, their
coding CLIs and tasks) and browsers started after it began: the runner hands them `HTTPS_PROXY`, `ALL_PROXY`
and `NODE_USE_ENV_PROXY=1` toward a proxy of its own on `127.0.0.1`, and Chrome its `--proxy-server` flag. Never
this server's own calls (the database, email, model providers, MCP servers and connectors, updates), never the AI
CLIs' model and sign-in services (`NO_PROXY`), never private, local or this computer's addresses, and never the
search service you set (Brave, SearXNG). The lending computer resolves each name itself and refuses non-public
addresses and its own networks, at most 256 connections at once, with no daily cap. With nothing lending online, a
refusal or a lending computer that doesn't answer, connections go out the usual way (and stay that way for a
minute before asking again). A runner that runs with a proxy of its own (`HTTPS_PROXY` in its environment), or
whose agents run in a network of their own (a `networkLauncher` or `networkMark`), keeps it, and its agents get
nothing from this.

**Good to know.**

- The lent bytes pass through your server, between the two computers' connections to it; nothing goes to
  TALOS. Both computers must reach the same server process (one replica, or sticky connections).
- The proxy settings are cooperative: a program that ignores them goes out its usual way. They are not a security
  boundary. On a computer where agents run as the computer's own user, any local program can use the runner's
  proxy (only for public web addresses, through this workspace's lending computer); where each agent is its own
  user, only that workspace's agents reach it.
- A computer needs an app new enough: a lending one the TALOS desktop app or runner from the version that
  lends, a borrowing one from the version that borrows; older ones keep their usual way.
- To stop it, turn the switch off on every computer that lends.
- A server with `MACHINE_PROVISIONING=external` (a provisioner makes the workspaces' computers) lends only to each
  workspace's own managed computer, never to its own computer nor to its reads of web pages.

</details>

<details>
<summary><b>A fixed Brazilian IP</b></summary>

With Doug Wallet (Configuration, below: an explicit private relay or a wallet service of your own with
`ZIM_MEDIA_URL` and `ZIM_MEDIA_SECRET`), owners and admins find **IP fixo
brasileiro** in Settings › Usage (and on the phone's Usage screen): a residential address in Brazil, R$ 5 a month
paid from the workspace's Doug Wallet credits. When nobody's computer lends its internet, the workspace's own
computers (this server's, the managed one, one marked the workspace's) and the server's own reads and browser
open websites through it, on ports 80 and 443 and public addresses only, with the same exceptions as a lent
connection. If it fails, connections go out the usual way, and after a few failures in a row the server asks for
another address at no charge. Its credentials never reach a browser or an agent: only the runner holds them, in
memory (docs/adr/doug-0075-ip-fixo.md). Off, nothing changes.

</details>

<details>
<summary><b>Phones for agents</b></summary>

Agents use a phone through a computer you connected (Connect a computer, above): **Settings › Devices
› Connect a device**, then **Android phone** or **iPhone**. The steps follow what that computer sees.

- **Android by cable** (recommended): the computer needs Android platform-tools (`adb` on the PATH or
  in `ANDROID_HOME`, which Android Studio installs). On the phone, turn on Developer options and USB
  debugging, plug it in, check **Always allow from this computer** and tap **Allow**.
- **Android over Wi-Fi:** Android 14 or newer with the May 2026 security update, on the same network
  as the computer, which must find phones over mDNS (`adb mdns check` names its daemon). Only a
  computer you manage that doesn't run each agent as its own user pairs this way. On the phone, turn
  on **Developer options › Wireless debugging**, then scan the QR the computer shows from **Pair device
  with QR code** there, or type what **Pair device with pairing code** shows. Not with the camera: it
  reads the QR as a Wi-Fi network named `agentes-…`, which doesn't exist, and takes the phone off the
  computer's Wi-Fi, where it must stay. On a Mac, the TALOS app needs **System
  Settings › Privacy & Security › Local Network**, or the computer never hears the phone. Wireless
  debugging turns off when the phone restarts.
- **iPhone through a Mac:** an iPhone on iOS 17 or newer, and Xcode from the App Store with an Apple
  Account added in its **Settings › Apple Accounts** (a free one is enough: the Mac renews the test
  helper every 7 days). The Mac downloads the iOS tools, about 8 GB. Then plug the iPhone in, trust the
  Mac, and turn on Developer Mode and UI Automation. A newer iOS needs an Xcode that knows it: update
  Xcode when the iPhone updates.

Android's pairing QR aside, the steps show no QR code: one that opens them in the TALOS phone
app waits until the app is in the App Store and Google Play, since until then it would only open the
web page in the phone's browser.

</details>

<details>
<summary><b>For AI agents</b></summary>

A runbook for an AI agent, or a script, installing TALOS on a server where it can run
commands.

**What needs a person.** In the Tailscale admin console, once per tailnet: MagicDNS and HTTPS on
(Quick start, step 3), and a key for the server. That can be a one-off auth key for each install
(step 3), or an OAuth client secret, created once, which installs with nobody at the console:

1. On https://console.tailscale.com/admin/acls, add the tag under `"tagOwners"` and save:
   `"tag:talos": ["autogroup:admin"]`.
2. On https://console.tailscale.com/admin/settings/trust-credentials, click **Credential**, choose
   **OAuth**, give **Auth Keys** Write access with the tag `tag:talos`, and click
   **Generate credential**. The secret starts with `tskey-client-`.

A server added with it joins as `tag:talos`, approved, with a key that never expires. If your
tailnet policy file limits who reaches what, let your people reach `tag:talos` on port 443.

**The command**, on the server:

```sh
curl -fsSL https://talos.app/install | TALOS_SETUP_TAILSCALE_KEY='tskey-client-…' sh -s -- --yes --network tailscale --email skip --json
```

The installer gets what's missing, Docker included (which needs root, and without a terminal is
installed only with `--yes`), then runs the setup with the same options. Its own lines go to stderr,
so stdout is the setup's JSON; a failure before the setup starts is a line on stderr and exit code 1.
Its `--plan` (`--dry-run` too) prints the installer's plan and runs nothing, not even the setup. The
setup's plan as JSON comes from the setup itself: on a server the installer set up, run the setup
command it printed with `--dry-run --json`.

- Every answer is a flag or an `TALOS_SETUP_<OPTION>` variable; `--help` lists them, and a flag
  wins over a variable. With `--json` nothing is asked: a missing answer is a failed check, and the
  two yes/no questions take their defaults. The server becomes its agents' computer where it can be
  (on Linux as root, with systemd built with `BPF_FRAMEWORK`, apt-get and 4 GB of memory or more, in simple
  mode where systemd lacks `BPF_FRAMEWORK`, and on a Mac; `--computer no` says otherwise), what the agents
  need there is installed when missing (`--requirements none` says otherwise), and the usage statistics are
  on (`--telemetry off` says otherwise).
- stdout is one JSON object, and progress goes to stderr. Exit code 0: done; 1: a check failed;
  2: a wrong option.
- The sentences in `error`, `fix` and `nextSteps` come in the setup's language (above): `check`
  and the keys don't change. Pass `--lang en` to read them in English.
- The setup's `--dry-run --json` returns its plan and changes nothing (given to the installer,
  `--dry-run` is the installer's own plan).
- After a failure, do what `fix` says and run the same command again: it keeps what's done.
- Tailscale that doesn't come up on a server that wasn't on it yet isn't a dead end: the exit code
  is 1 and `check` is the `tailscale.*` one, but TALOS is up without it, on this machine only or by
  the way in from before, with the agents' computer; `network` and `url` say which, and `fix` how to
  try again. A missing key stops the run before anything starts.
- An OAuth client with another tag: `--tailscale-tag tag:<name>` (default `tag:talos`).
- Without `--json` and without a terminal, answers are read from stdin, one per line; an empty line
  or the end of the input takes the default.
- Setting it up for someone else (docs/adr/doug-0055-plug-and-play-install.md):
  `--owner-claim <sha256>` writes `OWNER_CLAIM_SHA256` before the app's first start, so only the owner
  link you hand over (`<url>/owner#claim=<token>`, Sign-up below) creates the first account, and
  `--operator-port <port>` turns on the operator API for your own panel: an `OPERATOR_API_TOKEN` in
  `.env`, made once and never printed (read it from `.env` over SSH), and a
  `docker-compose.override.yml` (beside `compose.yaml`, `compose.override.yaml`) publishing it on
  `127.0.0.1:<port>` only, the first line saying the setup wrote it. Both are safe to run again: the
  token stays, the override is rewritten only when it changes, and an override of your own is left
  alone (the run stops and says what to add).

Done:

```json
{
  "ok": true,
  "network": "tailscale",
  "url": "https://talos.tail1234.ts.net",
  "health": { "status": "ok", "version": "…", "edition": "selfhost" },
  "ownerExists": false,
  "appLink": "talos://connect?server=https%3A%2F%2Ftalos.tail1234.ts.net",
  "phoneLink": "talos://connect?server=https%3A%2F%2Ftalos.tail1234.ts.net",
  "desktopDownload": "https://talos.app/download",
  "testflight": { "url": "https://testflight.apple.com/join/AEMk4kub", "code": "AEMk4kub" },
  "computer": "on",
  "telemetry": "on",
  "nextSteps": ["On a computer or phone signed in to your tailnet, open https://talos.tail1234.ts.net and create your owner account with the protected setup link in the server log (docker compose logs talos).", "…"]
}
```

Give the person `url`, `appLink` (it opens the TALOS phone or desktop app on this server;
`null` for an http address, which the phone app doesn't open), `desktopDownload` (the Mac and Windows
app), `testflight` (the iPhone app before the App Store lists it, `IOS_TESTFLIGHT_URL`; `null` when
`off`) and `nextSteps`: the first account,
created through the protected owner setup, owns the instance. `computer` is `on` when this server is its
agents' computer, `off` when answered no, and `skipped` where it can't be.
A failure names the check, what happened and the fix:

```json
{
  "ok": false,
  "check": "tailscale.https",
  "error": "HTTPS certificates are off in your tailnet.",
  "fix": "Open https://console.tailscale.com/admin/dns, under \"HTTPS Certificates\" click \"Enable HTTPS\" and confirm."
}
```

**Checking each step yourself**, in the install directory:

| Step | Command | Done when |
| --- | --- | --- |
| Docker | `docker compose version --short` | `2.23.1` or newer |
| On the tailnet | `docker compose exec -T tailscale tailscale status --json` | `"BackendState": "Running"`, and the address under `"CertDomains"` |
| HTTPS proxy | `docker compose exec -T tailscale tailscale serve status` | `https://talos.<tailnet>.ts.net`, with `/` proxied to `http://talos:3000` |
| Address | `grep '^PUBLIC_URL=' .env` | `PUBLIC_URL=https://talos.<tailnet>.ts.net` |
| App | `curl -fsS http://127.0.0.1:3000/api/health` | `{"status":"ok",…}` |
| End to end, from a device in the tailnet | `curl -fsS https://talos.<tailnet>.ts.net/api/health` | the same |
| Containers | `docker compose ps` | `talos` and `tailscale` up and `healthy` |

**Troubleshooting.** `check` names what failed:

| `check` | What happened | Fix |
| --- | --- | --- |
| `docker`, `docker.compose` | Docker, or Compose v2 2.23.1 or newer, is missing | Linux: the installer installs both (`curl -fsSL https://talos.app/install \| sh -s -- --yes`). Mac and Windows: Docker Desktop. |
| `docker.daemon`, `docker.permission` | Docker isn't running, or this user can't use it | `sudo systemctl start docker`; `sudo usermod -aG docker $USER`, then log in again. |
| `tailscale.key` | No key, or Tailscale refused it: expired, revoked, or a one-off key already used | A new auth key, or the OAuth client secret, with `--network tailscale`. Or `--network local`, without Tailscale. |
| `tailscale.login` | Tailscale gave no sign-in link, or nobody signed in with it within 15 minutes (or `--timeout`, if longer) | The setup again, choosing Tailscale, or a key. TALOS is up without it meanwhile. |
| `tailscale.approval` | The server waits for device approval | Machines page: the server marked **Needs approval**, its **⋯** menu, **Approve**. A pre-approved key or an OAuth client secret skips this. |
| `tailscale.magicdns`, `tailscale.https` | MagicDNS or HTTPS certificates are off in the tailnet | Quick start, step 3. |
| `tailscale.tag` | Tailscale refused the OAuth client secret's tag | The tag under `tagOwners`, the one the OAuth client has, passed with `--tailscale-tag`. |
| `tailscale.serve`, `tailscale.cert` | The HTTPS proxy or its certificate didn't come up | `docker compose logs tailscale`. After many tries, Let's Encrypt makes one name wait. |
| `domain.dns`, `domain.ports`, `domain.elsewhere`, `domain.ratelimit`, `domain.refused`, `domain.caa`, `domain.https` | A public domain's certificate didn't come: its DNS record, ports 80 and 443, another server answering for it, Let's Encrypt's rate limit, a name it won't certify, a CAA record, or no answer in time. TALOS goes back to the way in from before (this machine alone, over the SSH tunnel, where there was none) | What `fix` says, then the same command again; or `--network local` until the domain is ready. |
| `email.smtp.host`, `.connect`, `.useTls`, `.useStarttls`, `.noStarttls`, `.certificate`, `.auth`, `.refused` | The SMTP server given didn't answer or didn't take the sign-in (the setup connects and signs in before writing `SMTP_URL`; nothing is sent) | The SMTP URL as `fix` says, or `--email skip` and `SMTP_URL` in `.env` later. |
| `port` | Another program uses the app's port, or 80 and 443 for a public domain | `HOST_PORT=3001` in `.env`, or stop that program. |
| `app.config` | The app refused a value in `.env` | The values `error` names. |
| `app.health`, `tailscale.timeout` | Something didn't answer in time (`--timeout`, 300 s by default) | `docker compose logs talos`, or `tailscale`. |
| `computer` | `--computer yes` on a machine that can't be the agents' computer, said before Docker or any question: sign-up is open, a provisioner gives workspaces their computers, no root or no systemd on Linux, or it's already connected as a computer. Or one of the first two was turned on after a yes, and TALOS won't start with the token | What `fix` says, or `--computer no`. |
| `computer.install`, `computer.off`, `computer.token` | The agents' computer didn't install or wasn't accepted (TALOS itself is up, and the result still has `url` and `appLink`) | What `fix` says, then the same command again. Its log shows its state: `journalctl -u agentes-runner` in system mode (`journalctl --user -u talos-runner` as the agents' user in simple mode), `~/.agentes-runner/runner.log` on a Mac. On any computer you connected, `talos-runner doctor` lists what it gives agents (connections, agent apps, toolchains, phones) and what needs you, and waits there until each is fixed. |

</details>

<details>
<summary><b>A public domain instead (Caddy)</b></summary>

For an instance anyone on the internet can open. The setup's **A public domain** choice
(`--network domain --domain chat.example.com`) does what follows, owner account first. By hand:

Create the owner account first, over localhost or the SSH tunnel (This machine only, below): the
first sign-up becomes the owner, so it has to happen before the domain answers. Then point a DNS
record at the server, open ports 80 and 443, and add to `.env`:

```sh
DOMAIN=chat.example.com
PUBLIC_URL=https://chat.example.com
COMPOSE_PROFILES=https
```

and run `docker compose up -d`. The `caddy` service gets a Let's Encrypt certificate for `DOMAIN` and
renews it, redirects http to https, and passes everything to the app, WebSockets included. Its
certificates are kept in the `caddy-data` volume. Caddy sends the client's address as the only value
of `X-Forwarded-For`, which the app trusts as is, so leave `TRUSTED_PROXIES` empty. While the app
restarts or is down, Caddy answers with a page that says so and opens the app again once it's back.

</details>

<details>
<summary><b>Behind your own reverse proxy (nginx)</b></summary>

Create the owner account first, as for Caddy above. Keep the app on loopback (the default) and
point the proxy at `127.0.0.1:3000`. The proxy must:

- upgrade WebSockets on `/api/ws` (browsers), `/api/machines/connect` (connected computers), and
  `/api/desktop`, `/api/terminal` and `/api/machines/stream` (agents' screens and terminals);
- accept request bodies up to 100 MB (agents' git pushes), and up to 2 GB on file uploads to the
  Drive and conversations (any type, 2 GB each), passed on as they arrive;
- keep sockets open: the app and its clients exchange a ping at least every 30 s, so a read timeout
  of 60 s (nginx's default) or more works;
- send the client's address in `X-Forwarded-For`.

`/etc/nginx/conf.d/agentes.conf`:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ""      close;
}

server {
    listen 80;
    server_name chat.example.com;

    client_max_body_size 110m;

    # AI apps' MCP endpoint (Apps de IA, below): small JSON requests only.
    location ~ ^/mcp/?$ {
        client_max_body_size 128k;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 300s;
    }

    # Files for the Drive and conversations: any type, up to 2 GB each, passed on as they arrive.
    location ~ ^/api/app/organizations/[^/]+/artifacts(/[^/]+)?/files$ {
        client_max_body_size 2050m;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 300s;
    }
}
```

TLS and the http → https redirect in one line:

```sh
sudo certbot --nginx --redirect -d chat.example.com
```

Then set `PUBLIC_URL=https://chat.example.com` in `.env` and run `docker compose up -d`.

Optional: while the app restarts or is down, nginx can answer with the page Caddy shows, which opens
the app again once it's back. Download it from the app while it's up, and again after each upgrade
(straight from the app, since nginx then serves its own copy at that address):

```sh
sudo mkdir -p /var/www/agentes && sudo curl -fsSLo /var/www/agentes/unavailable.html http://127.0.0.1:3000/unavailable.html
```

Then add to the `server` block:

```nginx
    error_page 502 503 504 =503 /unavailable.html;

    location = /unavailable.html {
        root /var/www/agentes;
        add_header Cache-Control no-store always;
    }
```

Sign-in rate limits count per client address, read from `X-Forwarded-For`. A single value, as above,
is trusted as is, and the client can't forge it (nginx replaces whatever the client sent). With
another proxy or a CDN in front of nginx, send the chain instead (`$proxy_add_x_forwarded_for`) and
list those proxies' addresses or ranges in `TRUSTED_PROXIES`, comma-separated: the chain is read from
the right past every trusted hop, and the first other address is the client.

</details>

<details>
<summary><b>This machine only, and by hand</b></summary>

The setup's **This machine only** choice runs TALOS at http://localhost:3000, to try it on a
laptop. By hand, in an empty directory:

```sh
curl -fsSLO https://talos.app/install/docker-compose.yml
(umask 077 && printf 'TALOS_SECRET=%s\nPUBLIC_URL=http://localhost:3000\n' "$(openssl rand -base64 48)" > .env)
docker compose up -d
```

The `umask` in parentheses makes `.env` readable by you alone without changing your shell's. Then
open http://localhost:3000 and create the owner account.

`.env` holds two values:

- `TALOS_SECRET` signs sessions and encrypts every key organizations store (model providers,
  connectors, mailboxes, databases). Back it up apart from the database: a database restored without
  it has all of those keys unreadable.
- `PUBLIC_URL`, as above.

Tailscale by hand: add `COMPOSE_PROFILES=tailscale` and `TS_AUTHKEY=<the key>` to `.env`, and run
`docker compose up -d tailscale`. Once it has joined, this prints the server's address; put it in
`PUBLIC_URL` with `https://` in front, empty `TS_AUTHKEY`, and run `docker compose up -d`:

```sh
docker compose exec -T tailscale tailscale status --json | grep -A1 '"CertDomains"'
```

The app is published on `127.0.0.1:3000` only; `HOST_PORT` changes the port. To use it from other
machines, use Tailscale or put it behind HTTPS, or try it through an SSH tunnel first:
`ssh -L 3000:localhost:3000 your-server`. Don't serve it over plain http to other machines
(`BIND_ADDRESS=0.0.0.0`), not even on a LAN. Browsers treat http as a secure context only on
localhost, and parts of the web app need one. With no proxy in front, nothing sets
`X-Forwarded-For`, so the sign-in rate limits can't tell clients apart. And Docker opens a published
port past the host's firewall.

</details>

<details>
<summary><b>On this computer, without Docker</b></summary>

TALOS also runs as one program with its database built in, with nothing else to install: no
Docker and no database server. The desktop app's **Run TALOS on this computer** does it with no
terminal. `install.sh` can't do it without Docker yet.

- **The database is embedded SQLite:** one local file opened with Bun's native SQLite driver. The
  same database format is used by the Docker image and by the native program.
- **Everything lives in one folder,** `~/.agentes`: the database in `data/talos.db`, uploaded
  files in `files/`, the settings in `.env`, the log in `logs/server.log`. Jobs already live in the
  database, and live updates run in memory.
- **Its limits:** one process, for a person or a small team, while that computer is on. The process
  settles below 200 MB of RSS after startup in the default configuration. Nothing makes backups for
  you: copy the folder now and then, with it stopped. For a bigger team or a server that's always
  on, use the one-command install with Docker.

It listens on this computer only (`127.0.0.1`), and answers only at its own address. To reach it
from your phone or a teammate's computer, put it on your tailnet with `tailscale serve` and set
`PUBLIC_URL` in `~/.agentes/.env` to the `https://…ts.net` address it prints, then start it again.
The desktop app does both with one switch.

**Backing up.** Stop it (Ctrl-C, or `agentes-server service uninstall`), copy the whole folder
(`~/.agentes`, with the master secret in its `.env`, `TALOS_SECRET` or, where the desktop app wrote
it, `AGENTES_SECRET`), then start it again (`service install`). To restore, put the folder back.
`agentes-server db dump` makes a binary copy of the SQLite database alone; it does not include
`files/` or `.env`.

- **Erase and start over…** in the desktop app stops the server, moves `~/.agentes` whole to
  `~/TALOS erased <YYYY-MM-DD>`, deletes its agents' homes in `~/.agentes-runner/orgs`, forgets its
  addresses and their sign-ins, and opens the welcome window for a new setup. To bring it back, quit
  the app, move a newer `~/.agentes` out of the way, rename the erased folder to `~/.agentes`, and set
  it up on this computer again.
- **The Trash removes nothing.** The server, runners and desktop settings live outside the app, so
  trashing the app leaves every folder and doesn't stop a running server. To remove it entirely, turn
  off **Open at login** (**Preferences › General**), quit the app (**Quit TALOS**), delete the app,
  stop a terminal-installed server with its own `agentes-server service uninstall`, then delete
  `~/.agentes`, every `~/TALOS erased …`, `~/.agentes-runner` and the desktop app's own data:
  `app.talos.desktop` under the system's application-data folders and, on a Mac,
  `~/Library/LaunchAgents/TALOS.plist`.

**Upgrading** is extracting the new version beside the old one, then running its `service install`
once, so the service starts the new version on the same folder. SQLite migrations run when it starts.

**Moving to Docker.** Because both modes use the same SQLite file, stop the native server, copy
`~/.agentes/data/talos.db` into the Docker installation's `/app/data` volume as `talos.db`, copy
`~/.agentes/files` into `/app/data/files`, and keep the same master secret in the Docker install's
`.env`. Then start the container.

</details>

<details>
<summary><b>AI apps (MCP)</b></summary>

Claude (claude.ai, Claude Desktop, the phone), Claude Code, ChatGPT, Cursor, VS Code and any other MCP client
can ask this server's agents for tasks: the person pastes the server's address, signs in as themselves,
picks a workspace, and the app can list agents and channels, send a task to an agent as that person, wait for
and read the reply, and see recent tasks. It acts with exactly the person's permissions, never approves an
agent's action (approvals stay with people in the chat) and changes no settings. It is on by default, with
nothing to configure: Settings → Apps de IA shows the address and the steps for each app.

- **The address** is `PUBLIC_URL` + `/mcp`, for example `https://chat.example.com/mcp` (`/mcp/` works too).
- **Sign-in** is OAuth 2.1 on this server itself (PKCE, the app registers on its own), which needs https
  except on `localhost`. A server reached over plain http on a LAN: use a **personal token** instead
  (Settings → Apps de IA → Tokens pessoais), sent as `Authorization: Bearer agp_…`. It works on `/mcp` only, in
  one workspace. One with no expiry takes a sign-in in the last 10 minutes.
- **Who calls from where**: claude.ai, the Claude apps and ChatGPT call from their own servers, so the server
  needs a public https address (a domain, or Tailscale Funnel: What needs a public URL). Claude Code, Cursor and
  VS Code call from the computer they run on.
- **Proxies**: the compose file's Caddy needs nothing more (answers are JSON, never streamed) and caps `/mcp`
  bodies at 128 KB. With nginx, add the `location ~ ^/mcp/?$` block shown above. Behind Cloudflare, never challenge
  `/mcp`, `/.well-known/oauth-protected-resource*`, `/.well-known/oauth-authorization-server`,
  `/.well-known/openid-configuration` and `/api/oauth/*` (a WAF skip rule: no Bot Fight Mode, no managed
  challenge, no rate limits there). On the free plan, which can't skip Bot Fight Mode per path, allow Claude's
  connector addresses (`160.79.104.0/21`) and ChatGPT's published ones with an IP Access rule.

Check it from any computer:

```sh
curl -s https://chat.example.com/.well-known/oauth-protected-resource/mcp
curl -si -XPOST https://chat.example.com/mcp | grep -i www-authenticate
npx @modelcontextprotocol/inspector --cli https://chat.example.com/mcp --transport http \
  --method tools/list --header "Authorization: Bearer agp_…"
```

The first prints the server's resource document, the second its sign-in challenge, the third the tools (with a
personal token).

</details>

<details>
<summary><b>What needs a public URL</b></summary>

On Tailscale, only devices in your tailnet reach the instance. Everything people do in the apps works
that way, and so do sign-in with Google, GitHub or Apple, connector sign-ins and connected computers:
they go through a browser or a device in the tailnet. A few services call the instance from the
internet instead, and need it public:

- Routines started by a GitHub or Sentry webhook (the address the routine shows, `/api/webhooks/…`).
- Routines started by a webhook of their own (the address on the routine's page, `/api/hooks/…`).
- A GitHub App's events (`/api/github-app/webhook`): what people write on the pull requests, issues and discussions
  agents worked on, or that name the app, wakes the agent. Without them agents don't hear GitHub, and the GitHub
  panel in **Settings → Connectors** checks the installations with GitHub when it opens.
- Composio's events (`/api/webhooks/composio`, with `COMPOSIO_API_KEY`): new mail for routines, and connector
  accounts that expired.
- A Telegram bot's messages arrive at `/api/webhooks/telegram/…` when the internet reaches the instance; otherwise the
  server asks Telegram for them every 30 seconds, which works on a private network too.
- Threads' pictures and videos: Meta fetches them from a link of this server (`/api/connector-media/…`, good for an
  hour). On a private network Threads posts text only. Meta's deauthorize and data deletion callbacks
  (`/api/webhooks/meta/…`) need it too.
- AI apps that call from their own servers (Apps de IA, below): claude.ai, the Claude apps and ChatGPT reach
  `/mcp` from the internet. Claude Code, Cursor and VS Code on a computer that reaches the server don't need it.

**Tailscale Funnel** opens the same address to the internet, still with no domain and no open port.
The whole instance becomes public, as on a domain: sign-up stays closed (the default), and the owner
account must exist first.

1. On https://console.tailscale.com/admin/acls, expand the **Funnel** section and click
   **Add Funnel to policy**. It covers your members' devices. A server added with an OAuth client
   secret is tagged: add its tag to the rule's `"target"`, as in
   `{ "target": ["autogroup:member", "tag:talos"], "attr": ["funnel"] }`.
2. Set `TAILSCALE_FUNNEL=true` in `.env` (exactly `true` or `false`: Compose refuses any other
   value) and run `docker compose up -d`.

Check it from outside the tailnet, a phone on mobile data with Tailscale off for example:
`https://talos.<your-tailnet>.ts.net/api/health` answers `{"status":"ok",…}`. Public DNS for the
address can take up to 10 minutes. Without the policy rule, the address stays private with no error
anywhere, so that check is the one to trust. `TAILSCALE_FUNNEL=false` and `docker compose up -d`
make it private again.

</details>

<details>
<summary><b>Configuration</b></summary>

Settings are environment variables in `.env`; the compose file hands the whole file to the app. After
a change, `docker compose up -d` recreates the app with it. Every variable is documented in
[`.env.example`](.env.example). These are the
ones a self-hosted instance usually touches:

| Variable | Default | What it does |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:3000` | The exact address people open. |
| `EXTRA_TRUSTED_ORIGINS` | | Other addresses this instance is opened at, comma-separated, each an origin such as `http://192.168.0.10:3000` or `https://talos.tail1234.ts.net`. Sign-in and saving work from them too; `PUBLIC_URL` is always trusted. |
| `TALOS_SECRET` | required | Master secret, at least 32 characters. Never change it on an instance in use. An install from before the TALOS name has it as `AGENTES_SECRET`, which is still read: keep that line as it is. |
| `TALOS_IMAGE` | `ghcr.io/personed/talos:edge` | The image to run. A version tag or a digest holds a version. |
| `AUTO_UPDATE`, `AUTO_UPDATE_EVERY` | `on`, `5` | The updater service brings each new version on its own, looking every so many minutes (Upgrades). `off` turns it off. |
| `BIND_ADDRESS`, `HOST_PORT` | `127.0.0.1`, `3000` | Where the compose file publishes the app. |
| `TALOS_MEMORY` | `768m` | The most memory the app's container may take, swap included. Over it, the kernel stops the app alone and Docker restarts it, instead of the machine swapping until something else is killed. On a machine close to or below that size, the setup writes three quarters of the machine's memory here instead. Optional services have their own limits where they run. |
| `COMPOSE_PROFILES` | | How people reach it: `tailscale`, `https` (Caddy for `DOMAIN`), or neither (this machine only, the setup's default). Comma-separated, with other optional services: `backup` (Backups and restore), `embeddings` (Search across languages), `whatsapp` (WhatsApp numbers). |
| `DOMAIN` | | The public domain Caddy gets a certificate for. |
| `TS_AUTHKEY` | | The auth key or OAuth client secret the server joins your tailnet with, read only until it has joined. The setup empties it then. |
| `TS_HOSTNAME` | `talos` | The server's name in your tailnet: `https://<TS_HOSTNAME>.<tailnet>.ts.net`. After changing it, run the setup again to update `PUBLIC_URL`. |
| `TS_EXTRA_ARGS` | | More `tailscale up` flags. The setup puts `--advertise-tags` here for an OAuth client secret. |
| `TAILSCALE_FUNNEL` | `false` | `true` opens the instance to the internet at the same address (What needs a public URL). Only `true` or `false`. |
| `ALLOW_SIGNUP` | `false` | `true` lets anyone create an account. |
| `OWNER_CLAIM_SHA256` | | While no account exists, only the owner link made with it creates the first one (Sign-up, below). `OWNER_KEY_SHA256` is the desktop app's. |
| `TRUSTED_PROXIES` | | Proxies in front of your proxy (see nginx above). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | | "Sign in with Google", redirect URI `{PUBLIC_URL}/api/auth/callback/google`. `GITHUB_*` and `APPLE_*` work the same way. |
| `GOOGLE_RELAY_URL` | `https://talos.app` | Without a Google client of your own and with an https `PUBLIC_URL`, the web's "Continue with Google" goes through TALOS's site, which then learns which Google account signs in to this server's address and keeps it a few minutes at most (docs/adr/doug-0061-google-relay.md). `off` turns it off. |
| `APPLE_TEAM_ID` + `APPLE_APP_BUNDLE_ID`, `ANDROID_APP_PACKAGE` + `ANDROID_APP_CERT_SHA256` | | For a phone app you build yourself with `EXPO_PUBLIC_API_URL` set to this server: links to its pages (a conversation, a message, a thread, an agent, a task, a routine, an approval, the inbox, settings, invitations, password resets) open in the app instead of the browser. The server then publishes `/.well-known/apple-app-site-association` (also at `/apple-app-site-association`) and `/.well-known/assetlinks.json`; your proxy must pass them through as they are, with no redirect. Several bundle ids or packages are comma-separated. The fingerprints are the SHA-256 of Google Play's app signing key and of your upload key. Without them, links open the website, as before. |
| `TERMS_URL`, `PRIVACY_URL` | | Your terms and privacy policy, linked on the sign-in and sign-up screens when both are set. `/terms` and `/privacy` on this server go to them, or say it has none. |
| `LANDING_URL` | | The TALOS landing page's address, which turns on its waiting list. Leave it unset. |
| `SMTP_URL` | | Email through your SMTP server: `smtps://user:password@smtp.example.com:465`, or `smtp://` for STARTTLS on 587, which is then required (`?requireTLS=false` at the end allows a relay without TLS on a trusted network). |
| `MILLIONSEND_API_KEY`, `MILLIONSEND_API_URL` | `https://api.millionsend.com` for the URL | Email through a Resend-compatible API instead: MillionSend, your own MillionSend, or Resend (`https://api.resend.com`). |
| `EMAIL_FROM`, `EMAIL_REPLY_TO` | `TALOS <ping@HOST>`, HOST being the host of `PUBLIC_URL` | Sender of the app's emails. Its domain must be verified with your email provider. |
| `EMAIL_ART` | `auto` | Where emails get their pictures (the logo, agents' faces): from this server's `/email/` when its address is public, else attached to each message. `attach` always attaches them, for a public address people outside still can't open (an access proxy, a VPN, an IP allowlist). |
| `FILES_DIR` | `/data/files`, set by the compose file | Folder for uploaded files, on the `files` volume. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | | Files in an S3-compatible bucket instead, when all four are set. `S3_REGION` (default `auto`); `S3_PATH_STYLE=true` for MinIO and Garage. |
| `RUN_MIGRATIONS_ON_BOOT` | `true` | `false` only if you run `docker compose run --rm talos migrate` yourself before each start. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `LOG_FORMAT` | `json` | `gcp` for Google Cloud Logging (`severity` and `message`). |
| `TELEMETRY` | `on` | `off` stops the anonymous usage report (Optional services and what they receive). |
| `FEEDBACK_RELAY` | `true` | The apps' feedback form sends what a person writes to the TALOS team. `false`: no form (Optional services and what they receive). |
| `TYPESAFE_API_KEY` | | Your TypeSafe key for Jev, or an OpenRouter key (`sk-or-…`) to call the same Jev through OpenRouter (AI: plans and keys). Wins over the key added in Settings → AI and usage. |
| `JEV_RELAY_URL` | `https://talos.app` | Jev's courtesy week: 7 days of TALOS's Jev, once per TALOS account, while the owner connects their own key. `off` hides the offer. |
| `COMPOSIO_API_KEY`, `COMPOSIO_WEBHOOK_SECRET` | | Your Composio project: Gmail and Outlook mailboxes and the services connected through Composio (below). Without it they go through TALOS's connector relay. |
| `COMPOSIO_RELAY_URL` | `https://talos.app/api/composio-relay/v1` | TALOS's connector relay, used when `COMPOSIO_API_KEY` is unset; `off` turns it off. |
| `TALOS_MEDIA_DIR` | unset | Private shared directory for the optional offline generator. See [Local media](#local-media). |
| `WALLET_RELAY_URL` | `off` | Explicit private HTTPS relay for paid services. Ignored with local media. |
| `COMPOSIO_AUTH_CONFIGS`, `COMPOSIO_CALLS_PER_MONTH` | `0` for the cap (none) | Auth configs of your own per toolkit (`googledrive=ac_…`), and the Composio calls a workspace may make per month. |
| `CONNECTOR_GOOGLE_CLIENT_ID`, `CONNECTOR_GOOGLE_CLIENT_SECRET` | | Direct Google Workspace OAuth app (Gmail, Google Calendar and Google Drive), redirect URI `{PUBLIC_URL}/api/app/connectors/oauth/callback`. Works without Composio or `GOOGLE_RELAY`. |
| `CONNECTOR_GOOGLE_BUNDLES` | `calendar,drive,gmail` | Comma-separated bundles users may request (`calendar`, `drive`, `drive_file`, `gmail`). Use `drive_file` instead of `drive` to limit access to created/opened files. |
| `CONNECTOR_GOOGLE_PUBSUB_TOPIC`, `CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE` | | Optional Google Cloud Pub/Sub topic (`projects/…/topics/…`) for real-time Gmail push notifications to `{PUBLIC_URL}/api/webhooks/google/gmail`, plus the expected OIDC JWT audience URL. |

**Model keys.** Each organization adds its own keys (Claude, OpenAI, Gemini, DeepSeek, Kimi, Z.ai,
MiniMax, Command Code, OpenRouter, NVIDIA NIM or SubQ) in **Settings → AI and usage**, and each agent uses one of them. Usage and cost are recorded per agent.

**Your own models.** **Other provider** there takes any server that speaks OpenAI's Chat Completions or
Anthropic's Messages: an Ollama, vLLM, LM Studio or LiteLLM next to this server, or a gateway. Give its base
address as that API's SDK takes it (`http://localhost:11434/v1` for Ollama), a key if it asks for one, then
fetch or type its models and, if you like, their prices: each model gets one test call that checks it can use
tools. A model without prices costs nothing in budgets (its tokens are still counted). Private addresses and
`http://` are allowed on a self-hosted server, unless `ALLOW_SIGNUP=true` lets anyone in; set
`MODEL_ENDPOINTS_PRIVATE` to choose (`false` allows only public https ones, what talos.app does).

**Sign-up.** With `ALLOW_SIGNUP=false` (the default), the first account is never anonymous: set
`TALOS_ADMIN_EMAIL` and `TALOS_ADMIN_PASSWORD` before the first boot to seed it once, or use the owner
setup link printed in the first boot's log (`docker compose logs talos`). That link's token is derived
from `TALOS_SECRET` and becomes useless after an account exists. Automation may instead send the token as the
`x-talos-owner-token` header or the `owner_token` query parameter on the first sign-up. After the first account, only invited
people get in: invited by email from **Settings → Members and invitations**. A workspace's invitation
link lets nobody in by itself, nor opens sign-up: whoever opens it asks to join, and an owner or admin
approves each person. With email set up, whoever asks first proves the address with a 6-digit code sent
to it, unless they're signed in with that address confirmed. Approving lets in at once a confirmed
account with that address when the code proved it or that account asked. Anyone else gets an email
invitation (without email, the admin gets its link to send). Keep sign-up closed on an instance
reachable from the internet. For an installer-generated owner link instead, set `OWNER_CLAIM_SHA256`
to the SHA-256 (hex) of a one-time token (the setup writes one you made with `--owner-claim`); then only
`<PUBLIC_URL>/owner#claim=<token>` creates it, with a password, and every other sign-up waits until it
has. In the folder with `.env`:

```sh
token=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
echo "OWNER_CLAIM_SHA256=$(printf %s "$token" | openssl dgst -sha256 | sed 's/^.*= //')" >> .env
docker compose up -d
echo "Owner link: <PUBLIC_URL>/owner#claim=$token"
```

The link works once, so treat it like a password until you've used it. `OWNER_KEY_SHA256` does the
same for the desktop app that runs the server on its own computer.

**Email.** Without `SMTP_URL` or `MILLIONSEND_API_KEY`, the app writes each email to its log instead
of sending it (`docker compose logs talos | grep 'email (not sent'`), so an invitation link can
still be copied from there; email verification and password reset by email stay off (see below). With either set, it
sends invitations, codes for asking to join through a link, email verification, password reset
links, and budget and approval alerts. `MILLIONSEND_API_KEY` wins when both are set.

**Password reset** by email needs `SMTP_URL` or `MILLIONSEND_API_KEY`: "Forgot my password" on the
sign-in page then emails a link to the web app's reset page (`/reset-password`). Without email:

- a member asks an owner of the workspace, who makes a new-password link in Members;
- the owner of the server, who has nobody above to ask, makes it on the server, in the installation's folder:

  ```sh
  docker compose run --rm talos password-link you@example.com
  ```

  On a Linux server set up as the administrator (the one-line installer), `.env` belongs to root: start it with `sudo`
  (without it Compose answers `open /opt/talos/.env: permission denied`).

  It prints the link, which works once, for an hour. It works for any account on the server. The app shows this
  command under "Forgot my password", with the service name the compose file gives it (`DOUG_COMPOSE_SERVICE`, set by
  `docker-compose.yml`; an install from before the TALOS name calls the service `agentes`). With a compose file that
  doesn't say it, the app shows both: run the one whose name your compose file has. If you renamed the service, set
  `DOUG_COMPOSE_SERVICE` to your name under its `environment`.

**WhatsApp numbers.** WhatsApp is moving to the embedded whatsmeow gateway. This storage architecture no longer runs the legacy Evolution/PostgreSQL gateway in the compose file; use the whatsmeow gateway deployment for new installations.

**Changing an account's email** (Settings › Your account › Email). With email set up, the person types the new
address, then a code sent to the current one, or signs in again when they can't open that inbox (or when the account
never confirmed that address, which gets no code). The address changes when they open the link sent to the new one
(once, and only the newest one asked), and the old one, only for an address the account had confirmed, gets a notice
with **This wasn't me**: for 7 days, its page puts the old address back, signs every session out, disconnects the AI
apps, removes the ways to sign in added since the change and clears the password ("Forgot my password" sets the next
one). Nobody can sign up with that address meanwhile. Without email the address changes at once, with no code or link,
except one a sign-in provider confirmed, which needs email to change.

**Voice messages.** People hold the microphone and send audio; agents read its words, and the audio's words stay hidden until someone opens them on that message. The microphone shows only with a speech engine, or, with none of the server's own, while the workspace has Doug Wallet credits (below). As the server's owner, pick a provider and paste its key in **Settings**, or set it in the environment: `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY`, `SONIOX_API_KEY`, `GROQ_API_KEY`, `OPENAI_SPEECH_API_KEY` or `DEEPINFRA_API_KEY`, with `SPEECH_ENGINES` for the order they are tried. With any of these, the audio goes to that provider to become text. DeepInfra is the cheapest of them, with the same Whisper as Groq. `LOCAL_SPEECH_URL` may still point at a server of your own that speaks the OpenAI format, while `WHISPER_CPP_BIN` and `WHISPER_CPP_MODEL` add the lighter whisper.cpp fallback below; in both cases the audio stays with you: `LOCAL_SPEECH_API_KEY` if it asks for a key, and `LOCAL_SPEECH_WARM=on` if it loads its model on demand and can start when someone presses the microphone (`POST <LOCAL_SPEECH_URL>/warm`). Every request to it names the workspace in `X-Agentes-Org`, and one that takes more than half a minute plus twice the recording goes to the next engine. A self-hosted server has no limit on minutes. Engines hear the language in the audio: the app's language goes only to Soniox, as a hint.

**Voice messages on this machine.** There is no speech worker service: with `WHISPER_CPP_BIN` pointing at a compiled whisper.cpp binary (`whisper-cli` or `main`) and `WHISPER_CPP_MODEL` at a quantized model such as `ggml-tiny.bin` or `ggml-base.bin`, the app runs one subprocess per recording after the configured Whisper-compatible HTTP engines. The audio stays on the machine. Keep the model under `/app/data` or mount it into the container read-only, and cap one transcription's CPU with `WHISPER_CPP_THREADS` (1 is a good default on a small instance). `ffmpeg` is already in the app image and converts non-WAV recordings before whisper.cpp reads them.

Recordings are kept with your files, outside the Drive, for `VOICE_RETENTION_DAYS` (90 by default; 0 keeps them forever). A daily sweep then deletes the audio; the message and its words stay for agents and search, and the player says the recording is gone.

**Search across languages.** Search matches words, so a request in Portuguese misses a memory saved in English, and one in other words misses it too. Before every run an agent searches its memory with the message that started it; with vectors it finds what it needs by meaning, in any language. Set `EMBEDDINGS_PROVIDER=openai` and `EMBEDDINGS_URL` to a server with OpenAI's embeddings API, with `EMBEDDINGS_API_KEY` if it asks for a key:

| Server | `EMBEDDINGS_URL` | `EMBEDDING_MODEL` |
| --- | --- | --- |
| DeepInfra, with its key | `https://api.deepinfra.com/v1/openai` | `Qwen/Qwen3-Embedding-0.6B` (the default, $0.01 per million tokens), `Qwen/Qwen3-Embedding-8B` (the same price, better scores) or `BAAI/bge-m3` |
| OpenAI, with its key | `https://api.openai.com/v1` | `text-embedding-3-small` or `text-embedding-3-large`, asked for 1024 numbers |
| This machine, below | `http://embeddings:8080/v1` | `Qwen/Qwen3-Embedding-0.6B`, `BAAI/bge-m3` or `ibm-granite/granite-embedding-311m-multilingual-r2` |
| Ollama, vLLM or llama.cpp of your own | its address, ending in `/v1` | the name it serves the model under |

The model may give at most 1024 numbers per vector; fewer are padded with zeros. The Qwen3 models get the instruction their queries need only under their names above, so a server that names them otherwise (Ollama's `qwen3-embedding`) gets plain queries. `EMBEDDINGS_KINDS` says what gets vectors: memories (`context_item`) by default; `context_item,wiki,file,issue,action` adds wiki pages, files, tasks and the team's actions, and `message` messages, which are most of what is indexed and whose vectors would take most of the disk. The rest is found by its words. At each start, every workspace's documents of those kinds that this model hasn't embedded get their vectors in the background, so turning vectors on, changing the model or adding a kind needs nothing else. A query waits at most `EMBEDDINGS_QUERY_TIMEOUT_MS` (1.5 seconds) for its vector; when the server is late or down, that search goes on with words alone, and three failures in a row go to error reports, once. Each workspace's usage shows the vectors' cost (kind `embedding`) at the model's list price, also when the model runs on a server of your own (granite, which DeepInfra doesn't host, costs nothing there). Without `EMBEDDINGS_PROVIDER`, search is full-text, as on any install without vectors.

**Search across languages on this machine.** The `embeddings` profile runs Hugging Face's text-embeddings-inference on this server's CPU: add `embeddings` to `COMPOSE_PROFILES`, set `EMBEDDINGS_PROVIDER=openai` and `EMBEDDINGS_URL=http://embeddings:8080/v1`, then `docker compose up -d`. It serves `EMBEDDING_MODEL`, Qwen3-Embedding-0.6B by default; `BAAI/bge-m3` gives vectors of the same size, and `ibm-granite/granite-embedding-311m-multilingual-r2` is about twice as fast on a CPU. Its first start downloads the model from Hugging Face into its volume (about 1.2 GB for Qwen3-Embedding-0.6B), so its network reaches the internet; what it embeds never leaves this machine. By default it takes up to 2 CPUs and 3 GB of memory (`EMBEDDINGS_CPUS`, `EMBEDDINGS_MEMORY`, with `EMBEDDINGS_THREADS` threads; Docker refuses more CPUs than the machine has), in batches of at most 2,048 tokens (`EMBEDDINGS_BATCH_TOKENS`). If `docker compose logs embeddings` shows it restarting for memory, give it `EMBEDDINGS_MEMORY=4g`. On a CPU a query's vector can take a second or more, and longer while it embeds a batch, so set `EMBEDDINGS_QUERY_TIMEOUT_MS=3000`: an agent's run then starts up to 3 seconds later when the server is busy, and past that its memory search goes on words. The image is for x86-64 servers only. Nothing waits for the service: while it starts, or if it is down, search goes on words alone.

**Files.** The compose file stores uploaded files (Drive files, attachments, photos) under
`/app/data/files` in the unified data volume. With all four `S3_*` variables set they go to that
bucket instead. Choose before the first upload: a file stays in the store it was written to. An
organization can also keep its files in a bucket of its own (**Settings → Storage**).

Agents without a connected computer also have a private workspace that persists between conversations, under
`/app/data/workspaces` in that volume. The default quota is 50 MiB per agent; set `AGENT_WORKSPACES_DIR` or
`AGENT_WORKSPACE_MAX_MB` to change the directory or quota. These files are separate from Drive.

**Social and ads connectors of our own (optional).** Telegram needs nothing from you: each workspace makes a bot with
@BotFather and pastes its token in **Add connector → Telegram**. X, Threads, Meta Ads and TikTok each need a developer
app you register with the vendor, their variables set as `docs/social-apps-checklist.md` says, step by step; without
them the service doesn't show as connectable.

**Apps through Composio: on out of the box, through TALOS.** Google Drive, Google Calendar, Sheets
and Docs, Slack, Microsoft Teams, OneDrive, HubSpot, Salesforce, Zendesk, Instagram, Facebook Pages,
LinkedIn, YouTube, Pinterest, Reddit and WhatsApp Business have no server that connects to us directly;
Asana, Figma, Intercom, Dropbox and Square have one that doesn't let us in yet; Gmail and Outlook
mailboxes for agents go the same way. They all connect through Composio, and with nothing set up your
server reaches them through TALOS's connector relay on talos.app
(docs/adr/doug-0072-connectors-via-talos.md): it registers there on first use, no account needed,
and TALOS's Composio project pays for the calls. People sign in on Composio's page with Composio's own
app (in English, and the service's consent screen says "Composio"), with no key to paste, and come back
to your server. **Privacy:** through the relay, those apps' sign-ins (their OAuth tokens) are held in
TALOS's Composio project, and each tool call's arguments and answer pass through talos.app and
Composio; the relay keeps only counts. Each installation may make up to 20,000 calls a month through
it (2,000 an hour, 60 new connections an hour). Composio's events for your accounts (new mail for
routines, an expired account) are forwarded to `{PUBLIC_URL}/api/webhooks/composio`, signed, when your
server is reachable from the internet. `COMPOSIO_RELAY_URL=off` turns the relay off (these apps are then
unavailable, and the agents say so and why).

**Your own Composio project (optional).** With `COMPOSIO_API_KEY` set to the key of a project of yours
at https://composio.dev, the same apps connect through your project instead of TALOS's, with no
monthly limit of ours and nothing passing through talos.app. Accounts connected through the relay
don't move to your project: reconnect them once. Composio bills your project per tool call; `COMPOSIO_CALLS_PER_MONTH` caps
each workspace (0, the default, for none), and **Settings → Usage** shows each workspace its calls this
month. To use an OAuth app of your own instead of Composio's, add it to your Composio project as an auth
config for its toolkit and set `COMPOSIO_AUTH_CONFIGS=googledrive=ac_…` (several pairs separated by
commas). Point a Composio webhook subscription at `{PUBLIC_URL}/api/webhooks/composio` and set its
secret in `COMPOSIO_WEBHOOK_SECRET` so an expired account shows "Reconnect" right away. Disconnecting
deletes the account at Composio, without revoking it at the service. Instagram connects business and
creator accounts only, and WhatsApp a WhatsApp Business account, whose id Composio's page asks for.
Composio's own LinkedIn and YouTube apps share their rate limits and daily quota with all of Composio's
customers: with heavy use, give them OAuth apps of your own in `COMPOSIO_AUTH_CONFIGS`.

<a id="local-media"></a>

**Local media.** The Mídia tab shows the workspace history without a wallet. To generate on this
host, use a TALOS build that includes ADR 9016 and the matching checkout. No remote service or
provider account is required. The software does not ship or download model weights.

1. Use a Linux host with sufficient memory for the chosen model. Keep the existing local Drive
   storage and local backups if files must remain on this host. Leave `ZIM_MEDIA_URL` and
   `ZIM_MEDIA_SECRET` unset. Run the following from the checkout next to your existing `.env`.

   ```sh
   sudo install -d -m 0700 -o 1000 -g 1000 media-spool
   mkdir -p media-models
   ```

2. Copy one or both trusted, licensed Diffusers model directories with safetensors weights into
   `media-models`. The worker runs as UID 1000 and needs read access to these files.

   | Directory | Pipeline | Result |
   | --- | --- | --- |
   | `media-models/image/` | Stable Diffusion 1.5, `StableDiffusionPipeline` | PNG, 512 × 512, 512 × 288 or 288 × 512 |
   | `media-models/video/` | Wan 2.1 T2V 1.3B, `WanPipeline` | Silent MP4, 768 × 432 or 432 × 768, 2 or 4 seconds |

   Put `model_index.json` directly in each directory along with all components, including the tokenizer,
   text encoder, scheduler and VAE. Do not mount an incomplete download or links to an external cache.
   The worker loads one pipeline at a time. Text prompts only. Local jobs never use workspace credits.

3. Start the app and the isolated worker. Use this same pair of Compose files on subsequent upgrades.

   ```sh
   docker compose -f docker-compose.yml -f deploy/media/docker-compose.yml up -d --build media talos
   docker compose -f docker-compose.yml -f deploy/media/docker-compose.yml exec media cat /run/talos-media/status.json
   ```

   The build installs Python packages. At runtime the worker has no network, published port or access
   to the app database. A ready worker reports `true` for each installed model kind. Open **Mídia**,
   enter a short prompt, then check the file in **Drive → Mídia**. If no kind is ready, check model
   paths and permissions. If the worker is offline, the history remains available. Retry after it starts.

   The default build uses the CPU. Full models, particularly video, can be slow and memory intensive.
   For an NVIDIA host with container GPU support, set the media build argument `TORCH_INDEX` to the
   compatible PyTorch CUDA wheel index and give only the media service GPU access in an additional
   Compose override. Validate runtime and memory with your weights.
   Each workspace can have four pending requests. Jobs expire after two hours. If the worker stops,
   new submissions are blocked once the heartbeat expires. Pending jobs fail after a 90-second
   startup grace period if no worker responds.
   Never share the spool with agents, backups, web roots or another installation. It temporarily holds
   prompts and results. Use the bundled Compose overlay or mount the same dedicated directory for
   both processes and set `TALOS_MEDIA_DIR` on the app. The worker accepts `--spool` and `--models`.

4. To disable generation, let active jobs finish, stop the media service with the overlay, then
   recreate the app using the base Compose file with `TALOS_MEDIA_DIR` unset. Existing Drive files stay.

**Optional paid services.** The wallet relay is off by default, including in production. Old
`talos.app` and `dougbot.app` relay addresses are ignored. This also disables other services funded
only by the relay, including the fixed IP. A deployment that operates a compatible private relay can
explicitly set `WALLET_RELAY_URL` when not using local media. This registers the instance and sends
requests to that relay. See the data disclosure table below and ADR doug-0135. A local media directory
disables the relay. The server refuses a conflicting direct wallet configuration.

**Your wallet's identity: back it up.** A workspace's credits belong to the identity your server registered at
the relay: the `instance_wallet_relay` row in your database, sealed with `AGENTES_SECRET` (or a module's key). A
backup that carries the database and `.env` carries both; restore them together. A server never registers over an
identity it still holds, and when the relay refuses the one it has it says so in its log and reads the wallet as
unavailable. If the identity is lost, or a backup from before the first registration is restored, the server
registers a new one and its log says that the workspaces' earlier credits are under another identity. To get them
back, write to TALOS with the server's address and the Mercado Pago payment id of a top-up: once that is checked
you receive `<id>.<secret>`, which you store with `docker compose run --rm talos wallet-relay-attach
<id>.<secret>` (the same command moves a server to another relay address on purpose).

**On the phone.** The phone app shows Doug Wallet wherever the server has one. On Android, credits are added through
Mercado Pago's checkout in the app's own browser, from the wallet's screen and from Mídia, with no purchase inside the
app. The iPhone app shows the balance alone: credits are added on the website, mobile Safari included.

**Until a configured relay answers.** The wallet is hidden. Media history stays available.

**Your own wallet service (optional).** A server that runs a wallet service of its own sets `ZIM_MEDIA_URL` and
`ZIM_MEDIA_SECRET` instead and reaches no relay: its house services are the keys in its own environment
(`EMPIRIO_API_KEY` for the house voice, `LIVE_VOICE_OPENAI_KEY` for GPT-Live paid by the wallet,
`HOUSE_AI_DEEPSEEK_KEY` for the reserve AI, and the keys above for the rest), as on TALOS's own site (the ADR's
section 8 says who pays what there). `WALLET_RELAY_SERVE=on` is TALOS's own site's alone: it makes that server the
relay other installations reach.

**Direct Google Workspace (optional).** To connect Gmail, Google Calendar and Google Drive directly without Composio
or `GOOGLE_RELAY`, create an OAuth client in Google Cloud Console (`https://console.cloud.google.com/apis/credentials`),
enable the **Gmail API**, **Google Calendar API** and **Google Drive API**, add `{PUBLIC_URL}/api/app/connectors/oauth/callback`
as an authorized redirect URI, and set `CONNECTOR_GOOGLE_CLIENT_ID` and `CONNECTOR_GOOGLE_CLIENT_SECRET`:

- **Google Workspace organizations (Internal):** choose user type **Internal** on the OAuth consent screen. Accounts in
  your Google Workspace domain authorize immediately with zero Google app verification review or user caps.
- **Consumer `@gmail.com` accounts (External):** choose **External**, add your team as test users while in Testing
  mode (refresh tokens expire after 7 days), or submit Google OAuth verification for Production use.
- **Incremental bundles:** `CONNECTOR_GOOGLE_BUNDLES` defaults to `calendar,drive,gmail`. Set `drive_file` instead of
  `drive` (or alongside it) to offer the narrower `drive.file` scope (only files created or opened through the connector).
- **Gmail push notifications (optional):** without Pub/Sub, Gmail routines poll incrementally via `history.list`. For
  instant push delivery, grant `gmail-api-push@system.gserviceaccount.com` **Pub/Sub Publisher** on a topic, set
  `CONNECTOR_GOOGLE_PUBSUB_TOPIC=projects/<project>/topics/<topic>`, point a push subscription with OIDC authentication at
  `{PUBLIC_URL}/api/webhooks/google/gmail`, and set `CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE` to that webhook URL.

**Your own MCP servers know who is calling (optional).** An MCP server you run for your own workspace
(an internal tool your agents use) gets nothing with a call but its key, and a key that leaks works from
any other workspace and from anywhere on the internet. List the server's host with a secret the server
holds too, and every tool call an agent makes to it says, verifiably, who is calling:
`MCP_CALLER_IDENTITY=tools.example.com=<secret>` (a bare lower-case host name; a secret of at least 32
characters, `openssl rand -base64 48`; several pairs separated by commas, with no spaces), then restart.
Connect the server as usual, by its address in **Settings → Connectors**. Each `tools/call` to it then
carries, in the request's `params._meta["chat.agentes/caller"]`, a JWT signed with the secret (HS256):

| Claim | What it is |
| --- | --- |
| `iss` | This instance: the origin of `PUBLIC_URL` |
| `aud` | The server's host |
| `org`, `agent`, `conn` | The ids of the workspace, the agent and the connection |
| `run` | The run's id (absent for the rare call made outside a run) |
| `user` | The id of the person the run acts for; absent when nobody is behind it, as in a routine's run |
| `iat`, `exp`, `jti` | When it was made, 60 seconds later, and an id that is new for every call |

In your server: check the signature with the algorithm pinned to HS256, that `aud` is your host and `iss`
your instance, that `exp` hasn't passed and that this `jti` wasn't used before; then serve only the `org`
and `agent` you expect. Refuse a call with a tool error, not HTTP 401, which marks the connection as
needing to be reconnected. Listing the tools carries no statement, since no agent is calling yet, so keep
the tools' names and descriptions free of anything private. A host that isn't listed gets nothing, and
neither does a server over http or on a port other than 443. [ADR 0181](docs/adr/0181-mcp-caller-identity.md)
has the rest.

**Deleting workspaces and accounts.** An owner deletes a workspace in **Settings → General**, with a
code emailed to them (with no email set up, their password instead): it turns read-only for everyone at
once, its agents stop, and it is deleted for good 7 days later. Until then any owner can restore it. An
account is deleted from **Settings → Your account**, or the account page on the phone, with the same
proof: it is signed out everywhere at once and deleted for good 7 days later, and signing in before
then restores it. The workspaces where it was the only member are deleted with it, on the same date. With Sign in with Apple, register `EMAIL_FROM`'s domain in Apple Developer › Sign in with Apple for Email
Communication (SPF and DKIM passing): someone who hid their address gets mail only from senders
registered there, so without it they would get no code. What lives outside the server stays:
the agents' folders on connected computers until the runner is removed, files in a workspace's own
bucket, a GitHub App installed on GitHub, and your database dumps until `BACKUP_RETENTION_DAYS` drops
them. With email set up, the members hear when a workspace is deleted and when it comes back.

**Operator API (optional).** For your own automation: look up any workspace or account on the
instance. Off unless `OPERATOR_API_TOKEN` is set (at least 32 characters, `openssl rand -base64 48`);
then a second listener on `OPERATOR_API_PORT` (3001) serves `/api/operator/v1`, called with
`Authorization: Bearer <token>`, and its OpenAPI document is at `/api/operator/v1/openapi.json`. That
port reaches every workspace, so never publish it or put it behind your proxy: the compose file
doesn't publish it, and containers on the same Docker network reach it as `http://talos:3001`.
For a caller that only looks things up, set `OPERATOR_API_READ_TOKEN` too (a different value, same
length): it is accepted for `GET` requests alone and never for `GET /review/...`, and anything else
it asks for is refused (403). It still reads names, emails and IP addresses, so keep it as private.
`GET /users?q=` finds an account by part of its address or name, `GET /resolve?ref=` says what a
pasted link, an `@handle` or an id names, and `GET /orgs/{orgId}/members`, `/channels` and `/agents`
list who and what is in a workspace, never what was written there.
`GET /orgs/{orgId}/runs` lists a workspace's runs with what each waits for or failed with,
`GET /runs/{runId}/trace` shows one run step by step, `GET /orgs/{orgId}/timeline` puts a conversation's
messages, routing decisions and runs in order, and `GET /messages/{messageId}/explain` says why a message
did or did not start a run: ids, codes, times and sizes, never a message's text or what a tool was given
or answered. `GET /orgs/{orgId}/tool-calls` lists the tools a workspace's agents called (`?groupBy=tool`
for counts): which tool, whether it is the server's own or a connected app's, and how each call ended.
`GET /orgs/{orgId}/connections` lists what a workspace connected (apps, mailboxes, databases) with each
one's state and last error, `GET /orgs/{orgId}/audit` its audit log without the entries' details,
`GET /orgs/{orgId}/asks` what its agents asked of people and of each other (`?open=true` for what still
waits) and `GET /orgs/{orgId}/routines` its routines with their latest firings: never a credential, what
was asked or answered, or a routine's name or instructions. A connection's `label` is what its workspace
calls it, which is a mailbox's address or a database's host when nobody named it; an audit entry's
`targetId` is a name where the target has no id (a tool, a repository, a wiki folder).
`GET /orgs/{orgId}/notifications?userId=` lists what one person was notified of and the pushes that
carried it, never a notification's words; `GET /orgs/{orgId}/access?userId=&targetKind=&targetId=` says
whether a person reaches an agent, a channel, a task, a file or a computer, and the rule that decides;
`GET /orgs/{orgId}/unanswered` lists people's messages no run answered, each with why (`?summary=true`
for counts); and `GET /email-jobs?to=` lists the emails queued to one address with their state, never
the address, a subject or a link.
`GET /jobs` lists the job queue without the jobs' payloads (`?stuck=true` for the ones nobody took,
`?summary=true` for counts by kind and status), `GET /usage` adds up the tokens and cost of model calls
for the instance, a workspace, an agent or a run, and `GET /orgs/{orgId}/machines` and
`GET /machines/{machineId}` say what is on a computer and what waits for it: its runner and CLI versions,
its AI accounts, open tasks and waiting runs, never a token, a hostname or an address.
With the token set, the server also keeps 90 days of events for it to read (`GET /events`: sign-ups
with their email, sign-ins with their IP address and browser, workspaces, invitations, agents, emails
sent and runs finished, as metadata), and `GET /review/...` shows what one run or task did, with
credentials masked; every such read is recorded as an event. `PUT /orgs/{orgId}/standing` puts a
workspace on hold (its agents stop) or suspends it (nobody can use it, and what its agents are doing
stops), and brings it back (with `SUPPORT_EMAIL` set, its people see where to write about it); `PUT /orgs/{orgId}/agents/{agentId}/hold` stops one agent, and
`PUT /users/{userId}/block` signs an account out everywhere and keeps it out until you unblock it.
`PUT /orgs/{orgId}/deletion-hold` keeps a workspace an owner deleted from going after its 7 days (a
legal hold), closed, with everything in it, without telling it.
`GET /analytics` and `GET /analytics/connectors/{connector}` say how much each connector is used,
by day, workspace and agent, in counts the server always keeps: never what a tool was sent or answered.
`GET /analytics/work` and `GET /analytics/work/orgs/{orgId}` say how much the agents work and spend:
turns by who started them and how they ended, waits for room on a computer, reply times, and tokens by
type and who pays, with what they would cost through the API, per workspace or per agent, never what anyone wrote.
`MACHINE_PROVISIONING=external` (with the token) is for giving every workspace a computer of its own
from a provisioner you run: it lists the workspaces still waiting (`GET /machine-requests`), says how
far each one is, and asks for a single-use code that the computer connects with
(`POST /orgs/{orgId}/machines`): write it to a file only the runner's user can read and run
`talos-runner pair --server <url> --enroll-file <file>` there (or pass `--enroll-file` to the installer),
which removes the file as soon as it is read. Leave it `off` and people connect their own computers.

`MACHINE_PROVISIONING=kiri` gives every agent its own computer in a Kiri container (ADR 0279), rather than one
shared runner for the workspace. Install Kiri on the host first (`curl -fsSL https://runkiri.com/install.sh | bash`),
then download `/install/docker-compose.kiri.yml` beside it, set `KIRI_GID` to the numeric group of the socket (`stat -c %g /run/kiri/docker.sock`), and run compose with both files (`-f docker-compose.yml -f docker-compose.kiri.yml`); that mounts
`/run/kiri/docker.sock` and turns the mode on. The container is stopped when its agent has been idle, so it consumes
no CPU or memory, and the next message or screen view starts the same container with its files and desktop state.
The agent computers use the minimal `ghcr.io/personed/talos-computer:edge` image: runner, XFCE/TigerVNC,
agent-browser and Obscura, without the API server or Chrome. Kiri pulls it once when its own image store does not
have it yet, and the updater pulls later versions with the app through Kiri's socket. A sleeping computer with an
older image is recreated on its next use, keeping its volume; unused old computer images are pruned. One active computer is capped by
`KIRI_COMPUTER_MEMORY_MB` (512 MiB, swap included) and `KIRI_COMPUTER_CPU` (0.75 CPU) by default; stopped computers
use no CPU or memory. `KIRI_SERVER_URL` is the address those containers use to reach the server; it is required when
the derived loopback address cannot reach it from a container (for a local compose install, use a public URL or
publish the server with `BIND_ADDRESS=0.0.0.0`).

**Stall-and-noise report (optional).** With `OPS_REPORT_EMAIL` set (one address, or several separated by
commas) and email set up, the server emails the previous UTC day's report every day at about 01:00 UTC: for
each workspace, where agents stopped although someone waited on them (a mention that woke nobody, a run that
could only read, work an agent said it would do and didn't, a hand-off or a person left without an answer, a
limit, a background task that failed at its start) and where they acted for nothing (runs that ended without a
word, answered only a thanks, or were woken with nothing to do, with their tokens and cost), against the daily
average of the 7 days before. Workspace names and counts only, never what anyone wrote.
`docker compose exec talos bun run report:autonomy` prints the same table at any time (`--day 2026-10-30`
for another day, `--org <workspace id>` for one workspace).

</details>

<details>
<summary><b>Optional services and what they receive</b></summary>

**The usage report.** The instance sends TALOS anonymous usage statistics: counts such as people,
agents, machine sizes, AI tokens used and how much data the agents' browsers send and receive, never
messages, files, names or sites. The first goes about an hour after the server first starts, then one a
day at that time, restarts or not (one that came due while the server was off goes about 10 minutes
after it starts again), as JSON in a POST to `TELEMETRY_URL` (`https://painel.talos.app/v1/report`).
It passes through Cloudflare, which sits in front of TALOS and decrypts it on the way.
A send that fails is tried again three times within about 2.5 hours, then dropped: the next day's
report replaces it. These are all its fields:

| Field | What it is |
| --- | --- |
| `report` | The report's format: `1`. |
| `instance` | A random id made at the server's first start. Nothing else in the report identifies the server. |
| `version`, `edition`, `install` | The server's version, as `/api/health` gives it (`0.0.0` while releases aren't numbered yet); `selfhost`; `docker`, `native` or `desktop`. |
| `os`, `arch`, `uptimeHours` | The server's system (`linux`, `darwin`), processor (`x64`, `arm64`) and hours since it started. |
| `host.size` | The machine the server runs on: its logical CPUs (`cpus`) and memory (`memoryGb`, to 0.5 GB), the disk holding the server's files (`diskGb`, to 1 GB: `FILES_DIR`, the data volume with Docker, else its working folder), and `limit` (`cpus`, `memoryGb`) when a container lets the server use less of the machine. |
| `host.container` | Whether the server runs in a container. |
| `host.load` | How busy that whole machine got over the last day, sampled every 5 minutes: the average and highest load per CPU (`loadAvg`, `loadPeak`: the 5-minute load average divided by the machine's CPUs, 1 is every CPU busy), the average and highest share of its memory in use (`memoryAvg`, `memoryPeak`, from 0 to 1), and the hours the samples cover (`hours`); `null` with no sample from the last day. |
| `organizations` | How many workspaces. |
| `people` | How many accounts (`total`), and how many used the server in the last 1, 7 and 30 days (`active1d`, `active7d`, `active30d`). |
| `agents` | How many agents, archived ones aside. |
| `computers` | The computers connected to the server and seen in the last 30 days, with agents or not (this server's own, once for all the workspaces it serves, plus the ones people connected and one given by a provisioner), one line for each `kind` (`host`, `connected`, `managed`), `os`, `arch` and `size` (as above, or `null` when their runner is too old to say), with how many computers are alike (`count`), how many `agents` use them, their last day's `load` (as above, their averages averaged and the highest peaks, or `null` when none said how busy it got in the last day), and `browserTraffic`: what the agents' browsers on them sent and received over the last day, as their Chrome counts each request's headers and body (`upMb`, `downMb`, in MB), the `hours` counted and how many of the line's computers said (`computers`), `null` when none did. Only the agents' browsers are counted, never the rest of the computer. The 50 lines with the most computers. |
| `lastDay.runs`, `lastDay.toolCalls` | Agent runs started, and tool calls they made, in the last 24 hours. |
| `lastDay.desktopMinutes`, `lastDay.terminalMinutes` | Minutes people watched or controlled agents' desktops, and had terminals open, in the last 24 hours. |
| `lastDay.models` | For each AI provider and model used in the last 24 hours (the 50 most used): `provider`, `model`, `calls`, `inputTokens` (cached ones included) and `outputTokens`. A model that isn't in TALOS's model list (a name someone typed, a deployment, a fine-tune) goes as `other`. |

It never holds messages, files, names, emails, hostnames, paths, prompts, IP addresses, the sites agents'
browsers visit, or ids of workspaces, people or computers (the request itself comes from your server's
address, as any request does). `docker compose run --rm talos telemetry` (without Docker,
`agentes-server telemetry`) prints exactly the next report, whether it is on or off, and sends nothing.
In the app, **Settings → General → Usage statistics → See what is sent** shows the same. Turn it off
either way:

- `TELEMETRY=off` in `.env`, then `docker compose up -d` (the server reads it when it starts); without
  Docker, in `~/.agentes/.env`, then start it again. This wins over the switch below.
- The switch in **Settings → General → Usage statistics**. Only the installation's first account (the
  person who set it up) sees it.

**Feedback.** The apps have a feedback form (**Send feedback**, at the bottom of the sidebar), and an
agent can send one when a person asks it to or agrees to its offer. Each one
goes to the TALOS team, who make the app, and the form says so before the person sends it.
Nothing goes by itself: only when someone presses **Send**, and only that message, as JSON in a POST to
`FEEDBACK_URL` (`https://talos.app/api/feedback/inbox`), through Cloudflare like the usage
report. It holds what the person wrote; their name and email address, to answer them; the workspace's
name and their role in it; the thing they reported and its words, when they right-clicked one and left
it in; the screen they were on (its path, with its ids), the agent open and what it thinks with, the
language, the browser, the window, the app's build and its last errors; the server's version; and up
to three pictures they added (a video isn't offered). Never a conversation, and nothing that says which
server it came from beyond the request's own address. TALOS mails it to its team and keeps no
copy on the server that received it. To turn it off, set `FEEDBACK_RELAY=false` in `.env` and start the
server again: the apps show no form and agents can't send any.

**Downloads and updates.** Installing and updating fetch files from TALOS, and those requests
carry nothing about the instance beyond what any download does: the installer
(`curl -fsSL https://talos.app/install`), the compose file the setup fetches into a folder that has
none (`https://talos.app/install/docker-compose.yml`), the packages that run it without Docker
(`https://talos.app/api/native/latest` names them, `/api/native/download/…` serves them), and
the desktop app's own updates: a check at start and every 6 hours
(`https://talos.app/api/desktop/latest`, naming its system and processor) and, when it installs
one, `https://talos.app/api/desktop/update` (its version and package type too) and
`/api/desktop/download/…`. The page that offers the app asks
for its newest version from the browser (Connect a computer, above, says what that request carries).
With `SERVER_UPDATE_CHECK` on (the default) the instance asks TALOS once a day which server version is the newest
(`https://talos.app/api/server/latest?from=<its commit>`), carrying nothing else about it.
Beyond that, the instance itself downloads nothing from TALOS. With `UPDATES` on (the default) it reads, at most every 3 hours while the owner has the app
open, the newest image's description from its registry (`https://ghcr.io/v2/talosapp/talos/…`, without an account) and,
when the owner opens the update, the list of changes from GitHub's public API
(`https://api.github.com/repos/TALOSAPP/talos/compare/…`). Neither request carries anything about the instance
beyond what any download does.

**Help pages.** The app's help links ("How computers work", "About this computer") open the public docs at
`https://talos.app/docs`, in the reader's language (`/pt/docs`, `/zh/docs`, `/fr/docs`…), the same pages for
every server. They open in a new tab with no referrer and carry only the page, the language and the section, never
your server's address. An old link to `/help/<page>` on your server answers 301 to that page on the docs site
(`?lang=`, else the browser's language, else English), and the browser keeps the `#section`.

An agents' computer, this server's own included, downloads Bun from GitHub when it is set up, and, on
Linux, the packages agents' screens need from the system's own package sources; a Linux server set up
with `--system` also gets Google Chrome and its updates from Google's apt repository
(`dl.google.com`).

Besides that report and the model providers each organization chooses, the instance talks to a third
party only when you turn that service on:

| Service | Turned on by | What it receives |
| --- | --- | --- |
| Claude (Anthropic), OpenAI, Gemini (Google), DeepSeek, Kimi, Z.ai, MiniMax, Command Code, NVIDIA NIM, SubQ | An organization's key | What an agent reads to answer: its instructions, the organization's context, recent messages, and the files and tool results it opens. Summaries and memory upkeep use the same key. |
| Another provider (OpenAI- or Anthropic-compatible) | An organization's endpoint (Settings → AI and usage → Other provider) | What the other model providers receive, sent to the address the organization typed. When it is saved, the server also reads that address's model list and makes one small test call per model. |
| OpenRouter | An organization's key | What the other model providers receive, passed on by OpenRouter to the model's own provider (the organization's OpenRouter privacy settings decide which may keep it). While a workspace has an OpenRouter key, the server also reads OpenRouter's public model list, with no key: about once an hour, and up to once a minute while agents' runs ask for a model the list lacks. |
| Devin | A workspace's Devin connector (OAuth or its own API key) | The prompts, titles, tags, messages and other arguments an agent sends to Devin's MCP tools, plus the session statuses, events and outputs it reads there. Sessions run in the connected Devin account and consume that account's plan allowance or credits; TALOS does not treat Devin as a model provider. |
| OpenCode | Always on | Nothing of yours: the server reads OpenCode Go's public model list, with no key, at boot and about once an hour, so that plan's model picker stays current. If the list is out of reach, the picker uses the list built into this version. |
| TypeSafe Jev | `TYPESAFE_API_KEY`, or the key the owner adds in **Settings → AI and usage** (the variable wins). Either way it is your own key, so TypeSafe bills your account; with an OpenRouter key (`sk-or-…`) the same requests go through OpenRouter, which passes them on to TypeSafe and bills your OpenRouter account. During Jev's courtesy week (no key yet, started by the owner), the same requests go through talos.app, which passes them on to TypeSafe on TALOS's key and keeps only a count. With neither, a workspace with Doug Wallet credits sends them through TALOS's wallet relay (below). | To pick which agent answers a message nobody @mentioned: the channel's name and topic, the message (up to 4,000 characters), recent messages (up to 800 each), and the name, role, description and tools of the channel's agents. To pick an agent's model or the tools it loads: its name, role and instructions (up to 1,500 characters), the message (up to 2,000) and recent messages (up to 400 each). Also the messages and memory items it is asked to judge (a request to stop, a hand-off, a permission change, whether to archive a memory), a long run's task and latest words with the tool calls and the start of the results it may set aside, a mission's commands it is asked to rate with the mission's goal and current step, the names and descriptions of a connector's tools, and, when a message meets no AI connected, that message (up to 4,000 characters), to tell whether it asks to connect one. On agents' computers, what is on the screen it is asked to look at: the page's address, its text and a screenshot. Without it, a small model on one of the organization's API keys picks and judges instead, each person's own plan picks for their own messages, and simple rules do the rest. Some memory and tool decisions go back to what they did before Jev, nothing guesses what to connect, and nothing is read from images. |
| Voyage AI, DeepInfra, OpenAI or another embeddings server | `EMBEDDINGS_PROVIDER=voyage` with `VOYAGE_API_KEY`, or `EMBEDDINGS_PROVIDER=openai` with `EMBEDDINGS_URL` | The text of what `EMBEDDINGS_KINDS` lists (memory items by default) as it is indexed, up to 8,000 characters each, and search queries. The `embeddings` profile keeps them on this machine. Without one, search is full-text only. |
| Web search for agents | Always on: DuckDuckGo's HTML page with no key, unless `BRAVE_SEARCH_API_KEY` (Brave Search) or `SEARXNG_URL` (your own SearXNG) is set, or a workspace's Doug Wallet pays for Brave through TALOS's wallet relay (below); an agent with a browser on its computer searches there instead (Google, then Bing or DuckDuckGo) | The words an agent searches for (`web_search`). `web_fetch` opens the public pages an agent asks for, from this server: never an internal or private address. |
| Reading, mapping and crawling pages (Firecrawl) | `FIRECRAWL_API_KEY` (hosted Firecrawl) or `FIRECRAWL_URL` (your own); off by default (docs/adr/doug-0068-firecrawl.md). Firecrawl Local, which the image ships (off by default; turn on with `FIRECRAWL_LOCAL=on`, docs/adr/doug-0113-firecrawl-local.md), runs on this server and talks to no third party unless `FIRECRAWL_LOCAL_CLOUD` says so. With none of these, a workspace's Doug Wallet pays for the hosted Firecrawl through TALOS's wallet relay (below) | The address of a page `web_fetch` couldn't read itself (blocked, failed or empty), or of a site `web_map` or `web_crawl` couldn't reach from here. Pages this server read are never sent. With `FIRECRAWL_LOCAL_CLOUD=auto`, also the address of a page Firecrawl Local can't load. |
| Composio | `COMPOSIO_API_KEY`, or through TALOS's connector relay (below) | Gmail and Outlook mailboxes for agents, and the services connected through it (Google Drive, Calendar, Sheets and Docs, Slack, Microsoft Teams, OneDrive, HubSpot, Salesforce, Zendesk, Asana, Figma, Intercom, Dropbox, Square, Instagram, Facebook, LinkedIn, YouTube, Pinterest, Reddit and WhatsApp Business): Composio holds those connections, and what agents read or write there passes through it, files included. IMAP mailboxes and the other connectors connect directly. |
| TALOS connector relay | No `COMPOSIO_API_KEY`, unless `COMPOSIO_RELAY_URL=off` | Once, to register the instance: its `PUBLIC_URL` and version. Then everything the server would send Composio (above): which app a person connects and the address their sign-in comes back to, and each tool call's arguments and answer (a post's caption and media links, an email's text), which the relay passes to TALOS's Composio project without keeping them. The apps' sign-ins are held in that project. The relay counts calls, connections and events per installation. |
| Wallet relay | Only with an explicit private `WALLET_RELAY_URL` and no direct service or local generator | Once, to register the instance: its `PUBLIC_URL` and version. Then, with the workspace's id on each call, a workspace's balance, usage and top-ups (the pack, and the address Mercado Pago's checkout comes back to), and, for each service a workspace pays with credits and has no key of its own for: images and videos (the request, its reference files and the finished file, passed to the wallet service); the fixed IP's address and credentials (the websites themselves go through the proxy, never talos.app); a call's audio on the house voice; on GPT-Live, the session's setup (the agent's instructions, the browser's connection offer, a hashed id of the person) and its control messages; Jev's questions (as for TypeSafe Jev, above); recordings to transcribe, with their type, language and the workspace's names to listen for, and the text of the WhatsApp agent's voice notes; search terms, page addresses, crawls and place searches; and the reserve AI's and the navigator's requests (the conversation it answers, a page's task and what it saw). The relay passes each on to the wallet service or to the provider (Empirio Labs, OpenAI, TypeSafe, the speech engines, ElevenLabs, Brave, Firecrawl, Google, DeepSeek, OpenRouter) on TALOS's key without keeping it, and keeps only what each call cost, per workspace. |
| MillionSend or Resend | `MILLIONSEND_API_KEY` | Each email the app sends: recipients, subject and body, links included. `SMTP_URL` uses your own mail server instead. |
| TALOS push relay | A phone signed in to the instance: an Android phone unless `FIREBASE_SERVICE_ACCOUNT` is set, an iPhone unless `APNS_KEY` is, neither when `PUSH_SENDER` is `direct` or `off` | Once, to register the instance: its version. Then, for each push to that phone: its push token (FCM's or Apple's; for an iPhone also the app's bundle id), a title (up to 80 characters), a line of text (up to 180) and what the notification opens (ids of the workspace, conversation or request), which the relay passes to Firebase Cloud Messaging or to Apple without keeping them. |
| Firebase Cloud Messaging (Google) | An Android phone signed in to the instance (through the relay above, or directly with `FIREBASE_SERVICE_ACCOUNT`) | For each push to that phone: its FCM token, the title, the line of text and what the notification opens. Directly, also a request signed with the service account's key, for an access token. |
| Apple Push Notification service | An iPhone signed in to the instance (through the relay above, or directly with `APNS_KEY`) | For each push to that iPhone: its device token, the app's bundle id, the title, the line of text and what the notification opens. Directly, each request also carries a token signed with the APNs key, and a Live Activity's updates carry what it shows: the agent's name, role and line, the steps of its plan, its question and answers, and what it delivered (never through the relay). |
| Your browser's push service (Google, Mozilla, Apple, Microsoft) | Someone turns on **Notifications in this browser** (`WEB_PUSH=off` hides it) | For each push to that browser: the notification encrypted to that browser (RFC 8291), which the push service can't read, the instance's public key, and a contact for the instance: `PUBLIC_URL` when it is a public https address, else the `EMAIL_FROM` address, else TALOS's site. |
| A Sentry-compatible server you choose | `SENTRY_DSN`, `SENTRY_WEB_DSN`, `SENTRY_MOBILE_DSN` | Error reports, below. |
| This server's public address | The setup, when a public domain is chosen | One request to `https://talos.app/install/ip`, which answers the address it came from, to show what to point the domain at. Out of reach, the setup reads the machine's own addresses. |
| Tailscale | `COMPOSE_PROFILES=tailscale`, or the desktop app's **Reach it from your phone and teammates** | Its coordination server keeps the server's name, tailnet addresses and public keys, as for any device in your tailnet. Connections are encrypted end to end (WireGuard), through Tailscale's relays when no direct path exists; with Funnel, visitors' connections pass through Tailscale's servers, still encrypted to this server. The HTTPS certificate comes from Let's Encrypt, which publishes the server's name in the public Certificate Transparency log. |

**Error reports (optional).** With `SENTRY_DSN` (a project's DSN on a Sentry-compatible server), the
server reports its unexpected errors: crashes, requests that fail with a 500, background jobs that fail,
socket handlers that fail, and a boot that fails. With `SENTRY_WEB_DSN`, the web app and the desktop app
report theirs, and a page that breaks shows the code of its report. The phone app reports its own to
`SENTRY_MOBILE_DSN`, else to `SENTRY_WEB_DSN`, including a view of an agent's screen that never opens. A report holds the error and its
stack, the version (`APP_VERSION`, else the server's own), `SENTRY_ENVIRONMENT`, the route as a pattern
(`/api/app/organizations/:orgId/channels`), the request id, the HTTP method and status, a job's kind and
attempt, and internal ids of the workspace, person, agent, run and computer. It never holds messages or
mail, files, prompts or what models answer, tool inputs or outputs, names, emails, IP addresses, cookies,
auth headers, request or response bodies, or keys and tokens: emails, addresses and anything like a key
are masked in error messages too, a failed database query keeps its SQL without its values, and a wiki
page's name in an address is masked. A 4xx or an expected refusal (a computer that is offline) is not an error. Errors
only: no traces, sessions or replays. Unset, nothing is reported and the reporting code isn't loaded.
Browsers send their reports straight to that server, which sees their addresses as any server they
reach does.

A Gemini key without billing lets Google use what it receives.

Connectors (MCP servers, GitHub, Linear and the others) receive what agents send them, within the
scopes you grant each agent. Installing a skill from a private GitHub repository downloads it from
GitHub on the server, with the workspace's GitHub connection (a token pasted in **Settings → Connectors** works
without an OAuth app) or the GitHub App.

</details>

<details>
<summary><b>GitHub as an app</b></summary>

Connected with a person's GitHub account, agents open pull requests and comment as that person. With the
GitHub App, they do it as the app: pull requests, issues, comments and commits come from the app's bot, each
body ends with one line naming the agent and the person it works for, and commits credit that person
(`Co-authored-by`) when they signed in with GitHub. Where the app isn't installed, the account connection is
used, as before.

Every commit an agent makes, through GitHub or with git on its computer, ends with its own line too:
`Co-authored-by: <agent's name> <noreply@talos.app>`, next to the coding CLI's own (`Co-Authored-By: Claude …`)
and the person's, never twice. It is on by default; to turn it off for the whole workspace, ask any agent ("stop
adding your co-author line to commits"), and ask again to turn it back on. On a computer the runner adds it with git
hooks of its own, handed only to the agents' processes through their environment: your own git, outside them, is
never touched, each repository's own hooks (husky's included) still run first, and Git LFS still sends the files
the agents push. That needs a runner from this release on (protocol 63); with an older one, only a chat turn's
instruction asks the agent to add it.

There are two ways to set the app up:

- **From Settings.** The server's owner opens **Settings → Connectors** and, on the card **This server's GitHub
  app**, chooses **Create the app on GitHub**. GitHub creates the app under their GitHub account with everything
  filled in, and sends them back; the app's keys are kept sealed in the database (they open only with this
  `TALOS_SECRET`). To own it under a GitHub organization, transfer it on GitHub afterwards. Only the server's
  owner sees the card. The phone app's **Create in the browser** opens it on the web.
- **With environment variables** (they win when set): register a GitHub App by hand and set `GITHUB_APP_ID`,
  `GITHUB_APP_PRIVATE_KEY` (the PEM, raw or base64), `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`,
  `GITHUB_APP_CLIENT_SECRET` and, with a webhook, `GITHUB_APP_WEBHOOK_SECRET`. Register it with:
  - Callback URL `{PUBLIC_URL}/api/app/github-app/callback`, with **Request user authorization (OAuth) during
    installation** on.
  - Webhook URL `{PUBLIC_URL}/api/github-app/webhook`, optional: without it, agents don't hear what happens on
    GitHub, and the GitHub panel checks the installations with GitHub when it opens. Subscribe it to Issues, Issue
    comment, Pull request, Pull request review, Pull request review comment, Pull request review thread, Discussion
    and Discussion comment (an app made from Settings has them; one made before shows its owner which to tick, with
    its page on GitHub).
  - Repository permissions, read and write: Actions, Administration, Attestations, Checks, Code scanning alerts, Commit
    statuses, Contents, Custom properties, Dependabot alerts, Dependabot secrets, Deployments, Discussions,
    Environments, Issues, Merge queues, Packages, Pages, Projects (classic), Pull requests, Repository security
    advisories, Secret scanning alerts, Secrets, Variables, Webhooks and Workflows; Metadata read. Organization
    permissions: Members read, Projects read and write. Installable by any account.

Then an admin of each workspace installs it on the repositories its agents may use: connecting GitHub offers
**The TALOS app** first, and **GitHub repositories** in **Settings → Connectors** has **Install the TALOS
app** (on the web and the phone). Each account it's installed on has **Manage on GitHub**, GitHub's page where that
account's repositories are picked, and **Remove**, which also uninstalls the app from that GitHub account. Without a
GitHub account connected, the app alone is the workspace's GitHub (**Connect a GitHub account** adds one). GitHub
Projects on a personal account need an account. Admins who aren't the server's owner are told the owner can create
the app while it's missing. Only an installation made from a workspace's install links to it: one installed on GitHub
directly, or approved there from a member's request, is refused until it is removed on GitHub and installed again from
**Settings → Connectors**.

Each call an agent makes gets a token with only what its tool needs, and deleting a repository or adding a ruleset
asks a person first. An app created before has fewer permissions: add these on GitHub (the app's settings,
**Permissions & events**) and each installation's account accepts them there. Until then, what needs them goes
through the account connection, or tells the agent an admin must accept them.

</details>

<details>
<summary><b>Agent computers</b></summary>

Agents run commands and code, drive a browser, and can think with Claude Code or Codex on a
computer that runs the runner: this server itself (This server as the agents' computer, below) or
one you connect, a server, a VM or a laptop.

**Settings › Devices › Connect a device** shows the command for this instance:

```sh
curl -fsSL https://chat.example.com/api/machines/install.sh | sh
```

The computer must reach `PUBLIC_URL`: it downloads the runner from there, sends files back through
it, and clones and pushes the agents' GitHub repositories through it.
With the GitHub App set up (GitHub as an app, above) and installed for a repository, agents' computers fetch
that repository straight from github.com (a one-hour, read-only token for that repository alone)
and still push through your server, so the computer must reach github.com too; without the App,
clones go through your server. A computer runs at most two clones at once, and a clone goes on when
your server restarts. Clones fetched from github.com share a cache that is never pruned (checkouts
borrow its objects): `~/.agentes-runner/git-cache` on a single-user computer, `/var/cache/agentes-git`
on a computer that runs each agent as its own user (owned by a system user `agentes-git` the runner
makes; each agent reads only the repositories GitHub let it fetch, through an ACL, so install the
`acl` package there, or clones go without the cache). Remove a repository's folder there only once no
agent's checkout of it is left.
On Tailscale, install Tailscale on it and sign in to the same tailnet first. The runner runs on
Bun 1.3.5 or newer: the computer's own, or one the installer downloads into
`~/.talos-runner/runtime` on Linux (`~/.agentes-runner` on a Mac, and on a computer whose runner was installed
there before) and checks against the SHA-256 in the script before running it (Linux
and macOS, x64 and arm64). Where it can't (another system, or no `unzip` or `python3` to unpack it),
it falls back to Node.js 22 or newer and says what that runner lacks: the agents' desktops and the
terminal. The installer prints a code and a link; open it signed in, confirm, and the computer joins
your organization. Then it installs a background service
(a systemd user unit or a launchd agent) where it can; otherwise run
`~/.talos-runner/bin/talos-runner start` (on a Mac, `~/.agentes-runner/bin/talos-runner start`) and keep it
running. Options go after `sh -s --`:
`--dir <folder>` (where agents work, default `~/talos`), `--name <name>`, `--no-exec` (files only,
no commands) and `--no-service`.

That computer runs the commands agents execute, the browser they drive (the computer's own Google
Chrome, which must be installed there: get it from google.com/chrome; it keeps itself up to date, and
each agent uses a profile of its own, never yours), and Claude Code, Codex, Cursor's, OpenCode's, xAI's Grok
Build, Google's Antigravity CLI or Cognition's Devin CLI when an agent thinks with a subscription signed in there (OpenCode's free models need no sign-in at all).
Install the ones you want on that computer, as the user that runs the runner: Cursor's with
`curl https://cursor.com/install -fsS | bash` (it lands in `~/.local/bin`, which the runner's PATH must
include), OpenCode's with `npm install -g opencode-ai@1.19.5`, Grok Build with
`curl -fsSL https://x.ai/cli/install.sh | bash` (it puts `grok` in `~/.local/bin` too; agents think with it only
through a Grok account added in Settings, AI and usage, never the computer's own sign-in. On Linux its sandbox needs
bubblewrap, `sudo apt install -y bubblewrap`, or Grok Build refuses to start and every turn fails), Google's
Antigravity CLI with
`curl -fsSL https://antigravity.google/cli/install.sh | bash` (`agy` in `~/.local/bin`; Gemini accounts sign in on Linux
computers only, each in a folder of its own, and a personal Google plan used this way is against Google's terms for
consumer plans: Gemini Enterprise or an API key avoids that), and Cognition's Devin CLI with
`curl -fsSL https://cli.devin.ai/install.sh | bash` (`devin`; agents think with it only through a Devin account added
in Settings, AI and usage, docs/adr/doug-0170-devin-brain.md). A runner in system mode (each agent
its own system user) needs the CLI where every agent's user can run it, not in one user's home: install it
under a shared folder and link it into `/usr/local/bin`, for example
`sudo env HOME=/opt/cursor sh -c 'curl https://cursor.com/install -fsS | bash'`, then
`sudo chmod -R a+rX /opt/cursor` and `sudo ln -sf /opt/cursor/.local/bin/agent /usr/local/bin/agent`;
OpenCode's release binary (`opencode-linux-x64.tar.gz` of github.com/anomalyco/opencode's `v1.19.5`)
extracted to `/usr/local/bin/opencode`; Grok Build with
`sudo env HOME=/opt/grok sh -c 'curl -fsSL https://x.ai/cli/install.sh | bash'`, then
`sudo chmod -R a+rX /opt/grok` and `sudo ln -sf /opt/grok/.local/bin/grok /usr/local/bin/grok`. Grok's installer
also makes `~/.local/bin/agent`, Cursor's name: where both are installed, link Cursor's `agent` last. The Antigravity
CLI the same way: `sudo env HOME=/opt/agy sh -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --skip-path'`,
then `sudo chmod -R a+rX /opt/agy` and `sudo ln -sf /opt/agy/.local/bin/agy /usr/local/bin/agy`.
On Ubuntu 24.04 or newer the Antigravity CLI has no terminal sandbox until AppArmor lets it make user namespaces
(its log says "Terminal sandbox unavailable: AppArmor restricts unprivileged user namespaces"): without one it asks
before every command, which a turn can't answer, so the agent says nothing. Give the binary a profile, with its real
path (`readlink -f "$(command -v agy)"`), in `/etc/apparmor.d/agy`:
`abi <abi/4.0>,` / `include <tunables/global>` / `profile agy /home/you/.local/bin/agy flags=(unconfined) { userns, }`,
then `sudo apparmor_parser -r /etc/apparmor.d/agy`. Never allow its commands in its settings instead
(`permissions.allow` with `command(*)`): they would run with no sandbox at all, as the runner's user.
On Linux, a runner that runs as a user (the setup's simple mode, or one you connected) boxes itself when the computer can
have a box (docs/adr/doug-0108-contained-runner-everywhere.md): no sudo, none of the computer's own files, no private
network (10/8, 172.16/12, 192.168/16, the Tailscale and cloud-metadata ranges are refused), the internet open and the
server's address reachable, and its coding CLIs then run without their own sandboxes, so a turn can `curl`, `git clone`
or install a package. It needs `bubblewrap`, `passt` and `nftables` (`sudo apt install bubblewrap passt nftables`, or
`--requirements box` in the installer, which the setup offers) and a kernel that lets a user make namespaces; the check
runs at every start, and where it fails the runner starts as before and logs why. `talos-runner box status` says
whether it is on, `box off` or `TALOS_RUNNER_BOX=off` turns it off, `box allow <folder>` shows a folder to it, and
`box exec <command>` runs a command in it as the agents have it. System mode (`--system`), a Mac and Windows keep the CLIs'
own sandboxes.
On Ubuntu 23.10 or newer (24.04 included), AppArmor lets only the programs a profile names make a user namespace, and
Ubuntu 24.04 brings none for `pasta`, which makes the box's. `--requirements box` (run as root, and by the setup) adds
one profile for it, `/etc/apparmor.d/talos-pasta`; the system's restriction
(`kernel.apparmor_restrict_unprivileged_userns`) stays on. Any user of that computer who runs `pasta` gets the same
allowance, as with Ubuntu's own profiles of this kind; `sudo apparmor_parser -R /etc/apparmor.d/talos-pasta && sudo rm
/etc/apparmor.d/talos-pasta` takes it back, and the box with it. On the server's own computer the setup ends by saying
what the box's check really found: on, or why it stayed off and the command to type.
Commands run as the user that runs the runner, so give it a dedicated user or a VM.
On a computer connected before the TALOS name, the `talos-runner` command is `agentes-runner`.
`talos-runner tools disable commands` (or `claude`, `codex`, `cursor`, `opencode`, `grok` or `antigravity`) turns a capability off on that
computer, and `talos-runner folders allow <path>` shares a folder besides the agents' own.

On a Linux server, the installer's `--system` option (below) installs Google Chrome from Google's apt
repository (its signing key checked against its fingerprint) when the computer has none, with a
systemd timer (`agentes-chrome-update.timer`) that upgrades it, and nothing else, every 6 hours. With the command
above, install Google Chrome yourself (on Debian and Ubuntu, the `.deb` from google.com/chrome adds
Google's repository). Computers that ran Chrome for Testing for their agents move to Google Chrome when
the installer runs again (or the runner updates, outside `--system`), and the agents stay signed in.
Without root nothing installs Chrome for you: `talos-runner update` and the installer say so, with
where to get it, and when a computer's runner connects without a Chrome, whoever connected it gets a
notification once (with the browser switched on there).

Google makes no Chrome for Linux on ARM, so there (an arm64 server or VM) the agents' browser is the
computer's Chromium: Debian's (`sudo apt install chromium`) or Ubuntu's snap (`sudo snap install chromium`).
`--system` installs Debian's with the same update timer, and agent-browser's arm64 build.

**Desktops and terminal (Linux).** On a Linux computer each agent can have a desktop of its own, with
its browser on it, that people watch live from the agent's page and take control of when it needs a
hand (to sign in, say); and people can open a terminal there, a shell as the agent. Both need the
runner on Bun 1.3.5 or newer (the installer's, above), and the desktop needs these packages (Debian
and Ubuntu names); then turn both on at that computer:

```sh
sudo apt install --no-install-recommends tigervnc-standalone-server xauth dbus-x11 xfce4-session \
  xfwm4 xfce4-panel xfdesktop4 xfce4-settings thunar xfce4-terminal adwaita-icon-theme \
  elementary-xfce-icon-theme fonts-noto-core fonts-noto-cjk
talos-runner tools enable desktop terminal
```

Keep `--no-install-recommends`: without it every desktop gets a screen locker nobody can unlock, more
background services, and a set of empty folders in each agent's home. `talos-runner status` says
whether each of the two can run there and, when one can't, what is missing. `fonts-noto-cjk` is for
Chinese, Japanese and Korean, which the agent's browser and apps otherwise show as empty boxes; it takes
about 91 MB on Debian 13 and on Ubuntu 24.04 (a download of 57 MB and 61 MB), and `--system --desktop`
installs it where apt has it.

`talos-runner desktop-check --agent <handle>` starts that agent's desktop, logs in to it and opens a
terminal, then stops what it started (stop the runner first). Agents use their desktop with the
**Use its desktop** permission, which new agents have. A desktop takes about 0.2 GB of memory on a full computer,
0.8 GB with a Chromium browser on it; a minimal Kiri computer uses Obscura, which measures in tens of MB. It starts the first time the agent, or someone watching, needs it, and
then stays on, so what a person left open there is still there later. Only when the computer runs short
of memory (under 1.5 GB free) or of displays (50) does it close the desktops nobody touched for an hour,
least used first; each starts again at its next use. An agent's desktop stops when the agent leaves the
computer (archived, or moved to another one).

Each agent's desktop has the TALOS look: its wallpaper and a dock at the bottom center (the Doug,
which opens the apps menu, then Browser, Files and Terminal), one workspace and no desktop icons; its
terminal's prompt shows the agent's name. Browser opens the agent's own browser on its desktop, the one
it browses with, so a person who signs in to a site there signs the agent in (the first time, unless
the runner installed it as it started, it is installed first, which takes about a minute). The runner
writes the look into that desktop's own settings (`<agent folder>/.agentes/home`, or the agent's own
home with `--system`), never your user's or the computer's, so your own desktop stays as it is. For
its rounded windows, also install Orchis and the SVG loader it draws its buttons with (Debian 12 and
13, Ubuntu 24.04; `--system --desktop` installs them where apt has them); without them the desktops
use GTK's and XFCE's own theme.
Orchis takes about 42 MB on Debian 13 with what it brings along (GTK 2's theme engines among them), and
its package alone about 84 MB on Ubuntu 24.04, where it carries every color variant (the desktops use
only Orchis-Light):

```sh
sudo apt install --no-install-recommends orchis-gtk-theme librsvg2-common
```

On Debian 13 and Ubuntu 25.04 or newer, also install the dock's plugin, so an app's open windows show on
its own icon in the dock (`--system --desktop` installs it where apt has it; Debian 12 and Ubuntu 22.04
and 24.04 don't have it, and there each open window gets a button of its own after the icons):

```sh
sudo apt install --no-install-recommends xfce4-docklike-plugin
```

What a person changes on a desktop (its theme, its panel) stays until the runner writes the look again:
for a new version of the look, once Orchis, the SVG loader or the dock's plugin is installed or removed
(running the installer again with `--desktop` installs them), when the agent is renamed, or when the
agent's folder moves (without `--system`, it is renamed with the agent's handle). The runner writes it
as a desktop starts, and into a desktop that is running once nobody watches it and its agent isn't using
it: its settings change in place and its dock starts over, so nothing open on it closes. A desktop whose
agent's folder moved keeps its look until its next start (after a reboot, say).

Admins, the agent's owner and whoever its current work is for can watch. Taking control and the
terminal are for the person who connected the computer, since they act as its user: by default every
agent runs as that one user, its desktop and terminal included, so whoever uses either can read the
other agents' folders, the sign-ins on that computer and the runner's token, as the agents' commands
can. Give the runner a user of its own, or a VM. On a Linux server, the installer's `--system` option
(as root) makes each agent its own user instead. Ubuntu's systemd can't do it (`--system` refuses
there): the setup's simple mode runs every agent as one shared user, `agentes`, which sees the other
agents' folders but not yours or the server's. On x64 it also installs `agent-browser` once for all
of them, in `/opt/agentes-runner/browser` (root's, checked against the SHA-256 in the installer;
running the installer again updates it), and Google Chrome from Google's apt repository when the
computer has none, kept current by the computer's package updates. If the installer can't download
them, it goes on: each agent downloads `agent-browser` at its browser's first use, and says so when
Chrome is missing. Since its agents run as the
person who connected it, a computer leaves the organization with them when they leave, are removed or
delete their account; one installed with `--system` is the team's and stays.

**Lodi's computer.** Lodi, the built-in agent every member talks to, works on the workspace's own computer (the
server's own, set up with `--system`), where each person gets a place of their own: a separate user with its
own files, browser, desktop and sign-ins, which only that person can watch or take control of, from Lodi's
page. A computer that runs every agent as one user (the simple mode, a Mac, a computer a person connected)
can't keep people's places apart, so Lodi has no computer there, and its page says so. Turn its commands,
browser or desktop off for everyone on its page, under what it can use. The computer's shared folder is
still shared: every agent and every person's Lodi reads and writes it.

Where others read what Lodi does (a channel, a dashboard widget, a routine that reports to a channel) it works in
one more place, shared by the whole workspace: one more user on that computer, "Lodi (shared)". Nothing of a
person's own place reaches it. A person's own place is used only for what that person asks Lodi in their own
conversation with it: a routine that reports there, or anything else nobody asked for there, has no computer.
Whoever may open any agent's computer (the admins of computers) opens it from the computer's page in Settings,
Computers. Turning all three of Lodi's computer permissions off ends that place and stops what runs there, and
turning one back on starts an empty one. The ended place's files stay on the computer's disk under a user nothing
runs as, until you delete that user.

**What an agent reaches on its computer (`--system`).** Each agent reaches the local ports its own
processes open (any port, port 0 included, on 127.0.0.1, ::1 or the computer's own addresses), and
nobody else's: another agent's listeners refuse it at once, so two agents can run dev servers, test
databases or Gradle on the same computer without seeing each other. The computer's own services refuse
agents too, except DNS: a database, an Ollama or a proxy you run there for them takes
`sudo talos-runner services allow tcp/11434` (also `list` and `remove`; it applies within 2 seconds).
The address the runner connects to, when it is this computer's loopback (`http://127.0.0.1:3000`), the
proxies the runner itself runs behind, and ports Docker publishes on the computer's other addresses
(Caddy's 80 and 443) stay open. TALOS reached through something running natively on this
computer (`tailscale serve`, an nginx or a Caddy outside Docker) takes
`sudo talos-runner services allow tcp/443` too, or agents can't push to its git. Container and VM
networks on the computer are closed to agents, except ports published on an address other than
loopback. Each agent also has its own `/tmp`, `/dev/shm` and `/run/lock`, in memory as the computer's
are (a tmpfs of its own, which counts in the agents' memory), and its own `/var/tmp` on disk (in
`/var/lib/agentes-runner-tmp`), cleared of what is 10 days old (30 in `/var/tmp`), so a socket or file
another agent leaves there is out of its reach, and its own adb server port
(`ANDROID_ADB_SERVER_PORT`). Agents can't schedule cron or at jobs, which would run outside their own
folders: the runner adds their users to `/etc/cron.deny` and `/etc/at.deny` (a job one scheduled before
may keep running: `crontab -r -u ag-…` removes it). This needs Linux 5.13 or newer, nftables
(`--system` installs it) and systemd built with `BPF_FRAMEWORK` (`systemctl --version` shows
`+BPF_FRAMEWORK`, as on Debian 13; Ubuntu's doesn't, so `--system` refuses to install there): the runner
checks it at each agent's start and starts nothing of that agent's where it doesn't hold, and the
agent's work fails saying why. For Android builds, install with `--agent-uid-range 20000-20999`: that
leaves the Kotlin compile daemon's ports (17001-17999) free; with the default range it compiles inside
Gradle instead, slower. This server's own computer always keeps the default range, which its
organizations share, so Kotlin compiles inside Gradle there. Two things stay shared between agents: a
server an agent binds to `0.0.0.0` is as reachable from outside the computer as your firewall lets it
be, so agents should bind private servers to `127.0.0.1`; and abstract Unix sockets (a name, not a file)
have no owner, so a program an agent runs that listens on one without checking who connects is open to
the other agents, and an agent can take a name another agent's program wants. An X display's name taken
before a desktop starts sends that desktop to another display, but an agent holding all 50 stops every new
or restarted desktop on the computer, and on this server's own computer the names span its
organizations.

**Memory and CPUs.** With `--system` the agents share the computer: none has memory or CPUs of its own,
so one agent's build may use every CPU and all the memory the agents have; when several want the CPUs,
each gets an equal share. All of them together stop at 75% of the RAM (50% on this server's own
computer), plus swap for a third of that, which keeps the rest for the system, the runner and, here,
the server. At that limit the kernel stops one process, usually the biggest (Chrome's pages first), and
only that process: the command it belonged to fails, and the agent is told it was most likely memory
(with systemd 253 or newer; a desktop or a task already running when you update gets this when it next
starts). What agents leave in `/tmp` holds RAM until they delete it or the computer restarts. To keep
it on disk instead, add `"agentTmpOnDisk": true` to `/var/lib/agentes-runner/config.json` as root (on
this server's own computer too, for all its organizations): each agent takes it at its first launch
after the next boot (until then it keeps the `/tmp` it has). The agents' `/tmp` is then a filesystem of
their own, made anew at every boot in `/var/cache/agentes-runner-tmp` with half of what the system disk
has free, so they can't fill that disk or take its inodes. It needs loop devices and `mkfs.ext4`
(e2fsprogs), which an unprivileged container doesn't have.
`talos-runner computer`, which any agent (or you) can run, prints what the computer has, what is free
for new work and which agents use the most; agents are told to run it before something heavy, to tell
the person when another agent's work leaves no room, and to stop what a finished build left running.
Gradle's and Kotlin's daemons exit after 5 idle minutes anyway (`GRADLE_OPTS` in each agent's environment).
Expo's default Android debug build fits an 8 GB computer this way, using nearly all the agents' memory.

**Containers (`--system`).** Agents can run `docker`, `docker compose` and `podman` on a computer where each is its
own user once Podman is there: `apt install --no-install-recommends podman crun uidmap passt catatonit netavark
aardvark-dns docker-compose`, and `podman-docker` for the `docker` command on a computer without Docker (where Docker
is, its `docker` talks to the agent's Podman, never to Docker's daemon), then restart the runner
(`systemctl restart agentes-runner`). Nobody joins a `docker` group, which
would make any agent root on the computer: each agent's containers are rootless Podman under its own user, run by a
containers service of its own (`agentes-containers-<uid>.service`, a systemd user manager in the agent's slice), its
images and volumes in its home, its limits the agent's share (one container's `--memory` and `--cpus` work inside
it). One that fails at every start stops after 5 tries in a minute, and the runner's log says `containers
unavailable:` and why (`journalctl -u agentes-containers-<uid>.service` has the rest); after a fix,
`systemctl reset-failed agentes-containers-<uid>.service` lets the agent's next request start it again. Each agent
gets the 65536 subordinate ids from `uid << 16` in `/etc/subuid` and `/etc/subgid`, the runner
replacing the range useradd gave it, and none if another range is in the way (the log says which). Their traffic
leaves as the agent's own uid, but a container on the host network (`--network host`) whose user inside isn't root
leaves as one of those ids: a firewall of yours that keys on the agents' uid range should treat every uid from 65536
up the same way. Containers stop when the computer restarts and come back, those with `restart: always`, with the
agent's next request. Agents on Codex, Cursor, Grok or Antigravity get none: their CLI's own sandbox is what holds
them, and the containers service runs outside it. [ADR 0169](docs/adr/0169-agents-containers.md) has the rest.

**The shared folder.** Every computer has one folder all of its agents read and write, so what one of
them downloads, clones or installs, the others use instead of fetching it again. With `--system` it is
`/srv/agentes/shared`, owned by root and the group `agentes-shared`, which the runner makes and adds
every agent's user to; each agent also finds it at `~/shared`, in its desktop's file manager, and its
`bin/` folder at the end of its `PATH`, so a command-line tool one agent installs there (without root)
works for all of them. A tool there runs as whichever agent calls it, with that agent's files, so only
agents you trust with each other's work should share a computer; the runner itself never starts Claude
Code or Codex from there. Install the `acl` package (`apt install acl`): with it, what an agent makes there
stays writable by the others whatever its umask; without it, it stays readable only, until the agent runs
`chmod g+w`. The runner never changes anything inside the folder. On this server's own computer each
organization gets a folder and a group of its own (`/srv/agentes/shared-<id>`), so nothing crosses between
organizations. Without `--system` it is `shared` in the runner's workspace. Agents are told to look there
before downloading anything big, to keep credentials, `.env` files and sign-in folders out of it, and to
check the free space first. **Settings › Devices** shows its path, its size (measured hourly) and the
free space on the disk, and the workspace's admins get a notification when that disk passes 85%.

Mac and Windows computers get no agents' desktops: the agent's browser runs headless, and its card
shows it live. A Mac connected with the command above opens terminals
(`talos-runner tools enable terminal`); the desktop app doesn't have them yet.

Use HTTPS with a certificate from a public authority (Tailscale and the Caddy profile get one). Over
plain http the computer's token travels unencrypted, and the runner's background service doesn't
load extra CA certificates.

**Agents using apps on their desktops (Linux).** Besides being watched and controlled, an agent's
desktop is one it can use itself: open an app, click, type and read the screen, for apps with no API or
web version (web pages stay in its browser). It reads the screen through the desktop's accessibility
tree, so most elements have a name and a number, and finds the rest on a screenshot. Driving a desktop
runs anything as the agent, so it needs:

- each agent working as its own user on that computer (the installer's `--system` option, as root),
  never a desktop shared with the runner's user or with another agent;
- these packages (Debian and Ubuntu names), besides the desktops':

  ```sh
  sudo apt install --no-install-recommends python3 python3-gi python3-xlib xdotool scrot at-spi2-core
  ```

- the desktop and commands turned on at that computer (`talos-runner tools enable desktop`, then
  `talos-runner tools enable commands`);
- the agent's **Use its desktop** and **Run code** permissions, and the organization's code environment on.

The agents' desktops start with `ACCESSIBILITY_ENABLED=1` and `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`, so
GTK, Chromium and Electron apps show their buttons and fields; Qt apps, games and canvases are found on
the screenshot only. The computer's page in the app (**Apps on the agents' desktops**) says whether
agents can use their desktops there and, if not, what is missing and the command to run;
`talos-runner desktop-check --agent <handle>` (with the runner stopped) times a look, an action, a
screenshot and a close-up on that agent's desktop.

With Jev (**Settings → AI and usage**, or `TYPESAFE_API_KEY`), agents name targets in words, small ones
are looked at again up close on the screenshot, and checks can look at the screen's image. Without it
they act by the numbers on the screen and exact names, checks use the organization's small model on the
screen's text when it has an API key, and nothing is found on images. Each step an agent takes shows on
its message, and every app or file it opens is in the organization's audit log. Programs on one desktop
aren't isolated from each other: code the agent runs there can see its screen and keys, so agents never
type passwords into desktop apps; a person signs in with take control, and the sign-in stays in the
agent's home. Mac and Windows computers have no desktop use.

**This server as the agents' computer.** The machine TALOS runs on can be a computer too, for
the organizations the installation's first account made and is an owner or an admin of. The setup
does it by default, after asking: on Linux each agent gets a user of its own with a screen (as root,
with systemd built with `BPF_FRAMEWORK`: yes by default with apt-get and 4 GB of memory or more, no by
default otherwise, saying why; where systemd lacks `BPF_FRAMEWORK`, as on Ubuntu, it offers **simple
mode** instead: every agent works as one user, `talos` (`agentes` on a server set up before the
TALOS name), made without sudo, so they see each other's
folders but not yours or the server's; its service is a user unit kept running with
`loginctl enable-linger`, with its own copy of the token in `/home/talos/host-computer-token`),
and on a Mac agents work as you, in folders of their own, with a browser, Claude Code and Codex, and
commands on unless you say no. It writes `HOST_COMPUTER_TOKEN` to `.env` and to
`host-computer-token` beside it (readable by you only), installs what runs the agents there from the
address the app is published on (`BIND_ADDRESS` and `HOST_PORT`), and waits for it to answer, up to
90 seconds. Running the setup again leaves it running while it answers and is up to date, and sets it
up again when TALOS brings a newer version. Answering no leaves `HOST_COMPUTER_TOKEN=` empty,
so the setup doesn't ask again; `--computer yes` on a later run turns it on, and `--computer no`
after a yes empties the token, removes `host-computer-token` and prints the command that removes the
service. It's skipped, saying why and what to do instead, while sign-up is open (`ALLOW_SIGNUP=true`) or a provisioner gives
every workspace its computer (`MACHINE_PROVISIONING=external`), since the server won't start with the
token then; on Linux without root or systemd; inside the image; and on a machine already connected as
a computer, whose connection stays as it is.

**What the agents need there.** On Linux the setup then checks what the agents use on that machine:
their browser (Google Chrome, or Chromium on ARM, where Google makes none), the packages for their
screens (Xtigervnc and XFCE), Claude Code and Codex. It says what's there and asks once whether to install
what's missing, yes by default (`--requirements all`, `none` or a list such as `browser,claude` answers for all; without
a terminal, yes). System mode's installer brings the browser and the screens itself, so only Claude Code
and Codex are in that question there. It installs them as root with the computers' installer
(`curl -fsSL http://127.0.0.1:3000/api/machines/install.sh | sh -s -- --requirements browser,desktop,claude,codex`,
which also works by hand): Chromium from Debian's apt, or Ubuntu's snap where apt has none; Claude Code
with Anthropic's installer, copied to `/usr/local/bin`; Codex's whole package from the latest release
of OpenAI's `codex` on GitHub, in `/usr/local/lib/codex`, linked from `/usr/local/bin`. Running the
setup again installs nothing that's there; Claude Code and Codex update themselves where they can, or
with that command. A Codex an earlier setup installed as its lone binary can't run code mode (its
agents fail on a missing `codex-code-mode-host`): `--requirements codex` installs it again, whole.

By hand on Linux (a server set up before, say): set a token in `.env` and give the same one to the
agents' computer, as root, in the folder with `.env` (3000 is the app's port, `HOST_PORT` if you
changed it):

```sh
(umask 077 && openssl rand -base64 48 | tr -d '\n' > /root/host-computer-token)
echo "HOST_COMPUTER_TOKEN=$(cat /root/host-computer-token)" >> .env
docker compose up -d
curl -fsSL http://127.0.0.1:3000/api/machines/install.sh | sh -s -- --system --desktop \
  --server http://127.0.0.1:3000 --host-token-file /root/host-computer-token
```

Within a minute it shows as "This server's computer" in each of those organizations, and agents
without a computer start using it; admins stop it per organization there. `HOST_COMPUTER_TOKEN` can't
be set with `ALLOW_SIGNUP=true`, and a new token retires the old one's connections when the server
restarts. Its agents reach the app at the address the runner connects to and the ports Docker publishes
on public addresses (Caddy's 80 and 443), never the containers' internal network; a service you run
natively on this machine for them takes `sudo talos-runner services allow tcp/<port>` (`tcp/443` for
TALOS behind a `tailscale serve`, an nginx or a Caddy outside Docker). The Kotlin compile daemon
doesn't run there: the computer keeps the default uid range, and Kotlin compiles inside Gradle.

The agent browser opens an offline new tab in its responsible person's language, with no outside request.
A computer on your server never measures or reports its public address: only a workspace's managed computer
(`MACHINE_PROVISIONING=external`) does. The system runner's network options for integrators are in
[ADR 0030](docs/adr/0030-runner-isolation.md#addendum-browser-start-page-and-network-options).

</details>

<details>
<summary><b>AI: plans and keys</b></summary>

**API keys.** Each organization adds its own provider keys in **Settings → AI and usage**. They are
stored encrypted with a key derived from `TALOS_SECRET`, never sent back to a browser, and every
model call goes through the server, which records its usage and cost per agent.

**Jev (optional).** Jev is a fast model by TypeSafe that TALOS asks small questions: who should
answer a message nobody @mentioned, how a new memory relates to the old ones, where a button is on an
agent's screen. With it, unmentioned messages are routed even when agents think only with plans,
memory spots repeats said in other words, and agents find buttons from a description and on
screenshots. The person who set up the server adds the key in **Settings → AI and usage** (the setup
asks once), or puts it in `.env` as `TYPESAFE_API_KEY`, which wins. It is stored encrypted like
provider keys and never sent back to a browser. TypeSafe bills your account: US$ 0.042 per million
tokens read, about US$ 0.0001 per routed message. An OpenRouter key (`sk-or-…`) works too: the same
Jev, called and billed through OpenRouter at the same price, and the open workspace's OpenRouter key
can turn it on with one press. Without it, a workspace with Doug Wallet credits gets Jev from the wallet (Doug Wallet,
above); else see https://talos.app/docs/jev#without.

**Jev's courtesy week.** With no Jev key yet, the owner can press **Use 7 days free** on Jev's card:
the browser goes to talos.app, where they sign in with a TALOS account (its email confirmed) and
consent, and the server then calls Jev through TALOS's relay, on TALOS's key, for 7 days counted
from that moment. Once per TALOS account and email address, never again after it ends. A line on
top of the app reminds the owner every day to connect their own key, and on day 8 Jev turns off here
until they do, except for a workspace whose Doug Wallet pays it (routing goes on with the next step: a small model, a
plan, the rules). A key of your
own always wins over the week. **Privacy:** during the week, what Jev reads (see the table of what
leaves the server) passes through talos.app to TypeSafe, and talos.app keeps only a count of
calls. `JEV_RELAY_URL=off` hides the offer (docs/adr/doug-0105-jev-courtesy-relay.md).

**Plans.** An agent can think with a Claude or ChatGPT subscription instead of a key, on a connected
computer: Claude Code or Codex signs in there with the provider's own flow. Each account is a folder
on that computer, `<runner home>/accounts/<kind>/<id>` (`~/.agentes-runner/accounts/…` for a runner
installed with the command), and its sign-in never leaves it. The server keeps only the account's
name, email, plan, status and usage (how much of each limit is used, and when it resets, as the CLI
there says it). The code pasted when signing in from a browser is encrypted there to a
key made on the computer and relayed without being stored, so the server can't read it. A personal
plan is meant for its owner: answering other people with it may go against the provider's terms.
With no Jev and no API key that has a small model, a plan also picks who answers its owner's own
messages that mention nobody: Claude Code or Codex reads the message and the few before it on that
computer, with every tool off, in a few seconds, and only while nothing else runs on that sign-in. It
never picks for other people's messages, a sign-in made with an API key never picks, and a Windows
computer doesn't pick yet.

**Coding plans.** A GLM Coding Plan, Kimi Code, MiniMax or OpenCode Go key thinks through Claude Code
on that computer, in its own account folder: the key is encrypted in the browser to the computer and
kept only in the folder (`provider.json`, mode 600); the server keeps its last 4 characters. Where a
turn's requests go comes from the runner's own list of plans, not from anything a project can set.
Each person adds them in **Settings → AI and usage**.

**One sign-in for all of your agents.** An account signed in once on a computer thinks for every agent
you give it there, with no other sign-in (**Use for…** in **Settings → AI and usage**, or the account
in an agent's **Who thinks**). With every agent running as the runner's own user, that is any account.
With `install.sh --system`, a Claude sign-in made for all agents is `claude setup-token`'s token,
kept in the account's folder (`token.json`, mode 600), which only root opens, and a coding plan's key
stays in `provider.json` there the same way. Each turn's Claude Code runs in a folder of that agent's
own and reads the token on a file descriptor as it starts, never from its environment, so the
commands it runs don't get it; a key goes in its environment. When the agent moves to another account
or brain, or the account is disconnected, the processes that had it close. A ChatGPT sign-in made for
all agents is Codex's own `auth.json` there, and a Gemini one the Antigravity CLI's own sign-in file:
each turn gets a copy in the agent's own folder (Gemini's goes when that agent's turns on it end, or,
if its worker was killed mid-turn, when its next worker starts). Disconnecting a Claude account
deletes its token from the computer: to end it on Claude too, revoke it in Claude's settings.

**Who can reach an account.** With every agent running as the runner's own user (the default
install), any agent on that computer could reach every account folder there; the runner keeps them
out of what agents read, but the OS doesn't. With `install.sh --system` each agent is its own user:
a sign-in made for all agents stays root's, and its token or key reaches only the turns of the agents
that think with it; any other account folder belongs to the user of the agent that thinks with it,
only while it does. Taking control of an agent's desktop or opening its terminal is a shell as that
user: in the default install only the person who paired the computer can, and with `--system` admins
and the agent's owner can, but only its owner while the agent thinks with their plan.

**Backups.** Leave `<runner home>/accounts`, and the CLIs' own `~/.claude` and `~/.codex`, out of the
computer's backups: they hold sign-ins. The server's database never has them.

</details>

<details>
<summary><b>Upgrades</b></summary>

The compose file's `updater` service does this on its own: a few minutes after a new image is
published it downloads the compose file again, migrates, lets agents stop at their next step, swaps the
app and goes back to the version before if the new one isn't healthy
([doug-0077](docs/adr/doug-0077-self-host-updates.md)). `docker compose logs updater` shows what it did;
`AUTO_UPDATE=off` in `.env` turns it off, `AUTO_UPDATE_EVERY` sets how many minutes between looks (5),
and a version tag or digest in `TALOS_IMAGE` holds that version. It works wherever Docker runs
TALOS: Linux, a Mac (Docker Desktop, OrbStack, Colima) and Windows (Docker Desktop, from WSL 2 or
PowerShell). A server installed before the updater existed gets it with one upgrade by hand, below.
The server the desktop app runs on a Mac or a PC updates with the app, at night.

By hand: download the compose file again with each release, since a release can change it, then pull and
restart. Take it from the release's tag (here `v1.2.3`, the newest on the
[releases page](https://github.com/TALOSAPP/talos/releases)), so it matches the image:

```sh
curl -fsSLO https://raw.githubusercontent.com/TALOSAPP/talos/v1.2.3/docker-compose.yml
docker compose pull
docker compose up -d
```

`https://talos.app/install/docker-compose.yml`, the one the setup downloads, is the file of the
build TALOS runs, which follows `main` and can be ahead of the latest release.

Keep your settings in `.env` and never edit `docker-compose.yml`, so replacing it loses nothing.
Anything a variable can't set goes in a `docker-compose.override.yml` beside it, which Compose merges
on its own.

Migrations run when the new version starts, so that is the whole upgrade for a small instance. The
compose file runs `ghcr.io/personed/talos:edge`, built from every green `main`, for amd64 and arm64;
`:1.2.3` and `:1.2` tags exist alongside it, and `:edge` is built from every push to `main` that
passes CI. To hold a version, set `TALOS_IMAGE` in `.env` to a version tag or a digest
(`ghcr.io/personed/talos@sha256:…`), and keep that version's compose file. To get new versions again,
remove the `TALOS_IMAGE` line and run `docker compose pull && docker compose up -d` (the app's notice of a
newer server gives that command). This prints the digest you have:

```sh
docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/personed/talos:edge
```

For a big jump, migrate first from a throwaway container. If a migration fails, the running version
keeps serving instead of a new one that won't start:

```sh
docker compose pull
docker compose run --rm talos migrate
docker compose up -d
```

A migration that builds an index on a big table does it without stopping writes. It can take minutes
with nothing in the log after `applying database migrations`, and it waits for a dump or another long
transaction to end; cut short, it runs whole again at the next start. If `migrate` stands still and
the app is down, the app restarted while it ran: on 0.1.1 or older, a starting app waits for the
migration in a way the migration waits for too, so neither ends. Stop `migrate` with Ctrl-C and run
`docker compose up -d`: the new version finishes the migration as it starts.

Migrations only go forward, and a version refuses to start on a database that a newer one migrated.
Take a dump before a big jump (Backups below): rolling back is the previous pin plus that dump.

</details>

<details>
<summary><b>Rebooting the server</b></summary>

A reboot stops every container at once. Stop the app first: runs get up to 20 s to finish, and
the rest are saved and go on when it starts again.

```sh
docker compose stop talos
sudo reboot
```

A container stopped by hand stays stopped after the reboot. Start it again in the install directory:

```sh
docker compose up -d
```

An uptime check from outside the server on `https://<your address>/api/health` is worth having: it
answers 200 only while the app and its database are up, so it tells you when the server doesn't come
back. On Tailscale, run it from another device in your tailnet.

</details>

<details>
<summary><b>More at once: worker processes</b></summary>

This SQLite architecture is intentionally one process. The app runs its jobs (agents' runs,
routines, messages' routing, notifications and emails) in-process: 48 at once to start with, 12 of
them kept for quick jobs. Workspaces take turns, so one workspace's burst of routines makes only
that workspace wait.

Do not add external worker daemons or scale this service horizontally: the embedded database is
meant to be opened by the app process, and the low-memory deployment target depends on that single
serialized writer. If jobs keep waiting, reduce optional services or move the installation to a
larger machine.

</details>

<details>
<summary><b>From source</b></summary>

To run your own changes, or before anything is published to GHCR, build the image and the
setup from a checkout. You need Git, Docker and [Bun](https://bun.sh) (`packageManager` in
package.json names the version):

```sh
git clone https://github.com/TALOSAPP/talos.git
cd talos
bun install
bun run --filter '@talos/setup' build
docker build -t ghcr.io/talosapp/talos:latest .
mkdir -p ~/talos && cp docker-compose.yml ~/talos/
AGENTES_INSTALL_SETUP=$PWD/packages/setup/dist/index.js sh install.sh --dir ~/talos
```

An image built from a checkout carries the Doug team only when the bundle prepared for the public image
(its texts, which are not in the repository) is at `.doug-texts/texts.json` before the build (git
ignores the folder). Without it, or with a file that is broken, incomplete or not prepared, the build
goes on without the team and says why.

The image gets the tag the compose file runs, so Compose finds it on this machine and pulls nothing
for it. The compose file copied from the checkout matches the image you built; the setup keeps a
compose file it finds and downloads one only when the folder has none. `AGENTES_INSTALL_SETUP` makes
install.sh run your build of the setup with its pinned Bun instead of the published package. When
Docker needs root on Linux, run that line as `sudo env AGENTES_INSTALL_SETUP=… sh install.sh …`:
sudo drops the variable otherwise.
To upgrade, `git pull`, build the image again, copy `docker-compose.yml` again, then
`docker compose up -d` in `~/talos`. Skip `docker compose pull` with a local image: it replaces it
with the registry's (or fails while nothing is published). The build installs every workspace's dependencies and builds the web app,
so it needs more memory than running the image. The image keeps the checkout's file permissions and
runs as an unprivileged user, so on a host whose umask is stricter than 022, clone and pull under
`umask 022` (for example `(umask 022 && git pull)`).

</details>

<details>
<summary><b>Backups and restore</b></summary>

An instance is two things: the unified `/app/data` volume and `TALOS_SECRET`. The volume holds
`talos.db` (the embedded SQLite database), uploaded files under `files/`, and messaging state.
Keep the secret apart from the data copy: a database restored without it has every stored key
(model providers, connectors, mailboxes, databases) unreadable, and anyone who holds both can read
those keys.

**By hand, consistent and simple.** Stop the app, archive the whole volume, then start it again:

```sh
docker compose stop talos
(
  umask 077
  docker compose run --rm --no-deps -T --entrypoint tar talos czf - -C /app/data . > talos-data-$(date +%F).tar.gz
)
docker compose start talos
```

The `umask` makes the archive readable by you alone: it holds every message and file. Copy it off
the server. Because the app is stopped, SQLite's main database and WAL files are copied in a
consistent state.

**Restore** into an empty or replaceable installation, with the app stopped:

```sh
docker compose stop talos
docker compose run --rm --no-deps -T --entrypoint tar talos xzf - -C /app/data < talos-data-2026-10-20.tar.gz
docker compose start talos
```

On a new server, copy the old `.env` beside the compose file first so `TALOS_SECRET` is the same,
then restore the archive and run `docker compose up -d`. Restore into the version that took the
backup or a newer one; migrations run when the app starts.

On Tailscale, the new server needs a key of its own: its login stays in the old server's
`tailscale-state` volume. On https://console.tailscale.com/admin/machines, remove the old server so
the new one gets the same name, then run the setup in the restored directory.

</details>

<details>
<summary><b>Troubleshooting</b></summary>

**"Invalid origin" when signing in, or `bad_origin` ("Cross-origin request refused") when saving.**
`PUBLIC_URL` differs from the address in the browser: scheme, host and port must all match. Fix it in
`.env` and run `docker compose up -d`. In production the log warns at every start while `PUBLIC_URL`
is still `http://localhost:3000`. On Tailscale, open the `ts.net` address the setup printed, not the
server's short name or its `100.x` address.

**The address doesn't open on a device in the tailnet.** Tailscale must be connected on that device,
signed in to the same tailnet. On the server, `docker compose ps` shows `tailscale` as `healthy`, and
`docker compose exec -T tailscale tailscale serve status` lists the address. If your tailnet policy
file limits who reaches what, let that person reach the server on port 443. The setup's checks and
their fixes are in For AI agents, above.

**Messages don't appear live, and the browser's WebSocket closes with code 1006.** A proxy in front
doesn't pass the upgrade. It needs the `Upgrade` and `Connection` headers for `/api/ws` (and
`/api/machines/connect` for computers; `/api/desktop`, `/api/terminal` and `/api/machines/stream`
for the agents' desktops and terminals), HTTP/1.1 to the app, and a read timeout of at least 60 s
(see the nginx section). A 403 "Cross-origin WebSocket refused" is the `PUBLIC_URL` mismatch above.

**An agent's desktop or terminal "isn't available on this computer".** Run `talos-runner status` on
that computer: its `Desktops` and `Terminal` lines say what is missing (the runner on Bun 1.3.5 or
newer, the packages, or the switch), as in Agent computers above.

**The setup says the agents' computer's box stayed off, or the runner's log says `box: not used`.** The reason and the
command are on that line. On the server's own computer, `sudo -iu talos /home/talos/.talos-runner/bin/talos-runner
box status` runs the check again. "AppArmor" (Ubuntu 23.10 or newer; the log of a runner from before 2026-12-05 says
`Couldn't configure user mappings`): `curl -fsSL http://127.0.0.1:3000/api/machines/install.sh | sudo sh -s --
--requirements box && sudo systemctl --user -M talos@ restart talos-runner`, or run the setup again. TALOS and the
agents work without the box; their coding CLIs keep their own sandboxes.

**An agent says "Google Chrome isn't installed on this computer".** Install Google Chrome there
(google.com/chrome), or Chromium on Linux on ARM (as the message says); on a computer installed with
`--system`, run that same install command again.
The next request works, no restart needed. "Google Chrome didn't start" names the system libraries it
lacks when that is why, and the runner's log keeps what Chrome printed. Each of these is also sent to
your error reports when `SENTRY_DSN` is set.

**`refusing to migrate: the database's migrations don't match this build`, then the app exits.** The
`reason` in that log line says which case. "It was migrated by a newer version": the image is older
than the database, after a rollback; run that version or a newer one, or restore the dump taken
before the upgrade. "Migration … was changed after it was applied": the image was built from edited
migrations, and committed migrations never change.

**`Invalid configuration`, then restarts.** A required value is missing or malformed in `.env`; the
log lists each one.

**Emails don't arrive.** At every start the log line `transactional email` names the sender in use.
`log` means none is configured, and each email is only written to the log. With `smtp` or
`millionsend`, check that the domain of `EMAIL_FROM` is verified with your provider.

**"This address points to an internal network".** Connectors, databases, mailboxes and an
organization's own bucket must be reachable at public addresses: private, loopback and link-local
addresses are refused, so nobody can turn the server against its own network. Reach internal services
through a connected computer instead.

</details>
