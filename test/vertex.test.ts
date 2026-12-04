import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext, type Api, type AssistantMessage, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createVertexStream, vertexBaseUrl } from "../vertex.ts";

// Vertex's streamGenerateContent?alt=sse replies, as Google sends them.
type Chunk = Record<string, unknown>;
const usage = {
  promptTokenCount: 11,
  candidatesTokenCount: 7,
  thoughtsTokenCount: 2,
  cachedContentTokenCount: 3,
  totalTokenCount: 20,
};
const part = (part: Record<string, unknown>, finishReason?: string): Chunk => ({
  candidates: [{
    content: { role: "model", parts: [part] },
    ...(finishReason ? { finishReason } : {}),
  }],
  ...(finishReason ? { usageMetadata: usage } : {}),
  modelVersion: "gemini-4-neon",
  responseId: "resp-1",
});
const textChunks = (): Chunk[] => [
  part({ text: "Hel" }),
  part({ text: "lo", thoughtSignature: "dGV4dA==" }, "STOP"),
];

function wireResponse(chunks: Chunk[]): Response {
  const data = Buffer.from(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join(""));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < data.length; i += 7) controller.enqueue(data.subarray(i, i + 7));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

const model: Model<Api> = {
  id: "@dsvertex/gemini-4-neon",
  name: "Test",
  provider: "portkey-aws",
  api: "portkey-aws-ai-sdk",
  baseUrl: "https://gateway.example/v1",
  reasoning: true,
  input: ["text", "image"],
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
  contextWindow: 1_048_576,
  maxTokens: 65_536,
  cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  headers: { "x-portkey-provider": "@dsvertex", "x-portkey-debug": "false" },
};
const context: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  tools: [{ name: "lookup", description: "Look up a value", parameters: { type: "object", properties: { q: { type: "string" } } } }],
};
const config = {
  vertex: { project: "my-proj", location: "global" },
  headers: { "x-portkey-debug": "false" },
};
const STREAM_URL =
  "https://gateway.example/v1/v1beta1/projects/my-proj/locations/global/publishers/google/models/gemini-4-neon:streamGenerateContent?alt=sse";

async function ask(chunks = textChunks(), ctx = context, options?: SimpleStreamOptions) {
  const captured: { url?: string; init?: RequestInit; body?: any } = {};
  const stream = createVertexStream(config)(model, normalizeContext(ctx), {
    apiKey: "test-key",
    reasoning: "high",
    temperature: 0.2,
    ...options,
    fetch: async (url, init) => {
      captured.url = String(url);
      captured.init = init;
      captured.body = JSON.parse(init?.body as string);
      return wireResponse(chunks);
    },
  });
  const seen = [];
  for await (const event of stream) seen.push(structuredClone(event));
  return { captured, seen, message: await stream.result() };
}

test("Vertex request: passthrough path, Portkey-only headers, thinking and usage", async () => {
  const { captured: c, seen, message } = await ask();
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.equal(c.url, STREAM_URL);
  const headers = new Headers(c.init?.headers);
  assert.equal(headers.get("x-portkey-api-key"), "test-key");
  assert.equal(headers.get("x-portkey-provider"), "@dsvertex");
  assert.equal(headers.get("x-portkey-debug"), "false");
  // Neither the Portkey key nor a Google token goes where Google could read it.
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-goog-api-key"), null);
  assert.deepEqual(c.body.systemInstruction, { parts: [{ text: "You are helpful." }] });
  assert.deepEqual(c.body.contents, [{ role: "user", parts: [{ text: "Hello" }] }]);
  assert.equal(c.body.tools[0].functionDeclarations[0].name, "lookup");
  assert.deepEqual(c.body.generationConfig.thinkingConfig, { thinkingLevel: "high", includeThoughts: true });
  assert.equal(c.body.generationConfig.maxOutputTokens, 65_536);
  assert.equal(c.body.generationConfig.temperature, 0.2);
  assert.deepEqual(message.content, [{ type: "text", text: "Hello", textSignature: "dGV4dA==" }]);
  assert.deepEqual(seen.map((e) => e.type), ["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
  assert.deepEqual({ ...message.usage, cost: undefined }, {
    input: 8, output: 9, reasoning: 2, cacheRead: 3, cacheWrite: 0, totalTokens: 20, cost: undefined,
  });
  assert.ok(Math.abs(message.usage.cost.total - (8 * 3 + 9 * 15 + 3 * 0.15) / 1_000_000) < 1e-12);
});

test("request headers preserve the model route and account key regardless of case", async () => {
  const { captured, message } = await ask(textChunks(), context, {
    headers: {
      "X-Portkey-Provider": "@wrong-route",
      "X-Portkey-Api-Key": "wrong-key",
      "X-Portkey-Debug": null,
      Authorization: "Bearer wrong-token",
    },
  });
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  const headers = new Headers(captured.init?.headers);
  assert.equal(headers.get("x-portkey-provider"), "@dsvertex");
  assert.equal(headers.get("x-portkey-api-key"), "test-key");
  assert.equal(headers.get("x-portkey-debug"), "false");
  assert.equal(headers.get("authorization"), null);
});

test("Neon uses its lowest supported effort by default and clamps max to xhigh", async () => {
  const defaultEffort = await ask(textChunks(), context, { reasoning: undefined });
  assert.deepEqual(defaultEffort.captured.body.generationConfig.thinkingConfig, { thinkingLevel: "low" });
  const maxEffort = await ask(textChunks(), context, { reasoning: "max" });
  assert.deepEqual(maxEffort.captured.body.generationConfig.thinkingConfig, { thinkingLevel: "xhigh", includeThoughts: true });
});

test("thought and text signatures survive streaming and replay to the same model", async () => {
  const chunks = [
    part({ text: "Think", thought: true, thoughtSignature: "dGhpbms=" }),
    part({ text: "Answer", thoughtSignature: "dGV4dA==" }, "STOP"),
  ];
  const { message } = await ask(chunks);
  assert.deepEqual(message.content, [
    { type: "thinking", thinking: "Think", thinkingSignature: "dGhpbms=" },
    { type: "text", text: "Answer", textSignature: "dGV4dA==" },
  ]);

  const replay = await ask(textChunks(), {
    ...context,
    messages: [
      ...context.messages,
      message,
      { role: "user", content: "Continue", timestamp: 1 },
    ],
  });
  assert.deepEqual(replay.captured.body.contents[1], {
    role: "model",
    parts: [
      { text: "Think", thought: true, thoughtSignature: "dGhpbms=" },
      { text: "Answer", thoughtSignature: "dGV4dA==" },
    ],
  });
});

test("a tool call keeps its signature and replays it on the function call", async () => {
  const chunks = [
    part({ functionCall: { name: "lookup", args: { q: "x" } }, thoughtSignature: "Y2FsbA==" }, "STOP"),
  ];
  const { message } = await ask(chunks);
  assert.equal(message.stopReason, "toolUse", message.errorMessage ?? "");
  const call = message.content[0];
  assert.equal(call?.type, "toolCall");
  const callId = call?.type === "toolCall" ? call.id : "";
  assert.deepEqual(message.content, [{
    type: "toolCall", id: callId,
    name: "lookup", arguments: { q: "x" }, thoughtSignature: "Y2FsbA==",
  }]);

  const replay = await ask(textChunks(), {
    ...context,
    messages: [
      ...context.messages,
      message,
      {
        role: "toolResult", toolCallId: callId, toolName: "lookup",
        content: [{ type: "text", text: "x" }], isError: false, timestamp: 1,
      },
      { role: "user", content: "Continue", timestamp: 2 },
    ],
  });
  assert.deepEqual(replay.captured.body.contents[1].parts[0], {
    functionCall: { name: "lookup", args: { q: "x" } }, thoughtSignature: "Y2FsbA==",
  });
});

test("another model's turn becomes text and loses its signatures", async () => {
  const foreign: AssistantMessage = {
    role: "assistant", provider: "somewhere-else", model: "other-model", api: "portkey-aws-ai-sdk",
    content: [
      { type: "thinking", thinking: "Their thought", thinkingSignature: "dGhlaXI=" },
      { type: "text", text: "Their answer", textSignature: "dGhlaXJ0ZXh0" },
    ],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 0,
  };
  const replay = await ask(textChunks(), {
    ...context,
    messages: [...context.messages, foreign, { role: "user", content: "Continue", timestamp: 1 }],
  });
  assert.deepEqual(replay.captured.body.contents[1], {
    role: "model",
    parts: [{ text: "Their thought" }, { text: "Their answer" }],
  });
});

test("the Vertex base URL keeps the gateway's /v1 and adds Vertex's version", () => {
  assert.equal(
    vertexBaseUrl("https://api.portkey.ai/v1/", "p", "global"),
    "https://api.portkey.ai/v1/v1beta1/projects/p/locations/global/publishers/google",
  );
});

test("a missing project or location is refused before a request", async () => {
  const stream = createVertexStream({ ...config, vertex: undefined })(model, normalizeContext(context), {
    apiKey: "test-key",
    fetch: async () => { throw new Error("must not send"); },
  });
  const message = await stream.result();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /vertex\.project and vertex\.location/);
});
