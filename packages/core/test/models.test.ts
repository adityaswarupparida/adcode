// The model registry: parsing the config, resolving a model against its provider,
// and rejecting configs that don't hang together (unknown provider, bad default).

import { test, expect } from "bun:test"
import { DEFAULT_MODELS_CONFIG, ModelsConfig, resolveProvider } from "../src/models"

test("resolveProvider builds a provider for the default model", () => {
  expect(resolveProvider(DEFAULT_MODELS_CONFIG).name).toBe("ollama:ornith")
})

test("resolveProvider builds a named model against its provider", () => {
  const config = ModelsConfig.parse({
    default: "a",
    providers: { local: { type: "ollama" } },
    models: { a: { provider: "local", model: "ornith" }, b: { provider: "local", model: "kimi" } },
  })
  expect(resolveProvider(config, "b").name).toBe("ollama:kimi")
})

test("resolveProvider reads an openai provider's key from its named env var", () => {
  process.env.GROQ_API_KEY = "test-key"
  const config = ModelsConfig.parse({
    default: "g",
    providers: { groq: { type: "openai", host: "https://api.groq.com/openai/v1", api_key_env: "GROQ_API_KEY" } },
    models: { g: { provider: "groq", model: "openai/gpt-oss-120b" } },
  })
  expect(resolveProvider(config, "g").name).toBe("openai:openai/gpt-oss-120b")
})

test("resolveProvider rejects an unknown model", () => {
  expect(() => resolveProvider(DEFAULT_MODELS_CONFIG, "nope")).toThrow("unknown model")
})

test("config rejects a model that references an undefined provider", () => {
  const parsed = ModelsConfig.safeParse({
    default: "a",
    providers: { local: { type: "ollama" } },
    models: { a: { provider: "cloud", model: "x" } },
  })
  expect(parsed.success).toBe(false)
})

test("config rejects a default that names no model", () => {
  const parsed = ModelsConfig.safeParse({
    default: "missing",
    providers: { local: { type: "ollama" } },
    models: { a: { provider: "local", model: "x" } },
  })
  expect(parsed.success).toBe(false)
})

test("config rejects an unknown provider type", () => {
  const parsed = ModelsConfig.safeParse({
    default: "a",
    providers: { x: { type: "carrier-pigeon" } },
    models: { a: { provider: "x", model: "y" } },
  })
  expect(parsed.success).toBe(false)
})
