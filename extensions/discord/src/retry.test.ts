import { RateLimitError } from "@buape/carbon";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDiscordRetryRunner,
  createDiscordSendRetryRunner,
  DISCORD_SAFE_SEND_RE,
  DISCORD_TRANSIENT_RE,
} from "./retry.js";

const ZERO_DELAY_RETRY = { attempts: 3, minDelayMs: 0, maxDelayMs: 0, jitter: 0 };

function createMockRateLimitError(retryAfter = 0.001): RateLimitError {
  const response = new Response(null, {
    status: 429,
    headers: {
      "X-RateLimit-Scope": "user",
      "X-RateLimit-Bucket": "test-bucket",
      "X-RateLimit-Limit": "5",
      "X-RateLimit-Remaining": "0",
      "X-RateLimit-Reset-After": String(retryAfter),
    },
  });
  return new RateLimitError(response, {
    retry_after: retryAfter,
    message: "rate limited",
    global: false,
  });
}

describe("createDiscordRetryRunner", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries on RateLimitError", async () => {
    vi.useFakeTimers();
    const runner = createDiscordRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 2 } });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(createMockRateLimitError())
      .mockResolvedValueOnce("ok");

    const promise = runner(fn, "test");
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "502 Bad Gateway", error: new Error("502 Bad Gateway") },
    { name: "503 Service Unavailable", error: new Error("503 Service Unavailable") },
    { name: "fetch failed", error: new Error("fetch failed") },
    {
      name: "ECONNRESET",
      error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    },
    { name: "connection timeout", error: new Error("connection timeout") },
    { name: "ETIMEDOUT", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) },
    { name: "ENOTFOUND", error: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
    { name: "socket hang up", error: new Error("socket hang up") },
    {
      name: "service temporarily unavailable",
      error: new Error("service temporarily unavailable"),
    },
  ])("retries transient error: $name", async ({ error }) => {
    vi.useFakeTimers();
    const runner = createDiscordRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 2 } });
    const fn = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce("ok");

    const promise = runner(fn, "test");
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "Invalid Form Body", error: new Error("Invalid Form Body") },
    { name: "Unknown Channel", error: new Error("Unknown Channel") },
    { name: "Missing Permissions", error: new Error("Missing Permissions") },
  ])("does not retry permanent error: $name", async ({ error }) => {
    vi.useFakeTimers();
    const runner = createDiscordRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 3 } });
    const fn = vi.fn().mockRejectedValue(error);

    const promise = runner(fn, "test");
    const assertion = expect(promise).rejects.toThrow(error.message);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("exhausts all attempts on repeated transient errors", async () => {
    vi.useFakeTimers();
    const runner = createDiscordRetryRunner({ retry: ZERO_DELAY_RETRY });
    const fn = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));

    const promise = runner(fn, "test");
    const assertion = expect(promise).rejects.toThrow("503 Service Unavailable");
    await vi.runAllTimersAsync();
    await assertion;
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe("DISCORD_TRANSIENT_RE", () => {
  it.each([
    "502",
    "503",
    "timeout",
    "timed out",
    "connect",
    "reset",
    "closed",
    "unavailable",
    "temporarily",
    "fetch failed",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "socket hang up",
  ])("matches transient pattern: %s", (pattern) => {
    expect(DISCORD_TRANSIENT_RE.test(pattern)).toBe(true);
  });

  it.each([
    "Invalid Form Body",
    "Unknown Channel",
    "Missing Permissions",
    "bad request",
    "forbidden",
  ])("does not match permanent error: %s", (pattern) => {
    expect(DISCORD_TRANSIENT_RE.test(pattern)).toBe(false);
  });
});

describe("createDiscordSendRetryRunner", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries on RateLimitError", async () => {
    vi.useFakeTimers();
    const runner = createDiscordSendRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 2 } });
    const fn = vi
      .fn()
      .mockRejectedValueOnce(createMockRateLimitError())
      .mockResolvedValueOnce("ok");

    const promise = runner(fn, "test");
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "502 Bad Gateway", error: new Error("502 Bad Gateway") },
    { name: "503 Service Unavailable", error: new Error("503 Service Unavailable") },
    { name: "fetch failed", error: new Error("fetch failed") },
    { name: "ENOTFOUND", error: Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }) },
    {
      name: "ECONNREFUSED",
      error: Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }),
    },
    {
      name: "service temporarily unavailable",
      error: new Error("service temporarily unavailable"),
    },
  ])("retries safe-to-send error: $name", async ({ error }) => {
    vi.useFakeTimers();
    const runner = createDiscordSendRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 2 } });
    const fn = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce("ok");

    const promise = runner(fn, "test");
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      name: "ECONNRESET",
      error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    },
    { name: "ETIMEDOUT", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) },
    { name: "socket hang up", error: new Error("socket hang up") },
    { name: "connection timeout", error: new Error("connection timeout") },
  ])("does not retry post-connection error for sends: $name", async ({ error }) => {
    vi.useFakeTimers();
    const runner = createDiscordSendRetryRunner({ retry: { ...ZERO_DELAY_RETRY, attempts: 3 } });
    const fn = vi.fn().mockRejectedValue(error);

    const promise = runner(fn, "test");
    const assertion = expect(promise).rejects.toThrow();
    await vi.runAllTimersAsync();
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("DISCORD_SAFE_SEND_RE", () => {
  it.each([
    "502",
    "503",
    "fetch failed",
    "ENOTFOUND",
    "ECONNREFUSED",
    "unavailable",
    "temporarily",
  ])("matches safe-to-send pattern: %s", (pattern) => {
    expect(DISCORD_SAFE_SEND_RE.test(pattern)).toBe(true);
  });

  it.each([
    "ECONNRESET",
    "ETIMEDOUT",
    "timeout",
    "timed out",
    "reset",
    "closed",
    "socket hang up",
    "connect",
  ])("does not match post-connection error: %s", (pattern) => {
    expect(DISCORD_SAFE_SEND_RE.test(pattern)).toBe(false);
  });
});
