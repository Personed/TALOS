import { createAnthropicProvider } from "./anthropic";
import { PROVIDERS, type ProviderInfo } from "./catalog";
import { createCommandCodeProvider } from "./commandcode";
import { createCustomProvider } from "./custom";
import { createGeminiProvider } from "./gemini";
import { createNvidiaProvider } from "./nvidia";
import { createOpenAIProvider } from "./openai";
import { createOpenDesignProvider } from "./opendesign";
import { createOpenRouterProvider } from "./openrouter";
import type { ModelProvider } from "./types";

export * from "./anthropic";
export * from "./catalog";
export * from "./commandcode";
export * from "./context-limits";
export * from "./custom";
export * from "./embeddings";
export * from "./gemini";
export * from "./key-check";
export * from "./nvidia";
export * from "./openai";
export * from "./opendesign";
export * from "./openrouter";
export * from "./types";

/**
 * One adapter per entry of `PROVIDERS`, by the protocol it speaks: the server's defaults (modules may replace any).
 * `endpointFetch`: how calls reach workspaces' own endpoints (the server's guarded fetch on agentes.chat Cloud);
 * `version`: this server's, in the User-Agent an endpoint that asks for one gets.
 */
export function createModelProviders(
  options: { endpointFetch?: typeof fetch; version?: string } = {},
): Record<string, ModelProvider> {
  return Object.fromEntries(
    (Object.entries(PROVIDERS) as [string, ProviderInfo][]).map(([id, p]) => [
      id,
      p.protocol === "chat"
        ? id === "nvidia"
          ? createNvidiaProvider()
          : createOpenRouterProvider({ compatible: { id, baseURL: p.baseURL ?? "" } })
        : p.protocol === "custom"
          ? createCustomProvider({ fetch: options.endpointFetch, version: options.version })
          : p.protocol === "openai"
            ? createOpenAIProvider()
            : p.protocol === "gemini"
              ? createGeminiProvider()
              : p.protocol === "openrouter"
                ? createOpenRouterProvider()
                : p.protocol === "commandcode"
                  ? createCommandCodeProvider()
                  : p.protocol === "opendesign"
                    ? createOpenDesignProvider()
                    : createAnthropicProvider({ id, baseURL: p.baseURL, compat: p.compat }),
    ]),
  );
}
export * from "./bytes";
