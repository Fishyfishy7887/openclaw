import { RateLimitError } from "@buape/carbon";
import {
  createRateLimitRetryRunner,
  formatErrorMessage,
  type RetryConfig,
  type RetryRunner,
} from "openclaw/plugin-sdk/infra-runtime";

export const DISCORD_RETRY_DEFAULTS = {
  attempts: 3,
  minDelayMs: 500,
  maxDelayMs: 30_000,
  jitter: 0.1,
} satisfies RetryConfig;

/** All transient errors — use for idempotent operations (edits, fetches, channel resolution). */
export const DISCORD_TRANSIENT_RE =
  /502|503|timeout|timed?.?out|connect|reset|closed|unavailable|temporarily|fetch\sfailed|ENOTFOUND|socket\shang\sup/i;

/**
 * Pre-connect / server-rejected errors only — safe for non-idempotent sends.
 *
 * Errors like ECONNRESET, ETIMEDOUT, and socket hang up can fire *after*
 * Discord has processed the request, so retrying those risks duplicate
 * visible messages. This regex restricts retries to errors where the
 * request provably never reached Discord or the server explicitly rejected
 * it (502/503).
 *
 * Note: "fetch failed" is intentionally excluded — Node/undici wraps
 * post-connection errors (e.g. ECONNRESET) as TypeError("fetch failed")
 * and formatErrorMessage only reads err.message, not the cause chain.
 */
export const DISCORD_SAFE_SEND_RE = /502|503|ENOTFOUND|ECONNREFUSED|unavailable|temporarily/i;

export function createDiscordRetryRunner(params: {
  retry?: RetryConfig;
  configRetry?: RetryConfig;
  verbose?: boolean;
}): RetryRunner {
  return createRateLimitRetryRunner({
    ...params,
    defaults: DISCORD_RETRY_DEFAULTS,
    logLabel: "discord",
    shouldRetry: (err) =>
      err instanceof RateLimitError || DISCORD_TRANSIENT_RE.test(formatErrorMessage(err)),
    retryAfterMs: (err) => (err instanceof RateLimitError ? err.retryAfter * 1000 : undefined),
  });
}

/**
 * Retry runner for non-idempotent send operations (sendMessage, stickers, polls, etc.).
 * Only retries pre-connect errors and rate limits to avoid duplicate messages.
 */
export function createDiscordSendRetryRunner(params: {
  retry?: RetryConfig;
  configRetry?: RetryConfig;
  verbose?: boolean;
}): RetryRunner {
  return createRateLimitRetryRunner({
    ...params,
    defaults: DISCORD_RETRY_DEFAULTS,
    logLabel: "discord-send",
    shouldRetry: (err) =>
      err instanceof RateLimitError || DISCORD_SAFE_SEND_RE.test(formatErrorMessage(err)),
    retryAfterMs: (err) => (err instanceof RateLimitError ? err.retryAfter * 1000 : undefined),
  });
}
