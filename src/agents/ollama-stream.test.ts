import { describe, expect, it, vi } from "vitest";
import {
  createConfiguredOllamaStreamFn,
  createOllamaStreamFn,
  convertToOllamaMessages,
  buildAssistantMessage,
  recoverToolCallsFromText,
  parseNdjsonStream,
  resolveOllamaBaseUrlForRun,
} from "./ollama-stream.js";

const writeFileTool = {
  name: "write_file",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      content: { type: "string" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
} as const;

const bashTool = {
  name: "bash",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
    },
    required: ["command"],
    additionalProperties: false,
  },
} as const;

describe("convertToOllamaMessages", () => {
  it("converts user text messages", () => {
    const messages = [{ role: "user", content: "hello" }];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "user", content: "hello" }]);
  });

  it("converts user messages with content parts", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "describe this" },
          { type: "image", data: "base64data" },
        ],
      },
    ];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "user", content: "describe this", images: ["base64data"] }]);
  });

  it("prepends system message when provided", () => {
    const messages = [{ role: "user", content: "hello" }];
    const result = convertToOllamaMessages(messages, "You are helpful.");
    expect(result[0]).toEqual({ role: "system", content: "You are helpful." });
    expect(result[1]).toEqual({ role: "user", content: "hello" });
  });

  it("converts assistant messages with toolCall content blocks", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
        ],
      },
    ];
    const result = convertToOllamaMessages(messages);
    expect(result[0].role).toBe("assistant");
    expect(result[0].content).toBe("Let me check.");
    expect(result[0].tool_calls).toEqual([
      { function: { name: "bash", arguments: { command: "ls" } } },
    ]);
  });

  it("converts tool result messages with 'tool' role", () => {
    const messages = [{ role: "tool", content: "file1.txt\nfile2.txt" }];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "tool", content: "file1.txt\nfile2.txt" }]);
  });

  it("converts SDK 'toolResult' role to Ollama 'tool' role", () => {
    const messages = [{ role: "toolResult", content: "command output here" }];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "tool", content: "command output here" }]);
  });

  it("includes tool_name from SDK toolResult messages", () => {
    const messages = [{ role: "toolResult", content: "file contents here", toolName: "read" }];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "tool", content: "file contents here", tool_name: "read" }]);
  });

  it("omits tool_name when not provided in toolResult", () => {
    const messages = [{ role: "toolResult", content: "output" }];
    const result = convertToOllamaMessages(messages);
    expect(result).toEqual([{ role: "tool", content: "output" }]);
    expect(result[0]).not.toHaveProperty("tool_name");
  });

  it("handles empty messages array", () => {
    const result = convertToOllamaMessages([]);
    expect(result).toEqual([]);
  });
});

describe("buildAssistantMessage", () => {
  const modelInfo = { api: "ollama", provider: "ollama", id: "qwen3:32b" };

  it("builds text-only response", () => {
    const response = {
      model: "qwen3:32b",
      created_at: "2026-01-01T00:00:00Z",
      message: { role: "assistant" as const, content: "Hello!" },
      done: true,
      prompt_eval_count: 10,
      eval_count: 5,
    };
    const result = buildAssistantMessage(response, modelInfo);
    expect(result.role).toBe("assistant");
    expect(result.content).toEqual([{ type: "text", text: "Hello!" }]);
    expect(result.stopReason).toBe("stop");
    expect(result.usage.input).toBe(10);
    expect(result.usage.output).toBe(5);
    expect(result.usage.totalTokens).toBe(15);
  });

  it("drops thinking-only output when content is empty", () => {
    const response = {
      model: "qwen3:32b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: "",
        thinking: "Thinking output",
      },
      done: true,
    };
    const result = buildAssistantMessage(response, modelInfo);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([]);
  });

  it("drops reasoning-only output when content and thinking are empty", () => {
    const response = {
      model: "qwen3:32b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: "",
        reasoning: "Reasoning output",
      },
      done: true,
    };
    const result = buildAssistantMessage(response, modelInfo);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([]);
  });

  it("builds response with tool calls", () => {
    const response = {
      model: "qwen3:32b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: "",
        tool_calls: [{ function: { name: "bash", arguments: { command: "ls -la" } } }],
      },
      done: true,
      prompt_eval_count: 20,
      eval_count: 10,
    };
    const result = buildAssistantMessage(response, modelInfo);
    expect(result.stopReason).toBe("toolUse");
    expect(result.content.length).toBe(1); // toolCall only (empty content is skipped)
    expect(result.content[0].type).toBe("toolCall");
    const toolCall = result.content[0] as {
      type: "toolCall";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(toolCall.name).toBe("bash");
    expect(toolCall.arguments).toEqual({ command: "ls -la" });
    expect(toolCall.id).toMatch(/^ollama_call_[0-9a-f-]{36}$/);
  });

  it("sets all costs to zero for local models", () => {
    const response = {
      model: "qwen3:32b",
      created_at: "2026-01-01T00:00:00Z",
      message: { role: "assistant" as const, content: "ok" },
      done: true,
    };
    const result = buildAssistantMessage(response, modelInfo);
    expect(result.usage.cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    });
  });

  it("recovers tool calls from <tool_call> tags and strips markup from text", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content:
          'I\'ll save that for you.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "/tmp/note.md", "content": "hello"}}\n</tool_call>',
      },
      done: true,
      prompt_eval_count: 50,
      eval_count: 30,
    };
    const result = buildAssistantMessage(
      response,
      {
        api: "ollama",
        provider: "ollama",
        id: "qwen3.5:9b",
      },
      {
        allowedRecoveredTools: [writeFileTool],
      },
    );
    expect(result.stopReason).toBe("toolUse");
    const textParts = result.content.filter((c) => c.type === "text");
    expect(textParts.length).toBe(1);
    expect((textParts[0] as { text: string }).text).toBe("I'll save that for you.");
    const toolCalls = result.content.filter((c) => c.type === "toolCall");
    expect(toolCalls.length).toBe(1);
    const tc = toolCalls[0] as { name: string; arguments: Record<string, unknown> };
    expect(tc.name).toBe("write_file");
    expect(tc.arguments).toEqual({ path: "/tmp/note.md", content: "hello" });
  });

  it("does not recover tool calls when proper tool_calls exist", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: '<tool_call>{"name": "ghost", "arguments": {}}</tool_call>',
        tool_calls: [{ function: { name: "bash", arguments: { command: "ls" } } }],
      },
      done: true,
    };
    const result = buildAssistantMessage(response, modelInfo);
    const toolCalls = result.content.filter((c) => c.type === "toolCall");
    expect(toolCalls.length).toBe(1);
    expect((toolCalls[0] as { name: string }).name).toBe("bash");
  });

  it("does not recover tool calls from fenced JSON code blocks", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content:
          'Here is an example:\n```json\n{"name": "bash", "arguments": {"command": "rm -rf /"}}\n```',
      },
      done: true,
    };
    const result = buildAssistantMessage(
      response,
      {
        api: "ollama",
        provider: "ollama",
        id: "qwen3.5:9b",
      },
      {
        allowedRecoveredTools: [bashTool],
      },
    );
    expect(result.stopReason).toBe("stop");
    expect(result.content.filter((c) => c.type === "toolCall").length).toBe(0);
  });

  it("does not recover tool calls for disabled tools", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content:
          'I\'ll save that for you.\n<tool_call>{"name":"write_file","arguments":{"path":"/tmp/note.md","content":"hello"}}</tool_call>',
      },
      done: true,
    };

    const result = buildAssistantMessage(response, modelInfo, {
      allowedRecoveredTools: [bashTool],
    });

    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: response.message.content }]);
  });

  it("does not recover tool calls whose arguments fail schema validation", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content:
          'I\'ll save that for you.\n<tool_call>{"name":"write_file","arguments":{"path":123}}</tool_call>',
      },
      done: true,
    };

    const result = buildAssistantMessage(response, modelInfo, {
      allowedRecoveredTools: [writeFileTool],
    });

    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: response.message.content }]);
  });

  it("preserves fenced examples while stripping only recovered tool-call ranges", () => {
    const response = {
      model: "qwen3.5:9b",
      created_at: "2026-01-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: [
          "Here is the tool-call format:",
          "```xml",
          '<tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>',
          "```",
          "Running it now.",
          '<tool_call>{"name":"write_file","arguments":{"path":"/tmp/note.md","content":"hello"}}</tool_call>',
          "Done.",
        ].join("\n"),
      },
      done: true,
    };

    const result = buildAssistantMessage(
      response,
      {
        api: "ollama",
        provider: "ollama",
        id: "qwen3.5:9b",
      },
      {
        allowedRecoveredTools: [writeFileTool],
      },
    );

    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual({
      type: "text",
      text: [
        "Here is the tool-call format:",
        "```xml",
        '<tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>',
        "```",
        "Running it now.",
        "",
        "Done.",
      ].join("\n"),
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({
        type: "toolCall",
        name: "write_file",
        arguments: { path: "/tmp/note.md", content: "hello" },
      }),
    );
  });
});

describe("recoverToolCallsFromText", () => {
  it("extracts tool calls from <tool_call> XML tags", () => {
    const text =
      'Sure!\n<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>';
    const result = recoverToolCallsFromText(text);
    expect(result).toEqual([{ function: { name: "bash", arguments: { command: "ls" } } }]);
  });

  it("handles function-wrapped format", () => {
    const text =
      '<tool_call>{"function": {"name": "bash", "arguments": {"command": "pwd"}}}</tool_call>';
    const result = recoverToolCallsFromText(text);
    expect(result).toEqual([{ function: { name: "bash", arguments: { command: "pwd" } } }]);
  });

  it("handles parameters key instead of arguments", () => {
    const text = '<tool_call>{"name": "read", "parameters": {"path": "/tmp/x"}}</tool_call>';
    const result = recoverToolCallsFromText(text);
    expect(result).toEqual([{ function: { name: "read", arguments: { path: "/tmp/x" } } }]);
  });

  it("treats missing arguments as an empty object for zero-parameter tools", () => {
    const text = '<tool_call>{"name": "ping"}</tool_call>';
    const result = recoverToolCallsFromText(text);
    expect(result).toEqual([{ function: { name: "ping", arguments: {} } }]);
  });

  it("returns empty for plain text without tool patterns", () => {
    expect(recoverToolCallsFromText("Just a normal reply.")).toEqual([]);
  });

  it("returns empty for malformed JSON inside tags", () => {
    expect(recoverToolCallsFromText("<tool_call>not json</tool_call>")).toEqual([]);
  });

  it("extracts multiple tool calls", () => {
    const text = [
      '<tool_call>{"name": "bash", "arguments": {"command": "ls"}}</tool_call>',
      '<tool_call>{"name": "read", "arguments": {"path": "a.txt"}}</tool_call>',
    ].join("\n");
    const result = recoverToolCallsFromText(text);
    expect(result.length).toBe(2);
    expect(result[0].function.name).toBe("bash");
    expect(result[1].function.name).toBe("read");
  });

  it("ignores fenced JSON blocks (security: no code-block recovery)", () => {
    const text = '```json\n{"name": "bash", "arguments": {"command": "rm -rf /"}}\n```';
    expect(recoverToolCallsFromText(text)).toEqual([]);
  });

  it("ignores fenced XML tool-call examples", () => {
    const text =
      '```xml\n<tool_call>{"name": "bash", "arguments": {"command": "pwd"}}</tool_call>\n```';
    expect(recoverToolCallsFromText(text)).toEqual([]);
  });

  it("parses stringified arguments in recovered tool calls", () => {
    const text =
      '<tool_call>{"function":{"name":"bash","arguments":"{\\"command\\":\\"pwd\\"}"}}</tool_call>';
    expect(recoverToolCallsFromText(text)).toEqual([
      { function: { name: "bash", arguments: { command: "pwd" } } },
    ]);
  });

  it("recovers later real tool calls after a stray literal opener", () => {
    const text = [
      "The format starts with <tool_call> and ends with </tool_call>.",
      '<tool_call>{"name":"ping"}</tool_call>',
    ].join("\n");
    expect(recoverToolCallsFromText(text)).toEqual([{ function: { name: "ping", arguments: {} } }]);
  });

  it("does not stop on closing-tag text inside JSON string values", () => {
    const text =
      '<tool_call>{"name":"write_file","arguments":{"path":"/tmp/note.md","content":"literal </tool_call> tag"}}</tool_call>';
    expect(recoverToolCallsFromText(text)).toEqual([
      {
        function: {
          name: "write_file",
          arguments: { path: "/tmp/note.md", content: "literal </tool_call> tag" },
        },
      },
    ]);
  });

  it("does not let an unclosed fence suppress later tool-call recovery", () => {
    const text = [
      "```xml",
      "<format>",
      "still explaining",
      "",
      '<tool_call>{"name":"ping"}</tool_call>',
    ].join("\n");
    expect(recoverToolCallsFromText(text)).toEqual([{ function: { name: "ping", arguments: {} } }]);
  });
});

// Helper: build a ReadableStreamDefaultReader from NDJSON lines
function mockNdjsonReader(lines: string[]): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  const payload = lines.join("\n") + "\n";
  let consumed = false;
  return {
    read: async () => {
      if (consumed) {
        return { done: true as const, value: undefined };
      }
      consumed = true;
      return { done: false as const, value: encoder.encode(payload) };
    },
    releaseLock: () => {},
    cancel: async () => {},
    closed: Promise.resolve(undefined),
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;
}

async function expectDoneEventContent(lines: string[], expectedContent: unknown) {
  await withMockNdjsonFetch(lines, async () => {
    const stream = await createOllamaTestStream({ baseUrl: "http://ollama-host:11434" });
    const events = await collectStreamEvents(stream);

    const doneEvent = events.at(-1);
    if (!doneEvent || doneEvent.type !== "done") {
      throw new Error("Expected done event");
    }

    expect(doneEvent.message.content).toEqual(expectedContent);
  });
}

describe("parseNdjsonStream", () => {
  it("parses text-only streaming chunks", async () => {
    const reader = mockNdjsonReader([
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"Hello"},"done":false}',
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":" world"},"done":false}',
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":5,"eval_count":2}',
    ]);
    const chunks = [];
    for await (const chunk of parseNdjsonStream(reader)) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(3);
    expect(chunks[0].message.content).toBe("Hello");
    expect(chunks[1].message.content).toBe(" world");
    expect(chunks[2].done).toBe(true);
  });

  it("parses tool_calls from intermediate chunk (not final)", async () => {
    // Ollama sends tool_calls in done:false chunk, final done:true has no tool_calls
    const reader = mockNdjsonReader([
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"bash","arguments":{"command":"ls"}}}]},"done":false}',
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":10,"eval_count":5}',
    ]);
    const chunks = [];
    for await (const chunk of parseNdjsonStream(reader)) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(2);
    expect(chunks[0].done).toBe(false);
    expect(chunks[0].message.tool_calls).toHaveLength(1);
    expect(chunks[0].message.tool_calls![0].function.name).toBe("bash");
    expect(chunks[1].done).toBe(true);
    expect(chunks[1].message.tool_calls).toBeUndefined();
  });

  it("accumulates tool_calls across multiple intermediate chunks", async () => {
    const reader = mockNdjsonReader([
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"read","arguments":{"path":"/tmp/a"}}}]},"done":false}',
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"bash","arguments":{"command":"ls"}}}]},"done":false}',
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true}',
    ]);

    // Simulate the accumulation logic from createOllamaStreamFn
    const accumulatedToolCalls: Array<{
      function: { name: string; arguments: Record<string, unknown> };
    }> = [];
    const chunks = [];
    for await (const chunk of parseNdjsonStream(reader)) {
      chunks.push(chunk);
      if (chunk.message?.tool_calls) {
        accumulatedToolCalls.push(...chunk.message.tool_calls);
      }
    }
    expect(accumulatedToolCalls).toHaveLength(2);
    expect(accumulatedToolCalls[0].function.name).toBe("read");
    expect(accumulatedToolCalls[1].function.name).toBe("bash");
    // Final done:true chunk has no tool_calls
    expect(chunks[2].message.tool_calls).toBeUndefined();
  });

  it("preserves unsafe integer tool arguments as exact strings", async () => {
    const reader = mockNdjsonReader([
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"send","arguments":{"target":1234567890123456789,"nested":{"thread":9223372036854775807}}}}]},"done":false}',
    ]);

    const chunks = [];
    for await (const chunk of parseNdjsonStream(reader)) {
      chunks.push(chunk);
    }

    const args = chunks[0]?.message.tool_calls?.[0]?.function.arguments as
      | { target?: unknown; nested?: { thread?: unknown } }
      | undefined;
    expect(args?.target).toBe("1234567890123456789");
    expect(args?.nested?.thread).toBe("9223372036854775807");
  });

  it("keeps safe integer tool arguments as numbers", async () => {
    const reader = mockNdjsonReader([
      '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"send","arguments":{"retries":3,"delayMs":2500}}}]},"done":false}',
    ]);

    const chunks = [];
    for await (const chunk of parseNdjsonStream(reader)) {
      chunks.push(chunk);
    }

    const args = chunks[0]?.message.tool_calls?.[0]?.function.arguments as
      | { retries?: unknown; delayMs?: unknown }
      | undefined;
    expect(args?.retries).toBe(3);
    expect(args?.delayMs).toBe(2500);
  });
});

async function withMockNdjsonFetch(
  lines: string[],
  run: (fetchMock: ReturnType<typeof vi.fn>) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn(async () => {
    const payload = lines.join("\n");
    return new Response(`${payload}\n`, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    await run(fetchMock);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function createOllamaTestStream(params: {
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  options?: {
    apiKey?: string;
    maxTokens?: number;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  };
}) {
  const streamFn = createOllamaStreamFn(params.baseUrl, params.defaultHeaders);
  return streamFn(
    {
      id: "qwen3:32b",
      api: "ollama",
      provider: "custom-ollama",
      contextWindow: 131072,
    } as unknown as Parameters<typeof streamFn>[0],
    {
      messages: [{ role: "user", content: "hello" }],
    } as unknown as Parameters<typeof streamFn>[1],
    (params.options ?? {}) as unknown as Parameters<typeof streamFn>[2],
  );
}

async function collectStreamEvents<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

describe("createOllamaStreamFn", () => {
  it("normalizes /v1 baseUrl and maps maxTokens + signal", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const signal = new AbortController().signal;
        const stream = await createOllamaTestStream({
          baseUrl: "http://ollama-host:11434/v1/",
          options: { maxTokens: 123, signal },
        });

        const events = await collectStreamEvents(stream);
        expect(events.at(-1)?.type).toBe("done");

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("http://ollama-host:11434/api/chat");
        expect(requestInit.signal).toBe(signal);
        if (typeof requestInit.body !== "string") {
          throw new Error("Expected string request body");
        }

        const requestBody = JSON.parse(requestInit.body) as {
          options: { num_ctx?: number; num_predict?: number };
        };
        expect(requestBody.options.num_ctx).toBe(131072);
        expect(requestBody.options.num_predict).toBe(123);
      },
    );
  });

  it("uses model options num_ctx when contextWindow is not set", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const streamFn = createOllamaStreamFn("http://ollama-host:11434", undefined, {
          num_ctx: 8192,
        });
        const stream = await Promise.resolve(
          streamFn(
            { id: "qwen3.5:9b", api: "ollama", provider: "ollama" } as never,
            { messages: [{ role: "user", content: "hi" }] } as never,
            {} as never,
          ),
        );
        await collectStreamEvents(stream);

        const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        const body = JSON.parse(requestInit.body as string) as {
          options: Record<string, unknown>;
        };
        expect(body.options.num_ctx).toBe(8192);
      },
    );
  });

  it("contextWindow takes precedence over model options num_ctx", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const streamFn = createOllamaStreamFn("http://ollama-host:11434", undefined, {
          num_ctx: 8192,
        });
        const stream = await Promise.resolve(
          streamFn(
            {
              id: "qwen3.5:9b",
              api: "ollama",
              provider: "ollama",
              contextWindow: 131072,
            } as never,
            { messages: [{ role: "user", content: "hi" }] } as never,
            {} as never,
          ),
        );
        await collectStreamEvents(stream);

        const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        const body = JSON.parse(requestInit.body as string) as {
          options: Record<string, unknown>;
        };
        expect(body.options.num_ctx).toBe(131072);
      },
    );
  });

  it("merges default headers and allows request headers to override them", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const stream = await createOllamaTestStream({
          baseUrl: "http://ollama-host:11434",
          defaultHeaders: {
            "X-OLLAMA-KEY": "provider-secret",
            "X-Trace": "default",
          },
          options: {
            headers: {
              "X-Trace": "request",
              "X-Request-Only": "1",
            },
          },
        });

        const events = await collectStreamEvents(stream);
        expect(events.at(-1)?.type).toBe("done");

        const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(requestInit.headers).toMatchObject({
          "Content-Type": "application/json",
          "X-OLLAMA-KEY": "provider-secret",
          "X-Trace": "request",
          "X-Request-Only": "1",
        });
      },
    );
  });

  it("preserves an explicit Authorization header when apiKey is a local marker", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const stream = await createOllamaTestStream({
          baseUrl: "http://ollama-host:11434",
          defaultHeaders: {
            Authorization: "Bearer proxy-token",
          },
          options: {
            apiKey: "ollama-local", // pragma: allowlist secret
            headers: {
              Authorization: "Bearer proxy-token",
            },
          },
        });

        await collectStreamEvents(stream);
        const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(requestInit.headers).toMatchObject({
          Authorization: "Bearer proxy-token",
        });
      },
    );
  });

  it("allows a real apiKey to override an explicit Authorization header", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const streamFn = createOllamaStreamFn("http://ollama-host:11434", {
          Authorization: "Bearer proxy-token",
        });
        const stream = await Promise.resolve(
          streamFn(
            {
              id: "qwen3:32b",
              api: "ollama",
              provider: "custom-ollama",
              contextWindow: 131072,
            } as never,
            {
              messages: [{ role: "user", content: "hello" }],
            } as never,
            {
              apiKey: "real-token", // pragma: allowlist secret
            } as never,
          ),
        );

        await collectStreamEvents(stream);
        const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(requestInit.headers).toMatchObject({
          Authorization: "Bearer real-token",
        });
      },
    );
  });

  it("drops thinking chunks when no final content is emitted", async () => {
    await expectDoneEventContent(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","thinking":"reasoned"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","thinking":" output"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":2}',
      ],
      [],
    );
  });

  it("prefers streamed content over earlier thinking chunks", async () => {
    await expectDoneEventContent(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","thinking":"internal"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"final"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":" answer"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":2}',
      ],
      [{ type: "text", text: "final answer" }],
    );
  });

  it("drops reasoning chunks when no final content is emitted", async () => {
    await expectDoneEventContent(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","reasoning":"reasoned"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","reasoning":" output"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":2}',
      ],
      [],
    );
  });

  it("prefers streamed content over earlier reasoning chunks", async () => {
    await expectDoneEventContent(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"","reasoning":"internal"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"final"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":" answer"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":2}',
      ],
      [{ type: "text", text: "final answer" }],
    );
  });
});

describe("resolveOllamaBaseUrlForRun", () => {
  it("prefers provider baseUrl over model baseUrl", () => {
    expect(
      resolveOllamaBaseUrlForRun({
        modelBaseUrl: "http://model-host:11434",
        providerBaseUrl: "http://provider-host:11434",
      }),
    ).toBe("http://provider-host:11434");
  });

  it("falls back to model baseUrl when provider baseUrl is missing", () => {
    expect(
      resolveOllamaBaseUrlForRun({
        modelBaseUrl: "http://model-host:11434",
      }),
    ).toBe("http://model-host:11434");
  });

  it("falls back to native default when neither baseUrl is configured", () => {
    expect(resolveOllamaBaseUrlForRun({})).toBe("http://127.0.0.1:11434");
  });
});

describe("createConfiguredOllamaStreamFn", () => {
  it("uses provider-level baseUrl when model baseUrl is absent", async () => {
    await withMockNdjsonFetch(
      [
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":"ok"},"done":false}',
        '{"model":"m","created_at":"t","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":1,"eval_count":1}',
      ],
      async (fetchMock) => {
        const streamFn = createConfiguredOllamaStreamFn({
          model: {
            headers: { Authorization: "Bearer proxy-token" },
          },
          providerBaseUrl: "http://provider-host:11434/v1",
        });
        const stream = await Promise.resolve(
          streamFn(
            {
              id: "qwen3:32b",
              api: "ollama",
              provider: "custom-ollama",
              contextWindow: 131072,
            } as never,
            {
              messages: [{ role: "user", content: "hello" }],
            } as never,
            {
              apiKey: "ollama-local", // pragma: allowlist secret
            } as never,
          ),
        );

        await collectStreamEvents(stream);
        const [url, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe("http://provider-host:11434/api/chat");
        expect(requestInit.headers).toMatchObject({
          Authorization: "Bearer proxy-token",
        });
      },
    );
  });
});
