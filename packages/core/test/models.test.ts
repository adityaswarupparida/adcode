// The model registry: parsing the config, resolving a provider, and rejecting
// unknown models.

import { test, expect } from "bun:test"
import { DEFAULT_MODELS_CONFIG, ModelsConfig, resolveProvider } from "../src/models"

test("resolveProvider builds a provider for the default model", () => {
  const provider = resolveProvider(DEFAULT_MODELS_CONFIG)
  expect(provider.name).toBe("ollama:ornith")
})

test("resolveProvider builds a provider for a named model", () => {
  const config = ModelsConfig.parse({
    default: "a",
    models: { a: { provider: "ollama", model: "a" }, b: { provider: "ollama", model: "kimi" } },
  })
  expect(resolveProvider(config, "b").name).toBe("ollama:kimi")
})

test("resolveProvider rejects an unknown model", () => {
  expect(() => resolveProvider(DEFAULT_MODELS_CONFIG, "nope")).toThrow("unknown model")
})

test("resolveProvider builds an openai-compatible provider and reads the key from the environment", () => {
  process.env.OPENAI_API_KEY = "test-key"
  const config = ModelsConfig.parse({
    default: "g",
    models: { g: { provider: "openai", model: "gpt-5" } },
  })
  expect(resolveProvider(config, "g").name).toBe("openai:gpt-5")
})

test("ModelsConfig rejects a malformed config", () => {
  expect(ModelsConfig.safeParse({ default: "a" }).success).toBe(false)
  expect(ModelsConfig.safeParse({ default: "a", models: { a: { provider: "anthropic", model: "x" } } }).success).toBe(false)
})
