import { createOpenRouterProvider } from "./openrouter";
import { type ModelProvider, type ModelResult, ProviderError } from "./types";

const PREFIX = "nvidia:";

export const nvidiaModelOf = (id: string) =>
  id.startsWith(PREFIX) && id.length > PREFIX.length ? id.slice(PREFIX.length) : null;

/**
 * NVIDIA NIM's hosted catalog, OpenAI-compatible Chat Completions at `integrate.api.nvidia.com`. Its model ids are
 * upstream ids such as `z-ai/glm-5.3-flash`, which OpenRouter also uses; TALOS prefixes them so the two providers
 * never shadow each other, and this adapter takes the prefix back off on the wire.
 */
export function createNvidiaProvider(options: { fetch?: typeof fetch; maxRetries?: number } = {}): ModelProvider {
  const chat = createOpenRouterProvider({
    compatible: { id: "nvidia", baseURL: "https://integrate.api.nvidia.com/v1" },
    fetch: options.fetch,
    maxRetries: options.maxRetries,
  });
  return {
    id: "nvidia",
    async stream(request, streamOptions): Promise<ModelResult> {
      const model = nvidiaModelOf(request.model);
      if (!model) throw new ProviderError(`${request.model} isn't one of NVIDIA NIM's models`, false);
      const { costNanoUsd: _reported, ...result } = await chat.stream({ ...request, model }, streamOptions);
      return { ...result, model: request.model };
    },
  };
}
