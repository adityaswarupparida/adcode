// The model registry: a config that maps a name to a provider and its settings,
// so a model is chosen by config rather than hard-coded. The config comes from a
// file, so it is validated at the boundary.

import { z } from "zod"
import { createOllamaProvider } from "./providers/ollama"
import type { ModelProvider } from "./provider"

const ModelEntry = z.object({
  provider: z.literal("ollama"),
  model: z.string(),
  host: z.string().optional(),
  keep_alive: z.string().optional(),
})

export const ModelsConfig = z.object({
  default: z.string(),
  models: z.record(z.string(), ModelEntry),
})
export type ModelsConfig = z.infer<typeof ModelsConfig>

// Used when no config file is present, so the CLI runs with zero setup.
export const DEFAULT_MODELS_CONFIG: ModelsConfig = {
  default: "ornith",
  models: {
    ornith: { provider: "ollama", model: "ornith" },
  },
}

/** Build a provider for the named model, or the config's default. */
export function resolveProvider(config: ModelsConfig, name = config.default): ModelProvider {
  const entry = config.models[name]
  if (!entry) throw new Error(`unknown model: ${name}`)
  return createOllamaProvider({ model: entry.model, host: entry.host, keep_alive: entry.keep_alive })
}
