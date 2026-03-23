import { describe, expect, it } from "vitest";
import {
  buildChatModelOption,
  createChatModelOverride,
  formatChatModelDisplay,
  normalizeChatModelOverrideValue,
  resolveServerChatModelValue,
} from "./chat-model-ref.ts";
import type { ModelCatalogEntry } from "./types.ts";

const catalog: ModelCatalogEntry[] = [
  { id: "gpt-5-mini", name: "GPT-5 Mini", provider: "openai" },
  { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
];

describe("chat-model-ref helpers", () => {
  it("builds provider-qualified option values and labels", () => {
    expect(buildChatModelOption(catalog[0])).toEqual({
      value: "openai/gpt-5-mini",
      label: "gpt-5-mini · openai",
    });
  });

  it("normalizes raw overrides when the catalog match is unique", () => {
    expect(normalizeChatModelOverrideValue(createChatModelOverride("gpt-5-mini"), catalog)).toBe(
      "openai/gpt-5-mini",
    );
  });

  it("keeps ambiguous raw overrides unchanged", () => {
    const ambiguousCatalog: ModelCatalogEntry[] = [
      { id: "gpt-5-mini", name: "GPT-5 Mini", provider: "openai" },
      { id: "gpt-5-mini", name: "GPT-5 Mini", provider: "openrouter" },
    ];

    expect(
      normalizeChatModelOverrideValue(createChatModelOverride("gpt-5-mini"), ambiguousCatalog),
    ).toBe("gpt-5-mini");
  });

  it("formats qualified model refs consistently for default labels", () => {
    expect(formatChatModelDisplay("openai/gpt-5-mini")).toBe("gpt-5-mini · openai");
    expect(formatChatModelDisplay("alias-only")).toBe("alias-only");
  });

  it("resolves server session data to qualified option values", () => {
    expect(resolveServerChatModelValue("gpt-5-mini", "openai")).toBe("openai/gpt-5-mini");
    expect(resolveServerChatModelValue("alias-only", null)).toBe("alias-only");
  });

  it("qualifies vendor-prefixed model IDs from server-split data", () => {
    // Together: server returns model="moonshotai/Kimi-K2.5", provider="together"
    expect(resolveServerChatModelValue("moonshotai/Kimi-K2.5", "together")).toBe(
      "together/moonshotai/Kimi-K2.5",
    );
    // OpenRouter: server returns model="anthropic/claude-haiku-4.5", provider="openrouter"
    expect(resolveServerChatModelValue("anthropic/claude-haiku-4.5", "openrouter")).toBe(
      "openrouter/anthropic/claude-haiku-4.5",
    );
  });

  it("does not double-qualify when model already starts with its provider prefix", () => {
    expect(
      resolveServerChatModelValue("openrouter/anthropic/claude-sonnet-4-6", "openrouter"),
    ).toBe("openrouter/anthropic/claude-sonnet-4-6");
    expect(resolveServerChatModelValue("ollama/gpt-oss:120b-cloud", "ollama")).toBe(
      "ollama/gpt-oss:120b-cloud",
    );
  });

  it("qualifies slash-containing catalog model IDs with their provider", () => {
    expect(
      buildChatModelOption({
        id: "moonshotai/Kimi-K2.5",
        name: "Kimi K2.5",
        provider: "together",
      }),
    ).toEqual({
      value: "together/moonshotai/Kimi-K2.5",
      label: "moonshotai/Kimi-K2.5 · together",
    });
  });
});
