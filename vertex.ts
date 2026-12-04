// Native Vertex Gemini through Portkey's passthrough route. Adapted from
// yangwudong/magpie-portkey-vertex (MIT), trimmed to the Gemini path this
// provider needs. The gateway drops the leading /v1 and sends the rest to the
// saved Vertex provider's regional host, so the request keeps Vertex's own
// generateContent shape: thought signatures and streamed thought summaries
// survive instead of being translated by the gateway's OpenAI route.
import { createVertex } from "@ai-sdk/google-vertex/edge";
import {
  jsonSchema,
  streamText,
  type AssistantContent,
  type FinishReason,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from "ai";
import {
  calculateCost,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

const VERTEX_OPTIONS = "vertex";
const PLACEHOLDER_KEY = "portkey-gateway";
// The SDK authenticates to Google on its own unless it is in express mode.
// A placeholder key keeps that from happening, and the fetch below removes
// the header it sends. Nothing but Portkey's headers leave this machine.
const DROPPED_HEADERS = new Set(["x-goog-api-key", "authorization"]);

export interface VertexConfig {
  project: string;
  location: string;
}

export interface VertexStreamConfig {
  baseUrl: string;
  vertex: VertexConfig | undefined;
  headers: Record<string, string>;
}

interface StreamBlockState {
  contentIndex: number;
  partialJson?: string;
  ended: boolean;
}

// Vertex's own path after the gateway's /v1: the gateway supplies the region
// host from the saved provider, and Google refuses a path whose location does
// not match that host.
export function vertexBaseUrl(gateway: string, project: string, location: string): string {
  return `${gateway.replace(/\/+$/, "")}/v1beta1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google`;
}

// The gateway lists a model as `@provider/id`, but Vertex's own path takes the
// bare id: the route header names the provider.
function vertexModelId(id: string): string {
  return id.replace(/^@[^/]+\//, "");
}

function stringHeaders(headers: Record<string, string | null> | undefined): Record<string, string> {
  if (!headers) return {};
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== null) kept[key] = value;
  }
  return kept;
}

// Gemini signs a part with base64 bytes and validates it when the turn is
// replayed. A signature from another place would make Vertex refuse the turn.
function isThoughtSignature(signature: string | undefined): signature is string {
  return !!signature && signature.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(signature);
}

function geminiSigned(signature: string | undefined, own: boolean) {
  return own && isThoughtSignature(signature)
    ? { providerOptions: { [VERTEX_OPTIONS]: { thoughtSignature: signature } } }
    : {};
}

function signatureOf(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  for (const key of [VERTEX_OPTIONS, "googleVertex", "google"]) {
    const signature = ((metadata as Record<string, unknown>)[key] as { thoughtSignature?: unknown } | undefined)?.thoughtSignature;
    if (typeof signature === "string" && signature) return signature;
  }
  return undefined;
}

function convertUserContent(content: string | Array<TextContent | ImageContent>): ModelMessage["content"] {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return { type: "text" as const, text: part.text };
    return { type: "file" as const, data: part.data, mediaType: part.mimeType };
  });
}

function convertToolResultContent(message: ToolResultMessage) {
  const text = message.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const images = message.content.filter((part): part is ImageContent => part.type === "image");

  if (images.length === 0) {
    return message.isError
      ? ({ type: "error-text", value: text || "Tool execution failed" } as const)
      : ({ type: "text", value: text } as const);
  }

  return {
    type: "content" as const,
    value: [
      ...(text ? [{ type: "text" as const, text: message.isError ? `Error: ${text}` : text }] : []),
      ...images.map((image) => ({
        type: "file" as const,
        data: { type: "data" as const, data: image.data },
        mediaType: image.mimeType,
      })),
    ],
  };
}

function convertAssistant(message: AssistantMessage, own: boolean): AssistantContent {
  const content: AssistantContent = [];
  for (const block of message.content) {
    if (block.type === "text") {
      const signature = geminiSigned(block.textSignature, own);
      // Gemini can sign an empty part and needs it back.
      if (block.text || "providerOptions" in signature) content.push({ type: "text", text: block.text, ...signature });
    } else if (block.type === "thinking") {
      if (own) {
        const signature = geminiSigned(block.thinkingSignature, own);
        if (block.thinking || "providerOptions" in signature) {
          content.push({ type: "reasoning", text: block.thinking, ...signature });
        }
      } else if (block.thinking) {
        // Another model's reasoning is context, not this model's own thought.
        content.push({ type: "text", text: block.thinking });
      }
    } else if (block.type === "toolCall") {
      content.push({
        type: "tool-call",
        toolCallId: block.id,
        toolName: block.name,
        input: block.arguments,
        ...geminiSigned(block.thoughtSignature, own),
      });
    }
  }
  return content;
}

function convertMessages(messages: Message[], model: Model<Api>): ModelMessage[] {
  const converted: ModelMessage[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      converted.push({ role: "user", content: convertUserContent(message.content) as never });
      continue;
    }

    if (message.role === "assistant") {
      const own = message.provider === model.provider && message.model === model.id;
      const content = convertAssistant(message, own);
      if (content.length > 0) converted.push({ role: "assistant", content: content as never });
      continue;
    }

    if (message.role === "toolResult") {
      converted.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          output: convertToolResultContent(message),
        }],
      });
    }
  }

  return converted;
}

function convertTools(tools: Tool[] | undefined): ToolSet | undefined {
  if (!tools || tools.length === 0) return undefined;

  const converted: ToolSet = {};
  for (const tool of tools) {
    converted[tool.name] = {
      description: tool.description,
      inputSchema: jsonSchema(tool.parameters as never),
    };
  }
  return converted;
}

type VertexReasoning = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
const THINKING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

// Gemini 3 and later take a thinking level, 2.5 takes a token budget; the SDK
// picks from the model id. Asked-for thinking is shown as summaries, so the
// first token can arrive while the model still reasons.
function vertexReasoning(model: Model<Api>, level: SimpleStreamOptions["reasoning"]): {
  reasoning?: VertexReasoning;
  providerOptions?: { [VERTEX_OPTIONS]: { thinkingConfig: { includeThoughts: boolean } } };
} {
  if (!model.reasoning) return {};
  const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
  if (level && mapped === null) return { reasoning: "none" };
  const asked = typeof mapped === "string" ? mapped : level;
  // "max" is not a Gemini level; xhigh is the closest one it has.
  const effort = asked === "max" ? "xhigh" : asked;
  if (!effort || effort === "off" || !THINKING_LEVELS.has(effort)) return { reasoning: "none" };
  return {
    reasoning: effort as VertexReasoning,
    providerOptions: { [VERTEX_OPTIONS]: { thinkingConfig: { includeThoughts: true } } },
  };
}

function mapFinishReason(reason: FinishReason): StopReason {
  switch (reason) {
    case "tool-calls":
      return "toolUse";
    case "length":
      return "length";
    case "stop":
      return "stop";
    // A safety block or a malformed answer must never look like a complete one.
    default:
      return "error";
  }
}

function updateUsage(output: AssistantMessage, usage: LanguageModelUsage, model: Model<Api>): void {
  const cacheRead = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  const input =
    usage.inputTokenDetails.noCacheTokens ??
    Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite);

  output.usage.input = input;
  // Output includes thinking tokens, as pi counts them.
  output.usage.output = usage.outputTokens ?? 0;
  output.usage.reasoning = usage.outputTokenDetails.reasoningTokens ?? 0;
  output.usage.cacheRead = cacheRead;
  output.usage.cacheWrite = cacheWrite;
  output.usage.totalTokens = input + output.usage.output + cacheRead + cacheWrite;
  calculateCost(model, output.usage);
}

function parseToolInput(input: unknown): ToolCall["arguments"] {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input || "{}") : input ?? {};
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as ToolCall["arguments"];
  }
  throw new Error("Vertex returned tool arguments that are not a JSON object");
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    const apiError = error as Error & { responseBody?: unknown; statusCode?: number };
    const responseBody =
      typeof apiError.responseBody === "string"
        ? apiError.responseBody
        : apiError.responseBody === undefined
          ? undefined
          : JSON.stringify(apiError.responseBody);
    return [
      apiError.message || "API request failed",
      apiError.statusCode ? `(HTTP ${apiError.statusCode})` : undefined,
      responseBody,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function streamVertex(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  configured: VertexStreamConfig,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  void (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    const textBlocks = new Map<string, StreamBlockState>();
    const reasoningBlocks = new Map<string, StreamBlockState>();
    const toolBlocks = new Map<string, StreamBlockState>();

    // A signature stays with the block it came on; a later delta without one
    // does not take it away.
    const signText = (block: TextContent, metadata: unknown) => {
      const signature = signatureOf(metadata);
      if (signature) block.textSignature = signature;
    };
    const signThinking = (block: ThinkingContent, metadata: unknown) => {
      const signature = signatureOf(metadata);
      if (signature) block.thinkingSignature = signature;
    };

    const ensureTextBlock = (id: string, metadata?: unknown): StreamBlockState => {
      const existing = textBlocks.get(id);
      if (existing) return existing;
      const block: TextContent = { type: "text", text: "" };
      signText(block, metadata);
      const state = { contentIndex: output.content.length, ended: false };
      output.content.push(block);
      textBlocks.set(id, state);
      stream.push({ type: "text_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    const ensureReasoningBlock = (id: string, metadata?: unknown): StreamBlockState => {
      const existing = reasoningBlocks.get(id);
      if (existing) return existing;
      const block: ThinkingContent = { type: "thinking", thinking: "" };
      signThinking(block, metadata);
      const state = { contentIndex: output.content.length, ended: false };
      output.content.push(block);
      reasoningBlocks.set(id, state);
      stream.push({ type: "thinking_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    const ensureToolBlock = (id: string, name: string, metadata?: unknown): StreamBlockState => {
      const existing = toolBlocks.get(id);
      if (existing) return existing;
      const block: ToolCall = { type: "toolCall", id, name, arguments: {} };
      const signature = signatureOf(metadata);
      if (signature) block.thoughtSignature = signature;
      const state = { contentIndex: output.content.length, partialJson: "", ended: false };
      output.content.push(block);
      toolBlocks.set(id, state);
      stream.push({ type: "toolcall_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    try {
      const portkeyApiKey = options?.apiKey;
      if (!portkeyApiKey) throw new Error("The configured Portkey API key environment variable is not set");
      const { project, location } = configured.vertex ?? {};
      if (!project || !location) {
        throw new Error("Portkey Vertex: set vertex.project and vertex.location in the gateway config");
      }

      const send = options?.fetch ?? globalThis.fetch;
      const signal = options?.timeoutMs
        ? AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs)])
        : options?.signal;
      const headers = {
        ...configured.headers,
        ...stringHeaders(options?.headers),
        ...stringHeaders(model.headers),
        "x-portkey-api-key": portkeyApiKey,
      };

      const fetchThroughPortkey = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const sent = new Headers(init?.headers);
        for (const name of DROPPED_HEADERS) sent.delete(name);
        let request = { ...init, headers: sent };
        if (options?.onPayload && typeof request.body === "string") {
          const payload: unknown = JSON.parse(request.body);
          const replacement = await options.onPayload(payload, model);
          request = { ...request, body: JSON.stringify(replacement ?? payload) };
        }
        const response = await send(url, request);
        await options?.onResponse?.({
          status: response.status,
          headers: Object.fromEntries(response.headers),
        }, model);
        return response;
      };

      const vertex = createVertex({
        apiKey: PLACEHOLDER_KEY,
        baseURL: vertexBaseUrl(configured.baseUrl, project, location),
        headers,
        fetch: fetchThroughPortkey,
      });
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const thinking = vertexReasoning(model, options?.reasoning);
      const result = streamText({
        model: vertex(vertexModelId(model.id)),
        instructions: systemPrompt ? { role: "system", content: systemPrompt } : undefined,
        messages: convertMessages(context.messages, model),
        tools: convertTools(getCurrentTools(context.messages)),
        maxOutputTokens: options?.maxTokens ?? model.maxTokens,
        reasoning: thinking.reasoning,
        providerOptions: thinking.providerOptions,
        temperature: options?.temperature,
        toolChoice: options?.toolChoice,
        headers: Object.fromEntries(Object.entries(options?.headers ?? {}).filter((entry): entry is [string, string] => entry[1] !== null)),
        includeRawChunks: !!options?.onProviderStreamEvent,
        abortSignal: signal,
        maxRetries: 0,
        // The host renders finalized errors; suppress the SDK's stack dump.
        onError: () => {},
      });

      stream.push({ type: "start", partial: output });

      let finished = false;
      let finishReason: FinishReason | undefined;
      let rawFinishReason: string | undefined;
      for await (const part of result.stream) {
        if (part.type === "raw" && options?.onProviderStreamEvent) {
          try { await options.onProviderStreamEvent(part.rawValue, model); } catch {}
        }
        switch (part.type) {
          case "text-start":
            ensureTextBlock(part.id, part.providerMetadata);
            break;
          case "text-delta": {
            const state = ensureTextBlock(part.id, part.providerMetadata);
            const block = output.content[state.contentIndex];
            if (block.type !== "text") break;
            signText(block, part.providerMetadata);
            if (!part.text) break;
            block.text += part.text;
            stream.push({ type: "text_delta", contentIndex: state.contentIndex, delta: part.text, partial: output });
            break;
          }
          case "text-end": {
            const state = ensureTextBlock(part.id, part.providerMetadata);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type === "text") {
              signText(block, part.providerMetadata);
              stream.push({ type: "text_end", contentIndex: state.contentIndex, content: block.text, partial: output });
            }
            break;
          }
          case "reasoning-start":
            ensureReasoningBlock(part.id, part.providerMetadata);
            break;
          case "reasoning-delta": {
            const state = ensureReasoningBlock(part.id, part.providerMetadata);
            const block = output.content[state.contentIndex];
            if (block.type !== "thinking") break;
            signThinking(block, part.providerMetadata);
            if (!part.text) break;
            block.thinking += part.text;
            stream.push({ type: "thinking_delta", contentIndex: state.contentIndex, delta: part.text, partial: output });
            break;
          }
          case "reasoning-end": {
            const state = ensureReasoningBlock(part.id, part.providerMetadata);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type === "thinking") {
              signThinking(block, part.providerMetadata);
              stream.push({ type: "thinking_end", contentIndex: state.contentIndex, content: block.thinking, partial: output });
            }
            break;
          }
          case "tool-input-start":
            ensureToolBlock(part.id, part.toolName, part.providerMetadata);
            break;
          case "tool-input-delta": {
            const state = toolBlocks.get(part.id);
            if (!state) break;
            state.partialJson = (state.partialJson || "") + part.delta;
            const block = output.content[state.contentIndex];
            if (block.type !== "toolCall") break;
            try {
              block.arguments = JSON.parse(state.partialJson);
            } catch {
              // Keep the last complete arguments while JSON is still streaming.
            }
            stream.push({ type: "toolcall_delta", contentIndex: state.contentIndex, delta: part.delta, partial: output });
            break;
          }
          case "tool-call": {
            // Calls Gemini ran itself (search, code execution) are not pi's to run.
            if (part.providerExecuted) break;
            const state = ensureToolBlock(part.toolCallId, part.toolName, part.providerMetadata);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type !== "toolCall") break;
            block.arguments = parseToolInput(part.input);
            const signature = signatureOf(part.providerMetadata);
            if (signature) block.thoughtSignature = signature;
            delete state.partialJson;
            stream.push({ type: "toolcall_end", contentIndex: state.contentIndex, toolCall: block as ToolCall, partial: output });
            break;
          }
          case "finish":
            finished = true;
            finishReason = part.finishReason;
            rawFinishReason = part.rawFinishReason;
            output.stopReason = mapFinishReason(part.finishReason);
            updateUsage(output, part.totalUsage, model);
            break;
          case "abort":
            throw new Error(part.reason || "Request was aborted");
          case "error":
            throw part.error;
          default:
            break;
        }
      }

      if (options?.signal?.aborted) throw new Error("Request was aborted");
      if (!finished) throw new Error("Portkey stream ended before completion");
      if ([...textBlocks.values(), ...reasoningBlocks.values(), ...toolBlocks.values()].some((block) => !block.ended)) {
        throw new Error("Portkey stream ended with an incomplete content block");
      }
      if (output.stopReason === "error") {
        throw new Error(`Vertex stopped the response: ${rawFinishReason ?? finishReason ?? "unknown reason"}`);
      }

      stream.push({
        type: "done",
        reason: output.stopReason as "stop" | "length" | "toolUse",
        message: output,
      });
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = formatError(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}

export function createVertexStream(configured: VertexStreamConfig) {
  return (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => streamVertex(model, context, options, configured);
}
