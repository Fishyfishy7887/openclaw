import { afterEach, describe, expect, it, vi } from "vitest";

describe("telegram format module initialization", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("openclaw/plugin-sdk/text-runtime");
  });

  it("does not crash when file-ref extensions are temporarily unavailable", async () => {
    vi.doMock("openclaw/plugin-sdk/text-runtime", async (importOriginal) => {
      const actual = await importOriginal<typeof import("openclaw/plugin-sdk/text-runtime")>();
      return {
        ...actual,
        FILE_REF_EXTENSIONS_WITH_TLD: undefined,
      };
    });

    const format = await import("./format.js");
    expect(format.markdownToTelegramHtml("See README.md")).toBe("See README.md");
  });
});
