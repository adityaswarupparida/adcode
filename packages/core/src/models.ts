// The model registry: maps a name to a provider and its settings. The config
// comes from a file, so it is validated at the boundary.

import { z } from "zod"
import { createOllamaProvider, DEFAULT_CONTEXT_SIZE } from "./providers/ollama"
import { createOpenAIProvider } from "./providers/openai"
import type { ModelProvider } from "./provider"

const OllamaEntry = z.object({
  provider: z.literal("ollama"),
  model: z.string(),
  host: z.string().optional(),
  keep_alive: z.string().optional(),
  context_size: z.number().int().positive().optional(),
})

const OpenAIEntry = z.object({
  provider: z.literal("openai"),
  model: z.string(),
  // The environment variable holding the API key; the key itself is never in
  // config. Defaults to OPENAI_API_KEY. Point `host` at any OpenAI-compatible
  // endpoint (Groq, NVIDIA, OpenRouter, …) and name its key env to reuse this
  // provider for that backend.
  api_key_env: z.string().optional(),
  host: z.string().optional(),
  context_size: z.number().int().positive().optional(),
})

const ModelEntry = z.discriminatedUnion("provider", [OllamaEntry, OpenAIEntry])

export const ModelsConfig = z.object({
  default: z.string(),
  models: z.record(z.string(), ModelEntry),
})
export type ModelsConfig = z.infer<typeof ModelsConfig>

// Used when no config file is present, so the CLI runs with zero setup.
export const DEFAULT_MODELS_CONFIG: ModelsConfig = {
  default: "ornith",
  models: {
    ornith: { provider: "ollama", model: "ornith", context_size: DEFAULT_CONTEXT_SIZE },
  },
}

/** Build a provider for the named model, or the config's default. */
export function resolveProvider(config: ModelsConfig, name = config.default): ModelProvider {
  const entry = config.models[name]
  if (!entry) throw new Error(`unknown model: ${name}`)
  if (entry.provider === "openai") {
    return createOpenAIProvider({
      model: entry.model,
      api_key: process.env[entry.api_key_env ?? "OPENAI_API_KEY"],
      host: entry.host,
      context_size: entry.context_size,
    })
  }
  return createOllamaProvider({
    model: entry.model,
    host: entry.host,
    keep_alive: entry.keep_alive,
    context_size: entry.context_size,
  })
}
