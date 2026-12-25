# 0187. NVIDIA NIM and SubQ as API-key providers, with prefixed NVIDIA model ids

- Status: Proposed
- Date: 2026-12-12
- Extends 0007, 0074, 0087 and 0186.
- Code: `packages/providers/src/catalog.ts`, `packages/providers/src/nvidia.ts`, `packages/providers/src/openrouter.ts`, `packages/providers/src/index.ts`, `packages/engine/src/router.ts` (`SMALL_MODEL_ORDER`), `packages/client/src/lib/providers.ts`, `packages/ui/src/brand/marks.ts`, `packages/i18n`

## Context

NVIDIA's hosted API catalog serves chat models at `https://integrate.api.nvidia.com/v1/chat/completions`, an OpenAI-compatible Chat Completions endpoint. Its keys are made at build.nvidia.com and start with `nvapi-`. Its model ids are the upstream makers' ids (`z-ai/glm-5.3-flash`, `moonshotai/kimi-k3.1-pro`, `nvidia/nemotron-…`), the same shape OpenRouter uses, so cataloging them unprefixed would let one provider shadow the other.

SubQ serves SubQ Savant at `https://api.subq.ai/v1`, also OpenAI-compatible. Its docs (read 2026-12-12) list Savant 1.4 as free in preview, with a 4M-token context window, function calling and structured output. Savant always reasons; its effort values are low, high and max, with high the default and no medium or off. SubQ Snap is a decision endpoint (`/systemone`), not a chat model. SubQ publishes no key prefix.

## Decision

1. **Two catalog providers, `nvidia` and `subq`,** labelled NVIDIA NIM and SubQ, both on the Chat Completions adapter in compatible mode. Keys are organization keys like any other provider's (ADR 0007) and are checked on save with the provider's catalog cheap model.
2. **NVIDIA ids are `nvidia:<upstream id>`.** `createNvidiaProvider` strips the prefix only on the wire and returns the full id, as Command Code and OpenDesign do, so OpenRouter can keep serving the same upstream ids under its own key. Five models whose NVIDIA pages document tool calling are cataloged: Nemotron 3.5 Lightning 30B (small, recommended, cheap and the routing pick), Kimi K3.1 Pro (medium), Nemotron 3 Ultra 550B (large, no structured output), GLM-5.3 Flash and MiniMax M3.1 Flash. Their context windows come from NVIDIA's pages; MiniMax uses the conservative 262K shown in its specifications where its model card also speaks of a 1M upper bound.
3. **NVIDIA's documented free endpoint is zero-priced.** Every model cataloged here is one NVIDIA's page lists with "Free Endpoint: Available", so its rows cost 0 and still count tokens. NVIDIA's partner-provider prices are not this endpoint's prices. When NVIDIA publishes or changes a price for the hosted endpoint, the rows change with it.
4. **SubQ Savant 1.4 is one catalog row, `subq-savant-1.4`:** free in preview at zero cost, 4M context, recommended, cheap and Automático's medium tier. Snap stays out because it is not a chat-completions model. The versioned id is cataloged rather than `subq-savant-latest`, so a run's model doesn't change under it.
5. **Effort is mapped only where the endpoint documents it.** SubQ's low/high/max scale receives `none|low` as low and `medium|high` as high. NVIDIA's Kimi uses the same low/high/max mapping; Nemotron Ultra takes none/medium/high; MiniMax M3.1 Flash documents low/medium/high/xhigh/max with no off, so `none` becomes low. Nemotron Lightning's reasoning budget and GLM's default are not `reasoning_effort`, so the adapter leaves their endpoint defaults instead of inventing a mapping. Compatible system messages go as plain strings because NVIDIA's catalog rejects content-part arrays on system messages of several models. `stream_options` is not sent to SubQ because its documented Chat Completions fields do not include it; when SubQ omits usage from a stream, the gateway's ordinary token estimate applies rather than risking a rejected call.
6. **Routing and pickers.** NVIDIA comes after OpenDesign and before OpenRouter in `SMALL_MODEL_ORDER`; a workspace whose default key is NVIDIA can route with Nemotron Lightning. SubQ is not a routing provider: Savant always reasons and is not a small fast router. BYOK lists, key-shape help, translations and brand marks name both providers. NVIDIA's `nvapi-` prefix is excluded from Z.ai's and MiniMax's loose key shapes so a pasted NVIDIA key is recognized as NVIDIA's.

## Consequences

- NVIDIA and SubQ keys work with agents, Automático, summaries and the judge through the same Model Gateway path as the other providers.
- NVIDIA calls don't consume budget while NVIDIA serves them on its free endpoint, though their token usage is recorded. Owners should treat the hosted catalog's quota and terms as NVIDIA's own.
- Model availability and prices can change; these are fixed catalog rows, not a live NVIDIA model-list integration.
- The picker can list the same upstream model under its maker, OpenRouter, a coding plan and NVIDIA. The prefix makes the provider that serves it explicit.
- The adapter tests use scripted transports and documentation; no live NVIDIA or SubQ key was available while this was written.

## Alternatives considered

- **Cataloging NVIDIA ids unprefixed.** Rejected: they collide with OpenRouter's upstream ids and `setListedModels` would shadow one provider with the other.
- **Reading `/v1/models` dynamically.** The endpoint omits tool/structured-output capability for most rows, so it can't safely decide which models agents can use.
- **Treating NVIDIA's free endpoint as unknown pricing.** NVIDIA itself lists these models with a free endpoint; zero is the current price, subject to the same catalog updates as every other price.
- **SubQ's latest alias.** It would change what a saved agent runs without a code change.

## Savant 1.5 access, 2026-12-25

SubQ documents [Savant 1.5](https://docs.subq.ai/using-the-api/models/) as an early access model. The versioned id `subq-savant-1.5` is an explicit choice with 4M context and the same three effort levels. Its text rates per million tokens are $0.05 for input, $0.005 for cached input and $0.25 for output. Savant 1.4 remains the existing default for key checks and Automático. Saved agents keep their choices.

The [Models API](https://docs.subq.ai/endpoints/models-api/) determines access to supported catalog entries. It supplies no pricing or capability guarantees for new ids. The server reads it with live SubQ credentials from the caller's active workspaces, and limits the organization view to that organization. Only credential ids and availability flags reach the picker. It shows a disabled row for a version missing from a successful list. Neither Snap nor a rolling alias becomes a chat choice.

Each process shares concurrent reads and caches the result for ten minutes by credential and encrypted secret version. Refreshing models bypasses that interval. Temporary failures keep the last successful list for up to one day, then fall back to the catalog. An explicit authorization error clears the availability of that key. The request follows no redirects and sends no prompts.
