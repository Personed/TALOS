# doug-0141: WhatsApp agent suggest mode and inline reply suggestions

Status: accepted (2026-12-06). This instance's own; extends doug-0001, doug-0002, doug-0004 and doug-0034.

## Context

Teams connecting a number via a third-party WhatsApp gateway (Evolution Go / Baileys) risk automated-behavior bans if
the agent marks messages read, sends typing indicators, or replies automatically with timing and volume signals.
Operators who actively watch their WhatsApp inbox still want the agent's full business knowledge (instructions, skills,
memory, client portal context, media/audio understanding) drafting the right answer for them inside the conversation,
while a person decides when and how to send it.

## Decision

1. **Per-number agent mode (`auto` | `suggest`).** `whatsapp_accounts.agent_mode` (`text NOT NULL DEFAULT 'auto'`, added
   to `EXTRA_COLUMNS` in `packages/db/src/client.ts`) configures whether an enabled agent replies on its own (`auto`) or
   only prepares reply suggestions (`suggest`).
2. **Zero automated gateway side effects in `suggest` mode.** When `agentMode === "suggest"` (for outside contacts; team
   members on `teamDoug` still use their direct relay), `answerWhatsAppChat` runs the full agent prompt (knowledge,
   skills, memory, media/audio understanding) and persists the output into `whatsapp_chats.suggestion` (`jsonb`,
   `WhatsAppChatSuggestion`), returning outcome `"suggested"`. It never calls `markRead`, `setTyping`, `sendText`,
   `sendFile`, `sendVoiceNote`, `sleep`, or GIF lookup, and does not enforce the `sentSince` auto-send daily cap.
3. **Human replies do not pause suggestions.** Because a person sends every reply in `suggest` mode, `whatsappAgentState`
   ignores `personAt + agentQuietMinutes` cooldowns when `agentMode === "suggest"`, while still honoring per-chat
   `agentOff`, `needsPerson`, and `pausedUntil`. Whenever a person sends a message in the app, replies from the phone
   (`fromMe`), or gets an explicit `"wait"` from the model, any stale `suggestion` is cleared.
4. **Inline suggestion card & atomic human send.** Each conversation renders the pending `suggestion` inline above the
   composer (`SuggestionCard.tsx` on web, compact card in `WhatsAppConversationScreen.tsx` on mobile) with 1-click
   **Send**, **Edit** (moves into the composer and dismisses), **AI voice** (when voice notes are enabled and
   `suggestion.voice` is set), **Regenerate**, and **Dismiss**.
   - `POST /organizations/{orgId}/whatsapp/accounts/{accountId}/chats/{chatId}/suggestion/send` (`sendWhatsAppSuggestion`)
     atomically claims `whatsapp_chats.suggestion` via `UPDATE ... WHERE suggestion->>'id' = ... RETURNING` (`409`
     `whatsapp.suggestion_stale` if already sent or replaced), sends sequentially through WhatsApp attributed to the
     logged-in user (`sentByUserId`, never `sentByAgentId`), and restores the suggestion if sending fails before any
     message leaves.
   - `DELETE .../suggestion` (`dismissWhatsAppSuggestion`) clears the suggestion without touching the gateway.
   - A `"suggestions"` conversation filter and per-number `suggestionsCount` highlight chats with pending drafts.
5. **Non-sensitive `whatsapp_suggest` workspace tool & enriched manual copilot.** `createWhatsAppToolSource` exposes
   `whatsapp_suggest` (classified as internal area `"whatsapp"` in `run-policy.ts`) in both interactive runs and
   background routines so workspace agents and scheduled routines can leave suggestions for a person to send without
   needing an outbound approval gate. Manual `POST .../suggest` (`suggestWhatsAppReply`) loads full agent knowledge,
   audio transcriptions, and file descriptions (`hearWhatsAppAudio`/`seeWhatsAppFiles`), and supports `save: true` to
   persist a `suggestion` card.

## Consequences

- Numbers in `suggest` mode perform zero unprompted WhatsApp actions: read receipts, typing indicators, and message
  delivery happen strictly when the operator opens the chat or clicks Send.
- Existing numbers default to `agent_mode = 'auto'` via `EXTRA_COLUMNS`, preserving backwards compatibility.
- Workspace routines can proactively triage WhatsApp conversations and prepare reviewable reply drafts using
  `whatsapp_suggest`.

## Addendum 2026-12-25 — text delivery without acknowledgement

A timeout, a server error or a missing WhatsApp message id can follow acceptance. Keep such a text as
`uncertain` and ask the operator to check WhatsApp. Only a definite refusal or a part never attempted
can be offered for retry. In a sequence the confirmed prefix stays sent and the unconfirmed part is
kept separate from the untouched tail. A reviewed draft can be restored only on a definite refusal
and still requires the same source, account and human confirmation.

A retry claims the existing row before contacting the gateway. A worker restart or concurrent request
cannot make a possibly accepted text eligible again. Matching by body or timestamp could suppress
intentional repetitions, so only provider ids identify a confirmed message. If the client loses the
HTTP response, it refreshes the conversation and shows a local warning without offering another POST.
