import { beforeEach, describe, expect, it, vi } from "vitest";

const runMock = vi.hoisted(() => vi.fn());
const createTelegramBotMock = vi.hoisted(() => vi.fn());
const isRecoverableTelegramNetworkErrorMock = vi.hoisted(() => vi.fn(() => true));
const computeBackoffMock = vi.hoisted(() => vi.fn(() => 0));
const sleepWithAbortMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@grammyjs/runner", () => ({
  run: runMock,
}));

vi.mock("./bot.js", () => ({
  createTelegramBot: createTelegramBotMock,
}));

vi.mock("./network-errors.js", () => ({
  isRecoverableTelegramNetworkError: isRecoverableTelegramNetworkErrorMock,
}));

vi.mock("./api-logging.js", () => ({
  withTelegramApiErrorLogging: async ({ fn }: { fn: () => Promise<unknown> }) => await fn(),
}));

vi.mock("openclaw/plugin-sdk/infra-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/infra-runtime")>();
  return {
    ...actual,
    computeBackoff: computeBackoffMock,
    sleepWithAbort: sleepWithAbortMock,
  };
});

import { TelegramPollingSession } from "./polling-session.js";

describe("TelegramPollingSession", () => {
  beforeEach(() => {
    runMock.mockReset();
    createTelegramBotMock.mockReset();
    isRecoverableTelegramNetworkErrorMock.mockReset().mockReturnValue(true);
    computeBackoffMock.mockReset().mockReturnValue(0);
    sleepWithAbortMock.mockReset().mockResolvedValue(undefined);
  });

  it("uses backoff helpers for recoverable polling retries", async () => {
    const abort = new AbortController();
    const recoverableError = new Error("recoverable polling error");
    const botStop = vi.fn(async () => undefined);
    const runnerStop = vi.fn(async () => undefined);
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: { use: vi.fn() },
      },
      stop: botStop,
    };
    createTelegramBotMock.mockReturnValue(bot);

    let firstCycle = true;
    runMock.mockImplementation(() => {
      if (firstCycle) {
        firstCycle = false;
        return {
          task: async () => {
            throw recoverableError;
          },
          stop: runnerStop,
          isRunning: () => false,
        };
      }
      return {
        task: async () => {
          abort.abort();
        },
        stop: runnerStop,
        isRunning: () => false,
      };
    });

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(runMock).toHaveBeenCalledTimes(2);
    expect(computeBackoffMock).toHaveBeenCalledTimes(1);
    expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
  });

  it("publishes channel liveness on successful polls and clears it on stop", async () => {
    const abort = new AbortController();
    const runnerStop = vi.fn(async () => undefined);
    const setStatus = vi.fn();
    const apiConfigUse = vi.fn();
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: {
          use: apiConfigUse,
        },
      },
      stop: vi.fn(async () => undefined),
    };
    createTelegramBotMock.mockReturnValue(bot);

    runMock.mockImplementation(() => ({
      task: async () => {
        const middleware = apiConfigUse.mock.calls[0]?.[0] as
          | ((
              prev: (
                method: string,
                payload: unknown,
                signal: AbortSignal | undefined,
              ) => Promise<unknown>,
              method: string,
              payload: unknown,
              signal: AbortSignal | undefined,
            ) => Promise<unknown>)
          | undefined;
        await middleware?.(async () => [], "getUpdates", {}, undefined);
        abort.abort();
      },
      stop: runnerStop,
      isRunning: () => false,
    }));

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      setStatus,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        mode: "polling",
      }),
    );
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: true,
        mode: "polling",
      }),
    );
    expect(setStatus).toHaveBeenLastCalledWith({ connected: false });
  });

  it("keeps channel marked connected while recoverable poll retries back off", async () => {
    const abort = new AbortController();
    const recoverableError = new Error("recoverable polling error");
    const runnerStop = vi.fn(async () => undefined);
    const setStatus = vi.fn();
    const apiConfigUse = vi.fn();
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: {
          use: apiConfigUse,
        },
      },
      stop: vi.fn(async () => undefined),
    };
    createTelegramBotMock.mockReturnValue(bot);

    let firstCycle = true;
    runMock.mockImplementation(() => {
      if (firstCycle) {
        firstCycle = false;
        return {
          task: async () => {
            const middleware = apiConfigUse.mock.calls[0]?.[0] as
              | ((
                  prev: (
                    method: string,
                    payload: unknown,
                    signal: AbortSignal | undefined,
                  ) => Promise<unknown>,
                  method: string,
                  payload: unknown,
                  signal: AbortSignal | undefined,
                ) => Promise<unknown>)
              | undefined;
            await middleware?.(async () => [], "getUpdates", {}, undefined);
            throw recoverableError;
          },
          stop: runnerStop,
          isRunning: () => false,
        };
      }
      return {
        task: async () => {
          abort.abort();
        },
        stop: runnerStop,
        isRunning: () => false,
      };
    });

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      setStatus,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: true,
        mode: "polling",
      }),
    );
    expect(
      setStatus.mock.calls.filter(
        ([patch]) => (patch as { connected?: boolean }).connected === false,
      ),
    ).toHaveLength(3);
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        mode: "polling",
        lastEventAt: null,
      }),
    );
  });

  it("marks polling mode before the first successful getUpdates response", async () => {
    const abort = new AbortController();
    const runnerStop = vi.fn(async () => undefined);
    const setStatus = vi.fn();
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: {
          use: vi.fn(),
        },
      },
      stop: vi.fn(async () => undefined),
    };
    createTelegramBotMock.mockReturnValue(bot);

    runMock.mockImplementation(() => ({
      task: async () => {
        abort.abort();
      },
      stop: runnerStop,
      isRunning: () => false,
    }));

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      setStatus,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        mode: "polling",
      }),
    );
  });

  it("publishes polling mode before recoverable setup retries", async () => {
    const abort = new AbortController();
    const setupError = new Error("recoverable setup error");
    const setStatus = vi.fn();

    createTelegramBotMock
      .mockImplementationOnce(() => {
        throw setupError;
      })
      .mockReturnValue({
        api: {
          deleteWebhook: vi.fn(async () => true),
          getUpdates: vi.fn(async () => []),
          config: { use: vi.fn() },
        },
        stop: vi.fn(async () => undefined),
      });

    runMock.mockImplementation(() => ({
      task: async () => {
        abort.abort();
      },
      stop: vi.fn(async () => undefined),
      isRunning: () => false,
    }));

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      setStatus,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        mode: "polling",
        lastConnectedAt: null,
        lastEventAt: null,
      }),
    );
    expect(createTelegramBotMock).toHaveBeenCalledTimes(2);
  });

  it("clears stale connected liveness before polling restarts after a successful poll", async () => {
    const abort = new AbortController();
    const recoverableError = new Error("recoverable polling error");
    const setStatus = vi.fn();
    const runnerStop = vi.fn(async () => undefined);
    const apiConfigUse = vi.fn();
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: {
          use: apiConfigUse,
        },
      },
      stop: vi.fn(async () => undefined),
    };
    createTelegramBotMock.mockReturnValue(bot);

    let firstCycle = true;
    runMock.mockImplementation(() => {
      if (firstCycle) {
        firstCycle = false;
        return {
          task: async () => {
            const middleware = apiConfigUse.mock.calls[0]?.[0] as
              | ((
                  prev: (
                    method: string,
                    payload: unknown,
                    signal: AbortSignal | undefined,
                  ) => Promise<unknown>,
                  method: string,
                  payload: unknown,
                  signal: AbortSignal | undefined,
                ) => Promise<unknown>)
              | undefined;
            await middleware?.(async () => [], "getUpdates", {}, undefined);
            throw recoverableError;
          },
          stop: runnerStop,
          isRunning: () => false,
        };
      }
      return {
        task: async () => {
          abort.abort();
        },
        stop: runnerStop,
        isRunning: () => false,
      };
    });

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getLastUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      setStatus,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: true,
        mode: "polling",
      }),
    );
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connected: false,
        mode: "polling",
        lastEventAt: null,
      }),
    );
  });
});
