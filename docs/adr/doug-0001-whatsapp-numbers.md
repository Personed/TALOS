# Doug 0001. WhatsApp numbers in the app, through a gateway on the same machine

- Status: Accepted (server side built; not yet tried against a real Evolution Go or a real number)
- Date: 2026-11-13
- Extends: ADR 0002 (external services are optional adapters), ADR 0005 (PostgreSQL is the only required dependency), ADR 0007 (credentials)
- Scope: this instance's own (Doug), numbered apart from the project's ADRs so theirs keep their numbers

## Context

The team works on three or four WhatsApp numbers and wants them inside the workspace: one place to pick a number, see its conversations, send and receive, on the web, the Mac app and the phone. Some numbers stay people-only; for others an agent may be put in charge, and taken off again, by a person.

WhatsApp offers no API for an ordinary number. The options are the Business Platform (a different kind of number, templates, per-conversation prices) or a client that speaks WhatsApp Web. We looked at Evolution Go (Apache-2.0), a Go server over `whatsmeow`: a REST API per number ("instance"), a QR code to pair, events by webhook. Its own admin page manages instances of one server and has no conversation view. It stores no conversations: its message table holds an id, a time and a status.

## Decision

### A gateway behind an adapter, a separate service

- Evolution Go runs as its own container (the compose file's `whatsapp` profile), reached over the network. Nothing of it is in the server process, so its license and ours don't mix (ADR 0002).
- `WhatsAppGateway` (`packages/adapters/src/whatsapp.ts`) is the contract: create an instance, connect, status, log out, delete, send a text, mark read. `createWhatsmeowGateway` is the only implementation; another gateway replaces it without touching the engine.
- On with `WHATSAPP_GATEWAY_URL` and `WHATSAPP_GATEWAY_KEY`. Without them nothing in the app says WhatsApp.
- No port is published: only the app reaches the gateway. Its admin key and each number's token never leave the server; browsers and the phone app talk only to the app.

### Conversations live in our database

- The gateway keeps sessions. Every message, both ways, is written here from the events it posts: `whatsapp_accounts`, `whatsapp_chats`, `whatsapp_messages`, all with `org_id`.
- Addendum 2026-11-14: the past is read too. When a number is linked, WhatsApp sends the phone's conversations in pieces (the gateway asks for the full sync) and each piece is stored as it arrives (`storeWhatsAppHistory`): as read, without moving a conversation above newer ones and without waking the number's agent. How far back it goes is WhatsApp's decision, not ours. Older messages of one conversation are asked of the phone 50 at a time (`requestWhatsAppHistory`), as WhatsApp's own apps do, and arrive only while the phone is on. A number linked before this reads its past the next time it is linked. A piece can be tens of megabytes, so the events' address takes up to 64 MB, only after the gateway's bearer key is accepted.
- An event told twice is one message (`account_id`, WhatsApp's id). A message older than the one a chat shows doesn't move the list.
- Files: the event's inline copy is dropped (`WEBHOOK_FILES=false`, and the parser removes it anyway). A file's message is kept as WhatsApp carries it, which is what the gateway needs to fetch the file later. Fetching and storing files is the next step, not built here.

### The events' address

Evolution Go signed nothing, and the native whatsmeow gateway signs nothing either. With Evolution Go each number's events went to `/api/webhooks/whatsapp/{secret}`. The native gateway uses the fixed `/api/webhooks/whatsapp`: a credential derived from the shared admin key is the bearer credential, and the `instanceToken` already inside the event envelope is compared with the number's sealed token before the event is applied. No per-number secret is put in a request path. With the compose file the address is `http://agentes:3000`, so events never leave the machine.

### Who may do what

- Connect, rename, remove a number, choose its people and its agent: `manage_connectors`.
- Read and answer a number's conversations: only the people on its list. Whoever connects it starts on the list. An administrator who isn't listed sees that the number exists, never its conversations.
- A per-number list, not a role key: the numbers are few and each has its own people, and a new role key would add a line to every language and every roles screen for one instance's feature.
- Changes go to the number's people alone, as the user event `whatsapp.changed` (ids only); each app reads again what its person may see.

### Behaving like WhatsApp's own apps

A number is banned for what it does, mostly for writing first to many strangers. The server keeps every number inside what a person on WhatsApp Web does:

- While a person writes in a conversation, the other side sees "typing…" (`…/typing`, told every few seconds, ended when they stop), and opening a conversation is what marks it read.
- A number starts at most 20 conversations a day with phone numbers it never talked to (`whatsapp.new_chats_limit`). Conversations it already has are never limited by this.
- A person sends at most 30 messages a minute.
- Nothing hides what the number is: no proxy, no changed fingerprint. These rules lower the risk and don't remove it.

### Agents

Each number has `agent_id`: the agent in charge, or null for people only, and `instructions`: how that agent carries itself on this number (Markdown, up to 20,000 characters, typed or read from a .md file), on top of the agent's own instructions. The same agent can then speak one way in the workspace and another on each number. Only who may change the number reads them. This decision stores and validates it; an agent answering through it (tools under the Tool Gateway, approvals, outside text wrapped as untrusted) is a later decision with its own ADR.

### Tables outside the numbered migrations

The three tables are made at boot by the list of this instance's own statements (`EXTRA_COLUMNS` in `packages/db/src/client.ts`), all `IF NOT EXISTS`, so the project's migrations keep their numbers when its `main` is merged.

## Consequences

- **A number can be banned.** This is not an API WhatsApp offers. Ordinary human use rarely is; an agent answering fast and in volume raises the risk. The setting's description says so.
- **We depend on a fork.** The gateway follows WhatsApp's protocol changes at its maintainers' pace. The adapter is the exit.
- **No image to pull.** The fork publishes none: the image is built from its source on the server. (Changed by the addendum of 2026-12-07: TALOS publishes one.)
- **Opening a conversation sends read receipts**, as opening it on the phone does.
- **Not kept yet:** reactions, edits and deletions, files' contents, status updates, channels.
- **Tests** use a fake gateway and recorded event shapes (no network), following ADR 0003. The shapes were read from Evolution Go's source at `a226eac`, not captured from a running server: the first real connection is the test of them.

## As built

- Adapter: `packages/adapters/src/whatsapp.ts` (`createWhatsmeowGateway`, `parseWhatsmeowEvent`, `createFakeWhatsAppGateway`).
- Engine: `packages/engine/src/whatsapp/accounts.ts` (numbers, their people, the sealed token), `inbound.ts` (events into conversations), `conversations.ts` (lists, sending, reading).
- Routes: `apps/server/src/routes/app/whatsapp.ts` (`/api/app/organizations/{orgId}/whatsapp…`), the receiver in `routes/webhooks.ts`.
- Schema: `packages/db/src/schema/whatsapp.ts`; statements in `packages/db/src/client.ts`.
- Compose: services `whatsapp-db` (makes the gateway's two databases on the same Postgres) and `whatsapp`.
- Addendum 2026-11-14: files go out too. A file sent from the app goes to the gateway as a form (`/send/media`) as a picture (JPEG, PNG, WebP), a video (MP4), a voice message (any recording, which the gateway converts to WhatsApp's own format) or a document (anything else), up to 32 MB. What the gateway sent is kept with the message, so a sent file opens here like a received one. The conversation writes with the kit's own composer: attach, drop, paste, emoji and the microphone.
- Addendum 2026-11-16: the approval portal's notices. The portal (another server) tells a person on WhatsApp that something changed there ("a new version of post X", "post approved"); the bridge it used for that is gone, and it has no WhatsApp of its own. It now asks this server: `POST /api/webhooks/approval-portal/whatsapp`, `Authorization: Bearer <PORTAL_WHATSAPP_TOKEN>` (compared in constant time), body `{ "to": "<digits, E.164 without the plus>", "text": "<up to 2000 characters>", "key": "<optional idempotency key, up to 200>" }`, answer `{ "ok": true, "messageId": "<the message's id here>" }`.
  - Three settings, all optional, and the address is a 404 without any of them: the token, `PORTAL_WHATSAPP_FROM` (the digits of the connected number that sends, found in whichever workspace connected it) and `PORTAL_WHATSAPP_TO` (the only numbers a notice may go to). The list is what keeps a leaked token from writing to strangers from our number, which is what gets a number banned.
  - The text leaves the way a person's does (`deliverWhatsAppText` in `conversations.ts`, used by both) and is kept in the conversation as the number's own: no person and no agent wrote it. It wakes nothing, and it doesn't count as a person taking the conversation over, so the number's agent still answers what the other side writes back.
  - A conversation the number doesn't have yet is made, and spends the same 20 a day the app's own "new conversation" spends (`whatsapp-new:{accountId}`); past it the notice is refused, and conversations it already has are never limited.
  - The same `key` within 24 hours sends nothing again and answers the same `messageId`. The key's SHA-256 is kept on the message itself (`raw.portalKey`; a text has nothing else there), so no table was added; two calls at once with one key are held together in the process that got them. A message deleted for everyone loses its key, and with several server processes two simultaneous calls could both send: accepted for a notice.
  - Refusals: 400 a body that isn't a notice, 401 the token, 403 a number off the list, 404 off (no settings, or no gateway), 409 the sending number isn't connected (`whatsapp.portal_disconnected`; nothing is kept for later, the portal tries again), 413 a body over 16 KB, 429 one new conversation too many today (`whatsapp.new_chats_limit`), 502 the gateway refused or didn't answer (`whatsapp.unavailable`).
  - Code: `packages/engine/src/whatsapp/portal-notice.ts` (`sendPortalWhatsApp`), the route in `apps/server/src/routes/webhooks.ts` (before the generic `/webhooks/:provider/:endpointId`, which its two segments would match), tests `apps/server/test/portal-whatsapp.test.ts` with the fake gateway.
- Addendum 2026-11-14: stickers, and what the phone did elsewhere. The stickers a number sent or received are its sticker shelf (the latest 60, each once by WhatsApp's hash of the file): nothing is stored for it, each is a message that carried one. To send one the gateway must fetch the picture from an address (it takes no upload), so the server signs one for two minutes with the number's own `hook_hash` (`GET /api/webhooks/whatsapp-sticker/{messageId}`), and the gateway sends it as a still sticker. A conversation read on the phone is read here (`ReadSelf`), a message deleted for everyone keeps its row without words or file (kind `deleted`), and an edited one takes its new words.

- Addendum 2026-11-24: the Doug gives a number to an agent. Asked to "liberar o WhatsApp X para o @agente", the Doug had no tool for it and sent people to the connectors page, where WhatsApp is Composio's WhatsApp Business connector, a different thing. In this workspace "WhatsApp" means these numbers, so the Doug's prompt says so (`right-hand-prompt.ts`, "# Your cards"), and choosing a number's agent is one more `workspace_action`, `set_whatsapp_agent` (`packages/engine/src/workspace-actions.ts`): the number by its name or phone, among the numbers the person sees (all of them with `manage_connectors`, else the ones they are on, so nobody learns of a number that isn't theirs); the agent by its @handle, or `none` for people only; `answers` (default on) for `agent_on`. It calls `updateWhatsAppAccount` as the person, so it needs `manage_connectors` like the WhatsApp page; whoever lacks it gets a card for someone who may. It applies at once with Undo, which puts back the agent and its switch unless they changed since. The number's agent also reads and writes its conversations (`whatsappNumbersFor`), so this is how a number is given to an agent.
- Addendum 2026-12-02: a second carrier, and the tab beside the conversation.
  - Meta's WhatsApp Cloud API carries a number too (`whatsapp_accounts.provider` `meta`, `packages/adapters/src/whatsapp-meta.ts`), behind the same `WhatsAppGateway` and with no gateway of ours: Phone Number ID and access token, sealed like any number's token. Its events come to `/api/webhooks/whatsapp-meta/{secret}`, signed with the app secret where the number keeps one; the gateway's address refuses a Meta number, or its secret would be a way around the signature. Meta's `failed` status leaves the message `failed` with the reason told; the number's own digits are learned from its events. What the Cloud API can't do (delete for everyone, stickers by address, older history) is refused as that (`whatsapp.meta_unsupported`), and free text outside Meta's 24 hours fails there.
  - A number may answer by rule with no model (`auto-reply.ts`: keyword, out of hours, welcome), at most 30 times a day in one conversation, so two automatic answerers stop. Texts sent often are quick replies (`whatsapp_quick_replies`), read and changed by whoever is on a number or manages connectors. Pix charges are the BR Code made here; no bank is called.
  - What the team keeps about a conversation (tags, notes, checklist, dossier, a board's card) is never sent to the contact. Suggestions, dossiers and tries go through the number's own brain (`thinkOnce`), with everything from outside as data, and send nothing by themselves.
  - A text that doesn't leave may be kept as `failed` and sent again; only a text, and only a failure of the provider's, so nothing that already left is offered a second time. Every send of one conversation leaves in turn (`send-queue.ts`, in one process).
- Addendum 2026-12-07: TALOS builds and publishes the gateway's image, with a current whatsmeow.
  - What broke. The fork's copy of whatsmeow (the WhatsApp Web library under Evolution Go) dated from May 2026 and had no handler for the top-level `<status>` stanzas WhatsApp started sending for contacts' statuses. Nothing acknowledged them, so WhatsApp held back what came after: a number stayed connected and could send, yet stopped receiving or received hours late, and its connection ended with a stream error every half hour or so. Evolution API (the Baileys one) shipped the same fix as its 2.3.8; whatsmeow fixed it on 2026-07-20 (`a2381054`, acknowledge `<status>`) and 2026-11-16 (`06b1c299`, decrypt them like messages).
  - `deploy/whatsapp/Dockerfile` builds Evolution Go from the fork at the commit the adapter was written against (`a226eac`, its `/chat/history-sync` from the primary device included, which upstream's 0.7.3 lacks) with whatsmeow from its own repository at a fixed release (`WHATSMEOW_VERSION`, `f9f3b1a41006` of 2026-12-02) instead of the fork's submodule, and `whatsmeow-api.patch` for the blocklist and status-message calls that release changed, as upstream's 0.7.3 did. A newer whatsmeow is a new `WHATSMEOW_VERSION`, and the gateway's sessions survive it: its store upgrades only add columns, and an older image still reads them.
  - `deploy/publish-service-images.sh` publishes it as `ghcr.io/talosapp/whatsapp` for amd64 and arm64 beside the other services' images, and the compose file's `WHATSAPP_GATEWAY_IMAGE` defaults to it, so the updater brings it to every self-hosted server with the `whatsapp` profile. The setup replaces the hand-built `evolution-go:local` named in `.env` (`ownImageEntries`); any other image named there stays.
  - Not changed: a number WhatsApp already removed as a linked device (`LoggedOut`, "device removed") needs its QR code read again; the new image doesn't bring it back.
- Addendum 2026-12-09: WhatsApp is never used in an agent's browser.
  - What happened. An agent whose number had dropped opened WhatsApp Web in its own browser and asked a person, with `browser_ask_person`, to scan its QR code there with their phone. That would tie a person's WhatsApp to a browser nobody watches, beside the number the workspace already has on its WhatsApp page; agents other than the Doug were never told the page exists, and the browser's own guidance sends a QR code to a person's hands.
  - Wherever the server has a gateway or the workspace a number, `packages/engine/src/whatsapp/web-first.ts` refuses it every time, never as a once-only suggestion like `browserFirst`: the Tool Gateway opens no WhatsApp Web address (`isWhatsAppWeb`: `web.whatsapp.com`, `wa.me`, `api.whatsapp.com`) in the agent's browser or `web_task`, and `browser_ask_person`/`desktop_ask_person` ask nobody to sign in to WhatsApp (`asksForWhatsAppWeb`; a site's code that arrives over WhatsApp is not that) nor on a browser showing WhatsApp Web. The answer (`whatsappPageWay`, code `browser.whatsapp_page`) is the way for that run: its numbers and their state, a number down linked by its own page (`/whatsapp?account=`) where Reconectar shows the QR code, the `whatsapp_*` tools for a connected one, a number to be put on when it sees none, the page to connect the first.
  - The person's own browser through the extension (`person_browser_do`) stays theirs, and a server with no gateway and no number keeps the browser as the way.

## Addendum 2026-12-10: native gateway

This decision is superseded in implementation by ADR 9007. Evolution Go is no longer the runtime dependency or image. TALOS now carries the narrow gateway it needs in `gateway/whatsmeow`, keeping whatsmeow session state in `/app/data/whatsapp.db` and exposing instance/session routes directly. The security model in this ADR still holds: the gateway stays a separate network service, browser clients never see its keys, webhook addresses carry a per-number secret, and conversations live only in TALOS's database.

## Addendum 2026-12-24 — Connecting the first number and sending text

The web page hosts one connection dialog above both the empty state and the list of numbers.
Creating the first number keeps its QR code or Meta setup details in the same dialog.

In an existing conversation the web and mobile clients immediately show a pending copy of a text
and release the composer. Each number and chat in a workspace has an independent in-memory queue.
An attachment stays on the upload path. Starting a conversation by phone still waits for the server.

The server returns the stored message ID even when the gateway webhook arrived first. The client
uses that ID to replace a pending copy and preserve the latest receipt. Identical text can be sent
twice on purpose. A network failure leaves a local copy, while a refusal stored by the server uses
the existing retry endpoint. Retrying is a manual decision because a lost reply can follow a delivery.

Changing conversations retains the queue. Signing out or changing users discards its unsent messages
and local failures. A late response cannot repopulate the next session. Messages already handed to the
gateway may still be delivered. Nothing in this queue survives a page reload or an app restart.
