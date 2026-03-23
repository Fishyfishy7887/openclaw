import { randomUUID } from "node:crypto";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type {
  AssistantMessage,
  StopReason,
  TextContent,
  ToolCall,
  Tool,
} from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { validateJsonSchemaValue } from "../plugins/schema-validator.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import { OLLAMA_DEFAULT_BASE_URL } from "./ollama-defaults.js";
import {
  buildAssistantMessage as buildStreamAssistantMessage,
  buildStreamErrorAssistantMessage,
  buildUsageWithNoCost,
} from "./stream-message-shared.js";

const log = createSubsystemLogger("ollama-stream");

export const OLLAMA_NATIVE_BASE_URL = OLLAMA_DEFAULT_BASE_URL;

export function resolveOllamaBaseUrlForRun(params: {
  modelBaseUrl?: string;
  providerBaseUrl?: string;
}): string {
  const providerBaseUrl = params.providerBaseUrl?.trim();
  if (providerBaseUrl) {
    return providerBaseUrl;
  }
  const modelBaseUrl = params.modelBaseUrl?.trim();
  if (modelBaseUrl) {
    return modelBaseUrl;
  }
  return OLLAMA_NATIVE_BASE_URL;
}

// ── Ollama /api/chat request types ──────────────────────────────────────────

interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  stream: boolean;
  tools?: OllamaTool[];
  options?: Record<string, unknown>;
}

interface OllamaChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[];
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
}

interface OllamaTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OllamaToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

type AllowedRecoveredToolDefinition = {
  name: string;
  parameters?: Record<string, unknown>;
};

const MAX_SAFE_INTEGER_ABS_STR = String(Number.MAX_SAFE_INTEGER);
const TOOL_CALL_OPEN_TAG = "<tool_call>";
const TOOL_CALL_CLOSE_TAG = "</tool_call>";

type TextRange = { start: number; end: number };
type RecoveredToolCallMatch = TextRange & { toolCall: OllamaToolCall };

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function parseJsonNumberToken(
  input: string,
  start: number,
): { token: string; end: number; isInteger: boolean } | null {
  let idx = start;
  if (input[idx] === "-") {
    idx += 1;
  }
  if (idx >= input.length) {
    return null;
  }

  if (input[idx] === "0") {
    idx += 1;
  } else if (isAsciiDigit(input[idx]) && input[idx] !== "0") {
    while (isAsciiDigit(input[idx])) {
      idx += 1;
    }
  } else {
    return null;
  }

  let isInteger = true;
  if (input[idx] === ".") {
    isInteger = false;
    idx += 1;
    if (!isAsciiDigit(input[idx])) {
      return null;
    }
    while (isAsciiDigit(input[idx])) {
      idx += 1;
    }
  }

  if (input[idx] === "e" || input[idx] === "E") {
    isInteger = false;
    idx += 1;
    if (input[idx] === "+" || input[idx] === "-") {
      idx += 1;
    }
    if (!isAsciiDigit(input[idx])) {
      return null;
    }
    while (isAsciiDigit(input[idx])) {
      idx += 1;
    }
  }

  return {
    token: input.slice(start, idx),
    end: idx,
    isInteger,
  };
}

function isUnsafeIntegerLiteral(token: string): boolean {
  const digits = token[0] === "-" ? token.slice(1) : token;
  if (digits.length < MAX_SAFE_INTEGER_ABS_STR.length) {
    return false;
  }
  if (digits.length > MAX_SAFE_INTEGER_ABS_STR.length) {
    return true;
  }
  return digits > MAX_SAFE_INTEGER_ABS_STR;
}

function quoteUnsafeIntegerLiterals(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let idx = 0;

  while (idx < input.length) {
    const ch = input[idx] ?? "";
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      idx += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      idx += 1;
      continue;
    }

    if (ch === "-" || isAsciiDigit(ch)) {
      const parsed = parseJsonNumberToken(input, idx);
      if (parsed) {
        if (parsed.isInteger && isUnsafeIntegerLiteral(parsed.token)) {
          out += `"${parsed.token}"`;
        } else {
          out += parsed.token;
        }
        idx = parsed.end;
        continue;
      }
    }

    out += ch;
    idx += 1;
  }

  return out;
}

function parseJsonPreservingUnsafeIntegers(input: string): unknown {
  return JSON.parse(quoteUnsafeIntegerLiterals(input)) as unknown;
}

// ── Ollama /api/chat response types ─────────────────────────────────────────

interface OllamaChatResponse {
  model: string;
  created_at: string;
  message: {
    role: "assistant";
    content: string;
    thinking?: string;
    reasoning?: string;
    tool_calls?: OllamaToolCall[];
  };
  done: boolean;
  done_reason?: string;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

// ── Message conversion ──────────────────────────────────────────────────────

type InputContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return (content as InputContentPart[])
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function extractOllamaImages(content: unknown): string[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return (content as InputContentPart[])
    .filter((part): part is { type: "image"; data: string } => part.type === "image")
    .map((part) => part.data);
}

function extractToolCalls(content: unknown): OllamaToolCall[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const parts = content as InputContentPart[];
  const result: OllamaToolCall[] = [];
  for (const part of parts) {
    if (part.type === "toolCall") {
      result.push({ function: { name: part.name, arguments: part.arguments } });
    } else if (part.type === "tool_use") {
      result.push({ function: { name: part.name, arguments: part.input } });
    }
  }
  return result;
}

export function convertToOllamaMessages(
  messages: Array<{ role: string; content: unknown }>,
  system?: string,
): OllamaChatMessage[] {
  const result: OllamaChatMessage[] = [];

  if (system) {
    result.push({ role: "system", content: system });
  }

  for (const msg of messages) {
    const { role } = msg;

    if (role === "user") {
      const text = extractTextContent(msg.content);
      const images = extractOllamaImages(msg.content);
      result.push({
        role: "user",
        content: text,
        ...(images.length > 0 ? { images } : {}),
      });
    } else if (role === "assistant") {
      const text = extractTextContent(msg.content);
      const toolCalls = extractToolCalls(msg.content);
      result.push({
        role: "assistant",
        content: text,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (role === "tool" || role === "toolResult") {
      // SDK uses "toolResult" (camelCase) for tool result messages.
      // Ollama API expects "tool" role with tool_name per the native spec.
      const text = extractTextContent(msg.content);
      const toolName =
        typeof (msg as { toolName?: unknown }).toolName === "string"
          ? (msg as { toolName?: string }).toolName
          : undefined;
      result.push({
        role: "tool",
        content: text,
        ...(toolName ? { tool_name: toolName } : {}),
      });
    }
  }

  return result;
}

// ── Tool extraction ─────────────────────────────────────────────────────────

function extractOllamaTools(tools: Tool[] | undefined): OllamaTool[] {
  if (!tools || !Array.isArray(tools)) {
    return [];
  }
  const result: OllamaTool[] = [];
  for (const tool of tools) {
    if (typeof tool.name !== "string" || !tool.name) {
      continue;
    }
    result.push({
      type: "function",
      function: {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: (tool.parameters ?? {}) as Record<string, unknown>,
      },
    });
  }
  return result;
}

// ── Response conversion ─────────────────────────────────────────────────────

/**
 * Recover structured tool calls from `<tool_call>…</tool_call>` tags in text.
 *
 * Some smaller local models (e.g. Qwen3.5-9B) understand tool definitions but
 * emit the call as text instead of a proper `tool_calls` array.  We only match
 * the explicit `<tool_call>` tag pattern to minimise false-positive risk;
 * generic fenced code blocks are intentionally ignored.
 */
export function recoverToolCallsFromText(text: string): OllamaToolCall[] {
  return recoverToolCallMatchesFromText(text).map((match) => match.toolCall);
}

function recoverToolCallMatchesFromText(text: string): RecoveredToolCallMatch[] {
  const recovered: RecoveredToolCallMatch[] = [];
  const fencedRanges = findMarkdownFenceRanges(text);
  let fencedRangeIndex = 0;
  let searchStart = 0;

  while (searchStart < text.length) {
    while (
      fencedRangeIndex < fencedRanges.length &&
      searchStart >= fencedRanges[fencedRangeIndex].end
    ) {
      fencedRangeIndex += 1;
    }
    if (
      fencedRangeIndex < fencedRanges.length &&
      searchStart >= fencedRanges[fencedRangeIndex].start
    ) {
      searchStart = fencedRanges[fencedRangeIndex].end;
      continue;
    }

    const openIndex = text.indexOf(TOOL_CALL_OPEN_TAG, searchStart);
    if (openIndex === -1) {
      break;
    }

    while (
      fencedRangeIndex < fencedRanges.length &&
      openIndex >= fencedRanges[fencedRangeIndex].end
    ) {
      fencedRangeIndex += 1;
    }
    if (
      fencedRangeIndex < fencedRanges.length &&
      openIndex >= fencedRanges[fencedRangeIndex].start
    ) {
      searchStart = fencedRanges[fencedRangeIndex].end;
      continue;
    }

    const payloadStart = openIndex + TOOL_CALL_OPEN_TAG.length;
    const closeIndex = findToolCallCloseTag(text, payloadStart);
    if (closeIndex === -1) {
      searchStart = payloadStart;
      continue;
    }

    const parsed = tryParseToolCallJson(text.slice(payloadStart, closeIndex));
    if (parsed) {
      recovered.push({
        start: openIndex,
        end: closeIndex + TOOL_CALL_CLOSE_TAG.length,
        toolCall: parsed,
      });
      searchStart = closeIndex + TOOL_CALL_CLOSE_TAG.length;
      continue;
    }

    // A stray literal opener can appear in explanations before a real tool call.
    // Resume after the opener so later valid nested/opening tags still get scanned.
    searchStart = payloadStart;
  }

  return recovered;
}

function findMarkdownFenceRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const backtickStart = text.indexOf("```", cursor);
    const tildeStart = text.indexOf("~~~", cursor);
    const candidates = [backtickStart, tildeStart].filter((index) => index !== -1);
    if (candidates.length === 0) {
      break;
    }

    const start = Math.min(...candidates);
    const fence = text.startsWith("~~~", start) ? "~~~" : "```";
    const endFence = text.indexOf(fence, start + fence.length);
    if (endFence === -1) {
      break;
    }
    const end = endFence + fence.length;
    ranges.push({ start, end });
    cursor = end;
  }

  return ranges;
}

function findToolCallCloseTag(text: string, start: number): number {
  let inString = false;
  let escaped = false;

  for (let idx = start; idx < text.length; idx += 1) {
    const ch = text[idx] ?? "";
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (text.startsWith(TOOL_CALL_CLOSE_TAG, idx)) {
      return idx;
    }
  }

  return -1;
}

function tryParseToolCallJson(raw: string): OllamaToolCall | null {
  try {
    const parsed = parseJsonPreservingUnsafeIntegers(raw.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const obj = parsed as Record<string, unknown>;
    const name = obj.name ?? (obj.function as Record<string, unknown> | undefined)?.name;
    const args =
      obj.arguments ??
      obj.parameters ??
      (obj.function as Record<string, unknown> | undefined)?.arguments;
    const normalizedArgs = normalizeRecoveredToolArguments(args);
    if (typeof name === "string" && name && normalizedArgs) {
      return { function: { name, arguments: normalizedArgs } };
    }
  } catch {
    // Not valid JSON – skip.
  }
  return null;
}

/** Strip `<tool_call>…</tool_call>` blocks from text after recovery. */
function normalizeRecoveredToolArguments(args: unknown): Record<string, unknown> | null {
  if (args == null) {
    return {};
  }

  if (typeof args === "string") {
    try {
      const parsed = parseJsonPreservingUnsafeIntegers(args.trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    return null;
  }

  if (args && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }

  return null;
}

/** Strip recovered `<tool_call>...</tool_call>` blocks from text after recovery. */
function stripRecoveredToolCallRanges(
  text: string,
  recoveredMatches: RecoveredToolCallMatch[],
): string {
  let visibleText = "";
  let cursor = 0;

  for (const match of recoveredMatches) {
    visibleText += text.slice(cursor, match.start);
    cursor = match.end;
  }
  visibleText += text.slice(cursor);

  return visibleText.replace(/\n{3,}/g, "\n\n").trim();
}

function filterRecoveredToolCallMatches(
  recoveredMatches: RecoveredToolCallMatch[],
  allowedTools: AllowedRecoveredToolDefinition[] | undefined,
): RecoveredToolCallMatch[] {
  if (!allowedTools || allowedTools.length === 0) {
    return [];
  }

  const allowedByName = new Map<string, AllowedRecoveredToolDefinition>();
  for (const tool of allowedTools) {
    if (typeof tool.name === "string" && tool.name) {
      allowedByName.set(tool.name, tool);
    }
  }

  const accepted: RecoveredToolCallMatch[] = [];
  for (const match of recoveredMatches) {
    const toolDef = allowedByName.get(match.toolCall.function.name);
    if (!toolDef) {
      log.warn(`Rejected recovered tool call for disabled tool "${match.toolCall.function.name}"`);
      continue;
    }

    const schema = toolDef.parameters;
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      accepted.push(match);
      continue;
    }

    try {
      const validation = validateJsonSchemaValue({
        schema,
        cacheKey: `ollama-recovered-tool:${toolDef.name}`,
        value: match.toolCall.function.arguments,
      });
      if (!validation.ok) {
        log.warn(
          `Rejected recovered tool call "${toolDef.name}" due to schema mismatch: ${validation.errors.map((error) => error.text).join("; ")}`,
        );
        continue;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      log.warn(
        `Rejected recovered tool call "${toolDef.name}" because its schema could not be validated: ${errorMessage}`,
      );
      continue;
    }

    accepted.push(match);
  }

  return accepted;
}

export function buildAssistantMessage(
  response: OllamaChatResponse,
  modelInfo: { api: string; provider: string; id: string },
  options?: { allowedRecoveredTools?: AllowedRecoveredToolDefinition[] },
): AssistantMessage {
  const content: (TextContent | ToolCall)[] = [];

  // Native Ollama reasoning fields are internal model output. The reply text
  // must come from `content`; reasoning visibility is controlled elsewhere.
  const text = response.message.content || "";

  let toolCalls = response.message.tool_calls;
  let didRecover = false;

  // Fallback: recover tool calls from <tool_call> tags when the model
  // produced no native tool_calls.  Only the explicit XML-tag pattern is
  // matched to reduce false-positive risk (see security review).
  if ((!toolCalls || toolCalls.length === 0) && text) {
    const recoveredMatches = recoverToolCallMatchesFromText(text);
    const acceptedRecoveredMatches = filterRecoveredToolCallMatches(
      recoveredMatches,
      options?.allowedRecoveredTools,
    );
    if (acceptedRecoveredMatches.length > 0) {
      toolCalls = acceptedRecoveredMatches.map((match) => match.toolCall);
      didRecover = true;
      log.info(
        `Recovered ${acceptedRecoveredMatches.length} tool call(s) from text output for model ${modelInfo.id}`,
      );
      const visibleText = stripRecoveredToolCallRanges(text, acceptedRecoveredMatches);
      if (visibleText) {
        content.push({ type: "text", text: visibleText });
      }
    }
  }

  // When tool calls were recovered from text, strip the recovered markup so it
  // does not pollute conversation history on subsequent turns.
  if (!didRecover && text) {
    content.push({ type: "text", text });
  }

  if (toolCalls && toolCalls.length > 0) {
    for (const tc of toolCalls) {
      content.push({
        type: "toolCall",
        id: `ollama_call_${randomUUID()}`,
        name: tc.function.name,
        arguments: tc.function.arguments,
      });
    }
  }

  const hasToolCalls = toolCalls && toolCalls.length > 0;
  const stopReason: StopReason = hasToolCalls ? "toolUse" : "stop";

  return buildStreamAssistantMessage({
    model: modelInfo,
    content,
    stopReason,
    usage: buildUsageWithNoCost({
      input: response.prompt_eval_count ?? 0,
      output: response.eval_count ?? 0,
    }),
  });
}

// ── NDJSON streaming parser ─────────────────────────────────────────────────

export async function* parseNdjsonStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<OllamaChatResponse> {
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        yield parseJsonPreservingUnsafeIntegers(trimmed) as OllamaChatResponse;
      } catch {
        log.warn(`Skipping malformed NDJSON line: ${trimmed.slice(0, 120)}`);
      }
    }
  }

  if (buffer.trim()) {
    try {
      yield parseJsonPreservingUnsafeIntegers(buffer.trim()) as OllamaChatResponse;
    } catch {
      log.warn(`Skipping malformed trailing data: ${buffer.trim().slice(0, 120)}`);
    }
  }
}

// ── Main StreamFn factory ───────────────────────────────────────────────────

function resolveOllamaChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const normalizedBase = trimmed.replace(/\/v1$/i, "");
  const apiBase = normalizedBase || OLLAMA_NATIVE_BASE_URL;
  return `${apiBase}/api/chat`;
}

function resolveOllamaModelHeaders(model: {
  headers?: unknown;
}): Record<string, string> | undefined {
  if (!model.headers || typeof model.headers !== "object" || Array.isArray(model.headers)) {
    return undefined;
  }
  return model.headers as Record<string, string>;
}

export function createOllamaStreamFn(
  baseUrl: string,
  defaultHeaders?: Record<string, string>,
  modelOptions?: Record<string, unknown>,
): StreamFn {
  const chatUrl = resolveOllamaChatUrl(baseUrl);

  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();

    const run = async () => {
      try {
        const ollamaMessages = convertToOllamaMessages(
          context.messages ?? [],
          context.systemPrompt,
        );

        const ollamaTools = extractOllamaTools(context.tools);

        const userNumCtx =
          modelOptions &&
          typeof modelOptions.num_ctx === "number" &&
          Number.isFinite(modelOptions.num_ctx)
            ? modelOptions.num_ctx
            : undefined;
        const ollamaOptions: Record<string, unknown> = {
          ...modelOptions,
          num_ctx: model.contextWindow ?? userNumCtx ?? 65536,
        };
        if (typeof options?.temperature === "number") {
          ollamaOptions.temperature = options.temperature;
        }
        if (typeof options?.maxTokens === "number") {
          ollamaOptions.num_predict = options.maxTokens;
        }

        const body: OllamaChatRequest = {
          model: model.id,
          messages: ollamaMessages,
          stream: true,
          ...(ollamaTools.length > 0 ? { tools: ollamaTools } : {}),
          options: ollamaOptions,
        };

        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...defaultHeaders,
          ...options?.headers,
        };
        if (
          options?.apiKey &&
          (!headers.Authorization || !isNonSecretApiKeyMarker(options.apiKey))
        ) {
          headers.Authorization = `Bearer ${options.apiKey}`;
        }

        const response = await fetch(chatUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: options?.signal,
        });

        if (!response.ok) {
          const errorText = await response.text().catch(() => "unknown error");
          throw new Error(`Ollama API error ${response.status}: ${errorText}`);
        }

        if (!response.body) {
          throw new Error("Ollama API returned empty response body");
        }

        const reader = response.body.getReader();
        let accumulatedContent = "";
        const accumulatedToolCalls: OllamaToolCall[] = [];
        let finalResponse: OllamaChatResponse | undefined;

        for await (const chunk of parseNdjsonStream(reader)) {
          if (chunk.message?.content) {
            accumulatedContent += chunk.message.content;
          }

          // Ollama sends tool_calls in intermediate (done:false) chunks,
          // NOT in the final done:true chunk. Collect from all chunks.
          if (chunk.message?.tool_calls) {
            accumulatedToolCalls.push(...chunk.message.tool_calls);
          }

          if (chunk.done) {
            finalResponse = chunk;
            break;
          }
        }

        if (!finalResponse) {
          throw new Error("Ollama API stream ended without a final response");
        }

        finalResponse.message.content = accumulatedContent;
        if (accumulatedToolCalls.length > 0) {
          finalResponse.message.tool_calls = accumulatedToolCalls;
        }

        const assistantMessage = buildAssistantMessage(
          finalResponse,
          {
            api: model.api,
            provider: model.provider,
            id: model.id,
          },
          {
            allowedRecoveredTools: ollamaTools.map((tool) => tool.function),
          },
        );

        const reason: Extract<StopReason, "stop" | "length" | "toolUse"> =
          assistantMessage.stopReason === "toolUse" ? "toolUse" : "stop";

        stream.push({
          type: "done",
          reason,
          message: assistantMessage,
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({
          type: "error",
          reason: "error",
          error: buildStreamErrorAssistantMessage({
            model,
            errorMessage,
          }),
        });
      } finally {
        stream.end();
      }
    };

    queueMicrotask(() => void run());
    return stream;
  };
}

export function createConfiguredOllamaStreamFn(params: {
  model: { baseUrl?: string; headers?: unknown; options?: Record<string, unknown> };
  providerBaseUrl?: string;
}): StreamFn {
  const modelBaseUrl = typeof params.model.baseUrl === "string" ? params.model.baseUrl : undefined;
  return createOllamaStreamFn(
    resolveOllamaBaseUrlForRun({
      modelBaseUrl,
      providerBaseUrl: params.providerBaseUrl,
    }),
    resolveOllamaModelHeaders(params.model),
    params.model.options,
  );
}
