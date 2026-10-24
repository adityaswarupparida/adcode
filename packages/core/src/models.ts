// The model registry: named providers (backend connections) and the models that
// run on them. The config comes from a file, so it is validated at the boundary.

import { z } from "zod"
import { createAnthropicProvider, EFFORTS } from "./providers/anthropic"
import { createOllamaProvider, DEFAULT_CONTEXT_SIZE } from "./providers/ollama"
import { createOpenAIProvider } from "./providers/openai"
import type { ModelProvider } from "./provider"

// A backend connection: which adapter speaks to it, where it lives, and its
// per-adapter settings. One provider serves many models, so this lives here once
// rather than being repeated on every model.
const ProviderEntry = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ollama"),
    host: z.string().optional(),
    keep_alive: z.string().optional(),
  }),
  z.object({
    type: z.literal("openai"),
    host: z.string().optional(),
    // The env var that holds the API key — never the key itself, so no secret
    // lands in config. Defaults to OPENAI_API_KEY.
    api_key_env: z.string().optional(),
  }),
  z.object({
    type: z.literal("anthropic"),
    // As above; defaults to ANTHROPIC_API_KEY.
    api_key_env: z.string().optional(),
  }),
])

// `max_tokens` caps output per response (some free tiers need it); `effort` applies
// to Anthropic models only.
const ModelEntry = z.object({
  provider: z.string(),
  model: z.string(),
  context_size: z.number().int().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  effort: z.enum(EFFORTS).optional(),
})

export const ModelsConfig = z
  .object({
    default: z.string(),
    providers: z.record(z.string(), ProviderEntry),
    models: z.record(z.string(), ModelEntry),
  })
  .superRefine((config, ctx) => {
    if (!config.models[config.default]) {
      ctx.addIssue({ code: "custom", message: `default '${config.default}' is not one of the defined models` })
    }
    for (const [name, model] of Object.entries(config.models)) {
      if (!config.providers[model.provider]) {
        ctx.addIssue({ code: "custom", message: `model '${name}' references unknown provider '${model.provider}'` })
      }
    }
  })
export type ModelsConfig = z.infer<typeof ModelsConfig>

// Used when no config file is present, so the CLI runs with zero setup.
export const DEFAULT_MODELS_CONFIG: ModelsConfig = {
  default: "ornith",
  providers: {
    ollama: { type: "ollama" },
  },
  models: {
    ornith: { provider: "ollama", model: "ornith", context_size: DEFAULT_CONTEXT_SIZE },
  },
}

/** Build a provider for the named model, or the config's default. */
export function resolveProvider(config: ModelsConfig, name = config.default): ModelProvider {
  const model = config.models[name]
  if (!model) throw new Error(`unknown model: ${name}`)
  const provider = config.providers[model.provider]
  if (!provider) throw new Error(`model '${name}' references unknown provider '${model.provider}'`)

  if (provider.type === "openai") {
    return createOpenAIProvider({
      model: model.model,
      api_key: process.env[provider.api_key_env ?? "OPENAI_API_KEY"],
      host: provider.host,
      context_size: model.context_size,
      max_tokens: model.max_tokens,
    })
  }
  if (provider.type === "anthropic") {
    return createAnthropicProvider({
      model: model.model,
      api_key: process.env[provider.api_key_env ?? "ANTHROPIC_API_KEY"],
      context_size: model.context_size,
      max_tokens: model.max_tokens,
      effort: model.effort,
    })
  }
  return createOllamaProvider({
    model: model.model,
    host: provider.host,
    keep_alive: provider.keep_alive,
    context_size: model.context_size,
  })
}
