import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createModelDispatcher } from "../src/model-routing/dispatcher.mjs";
import { resolveScenePolicy } from "../src/model-routing/policy.mjs";
import {
  DEEPSEEK_FLASH_CONTEXT_TOKENS,
  DEEPSEEK_FLASH_MAX_OUTPUT_TOKENS,
  TEXT_PRIMARY_MODEL,
  TEXT_PRIMARY_REGISTRY_VERSION,
  TOKENIZER_SOURCE,
} from "../src/model-routing/registry.mjs";
import { countTextTokens } from "../src/model-routing/tokenizer.mjs";
import { DEEPSEEK_INPUT_TOKEN_BASIS } from "../engines/video-edit/packages/base/model-router/deepseek-window.mjs";

const HASH = "a".repeat(64);

function envelope(content = "完整回答", overrides = {}) {
  return {
    id: "request-identity-1",
    model: "deepseek-flash",
    choices: [{
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content },
    }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 0 },
    },
    ...overrides,
  };
}

test("official tokenizer is pinned and returns a real token count", async () => {
  const count = await countTextTokens("Hello! 你好，WorkLoom");
  assert.ok(Number.isSafeInteger(count));
  assert.ok(count > 0);
  assert.ok(count < 100);
});

test("scene policy makes thinking explicit and keeps generation/review on one model", () => {
  const deterministic = resolveScenePolicy("format.transform");
  const generation = resolveScenePolicy("text.adapt");
  const finalReview = resolveScenePolicy("quality.final");
  const translation = resolveScenePolicy("translation.localize");
  assert.equal(deterministic.thinking.type, "disabled");
  assert.equal(generation.thinking.type, "enabled");
  assert.equal(generation.thinking.effort, "high");
  assert.equal(finalReview.thinking.effort, "high");
  assert.equal(translation.thinking.effort, "low");
  assert.equal(generation.generationReviewGroup, finalReview.generationReviewGroup);
  assert.equal(finalReview.sameModelAs, "text.adapt");
});

test("deterministic scene sends explicit disabled thinking, JSON mode, and maximum legal output", async () => {
  const requests = [];
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    maxRetries: 0,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return new Response(JSON.stringify(envelope('{"ok":true}')), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const result = await dispatcher.completeTask({
    scene: "format.transform",
    messages: [{ role: "user", content: "完整来源" }],
  });
  assert.deepEqual(result.value, { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].thinking.type, "disabled");
  assert.equal("reasoning_effort" in requests[0], false);
  assert.deepEqual(requests[0].response_format, { type: "json_object" });
  assert.equal(requests[0].max_tokens, DEEPSEEK_FLASH_MAX_OUTPUT_TOKENS);
  assert.equal(result.receipt.registry.requestedModel, "deepseek-flash");
  assert.equal(result.receipt.registry.returnedModel, "deepseek-flash");
  assert.equal(result.receipt.requestHash.length, 64);
});

test("complex generation enables high thinking and ignores sampling knobs", async () => {
  let request;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return new Response(JSON.stringify(envelope('{"title":"完整标题","body":"完整正文"}', {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 150,
          total_tokens: 250,
          completion_tokens_details: { reasoning_tokens: 100 },
        },
      })), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const result = await dispatcher.completeTask({
    scene: "content.draft",
    messages: [{ role: "user", content: "完整任务和事实" }],
  });
  assert.equal(request.thinking.type, "enabled");
  assert.equal(request.reasoning_effort, "high");
  assert.equal("temperature" in request, false);
  assert.equal("presence_penalty" in request, false);
  assert.equal("frequency_penalty" in request, false);
  assert.equal(result.usage.reasoningTokens, 100);
  assert.equal(result.receipt.policy.scene, "content.draft");
});

test("input token count reduces output ceiling without truncating input", async () => {
  const contextTokens = 10_000;
  let request;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    contextTokens,
    maxOutputTokens: 20_000,
    fetchImpl: async (_url, init) => {
      request = JSON.parse(init.body);
      return new Response(JSON.stringify(envelope("完整回答")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const input = "中文上下文".repeat(500);
  const result = await dispatcher.completeTask({
    scene: "geo.answer.synthesize",
    messages: [{ role: "user", content: input }],
  });
  assert.equal(request.messages[0].content, input);
  assert.equal(request.max_tokens, contextTokens - result.receipt.budget.inputTokens);
  assert.ok(request.max_tokens > 0);
  assert.ok(request.max_tokens < 20_000);
});

test("measures and sends the same frozen system, source, history and tool schema", async () => {
  const messages = [
    { role: "system", content: "完整任务要求，返回 JSON" },
    { role: "assistant", content: "先前工作和来源" },
    { role: "user", content: "原始证据：" + "逐条核对".repeat(1_200) },
  ];
  const tools = [{ type: "function", function: { name: "lookup", parameters: {
    type: "object", properties: { claim: { type: "string", description: "原文" } },
  } } }];
  const original = structuredClone({ messages, tools });
  let wire;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only", baseUrl: "https://api.deepseek.com", contextTokens: 14_000,
    fetchImpl: async (_url, init) => {
      wire = init.body;
      return new Response(JSON.stringify(envelope('{"ok":true}')));
    },
  });
  const planning = dispatcher.prepareTask({ scene: "text.adapt", messages, tools });
  messages[2].content += "不得出现的修改";
  tools[0].function.parameters.properties.claim.description = "不得出现的修改";
  const prepared = await planning;
  messages.pop();
  tools.pop();
  const result = await prepared.execute();
  assert.deepEqual(JSON.parse(wire).messages, original.messages);
  assert.deepEqual(JSON.parse(wire).tools, original.tools);
  assert.equal(JSON.parse(wire).max_tokens, 14_000 - prepared.budget.inputTokens);
  assert.equal(result.receipt.wireSha256, createHash("sha256").update(wire).digest("hex"));
});

test("transport body interruption keeps usage unknown and does not retry", async () => {
  let calls = 0;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only", baseUrl: "https://api.deepseek.com", maxRetries: 2,
    fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error("stream ended without usage")); },
      }));
    },
  });
  await assert.rejects(dispatcher.completeTask({
    scene: "text.adapt", messages: [{ role: "user", content: "完整资料" }],
  }), (error) => error.code === "MODEL_RESPONSE_UNKNOWN" && error.unknown === true
    && error.retryable === false && /^[a-f0-9]{64}$/u.test(error.wireSha256));
  assert.equal(calls, 1);
});

test("wrong model and truncated output fail closed while preserving usage evidence", async () => {
  for (const [payload, code] of [
    [envelope("完整回答", { model: "kimi-k2.6" }), "MODEL_IDENTITY_CHANGED"],
    [envelope("截断", {
      choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "截断" } }],
    }), "MODEL_OUTPUT_TRUNCATED"],
  ]) {
    const dispatcher = createModelDispatcher({
      apiKey: "test-only",
      baseUrl: "https://api.deepseek.com",
      fetchImpl: async () => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    });
    await assert.rejects(
      dispatcher.completeTask({
        scene: "geo.answer.synthesize",
        messages: [{ role: "user", content: "完整输入" }],
      }),
      (error) => {
        assert.equal(error.code, code);
        if (code === "MODEL_OUTPUT_TRUNCATED") {
          assert.equal(error.metering.inputTokens, 100);
          assert.equal(error.usageReceipt.providerRequestId, "request-identity-1");
          assert.equal(error.finishReason, "length");
          assert.equal(error.unknown, false);
        } else {
          assert.equal(error.unknown, true);
          assert.equal(error.metering, undefined);
          assert.equal(error.providerRequestId, "request-identity-1");
          assert.match(error.responseHash, /^[a-f0-9]{64}$/u);
        }
        return true;
      },
    );
  }
});

test("non-thinking policy rejects hidden reasoning tokens", async () => {
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    fetchImpl: async () => new Response(JSON.stringify(envelope('{"ok":true}', {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    })), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  await assert.rejects(
    dispatcher.completeTask({
      scene: "format.transform",
      messages: [{ role: "user", content: "完整输入" }],
    }),
    (error) => error.code === "MODEL_THINKING_POLICY_VIOLATION",
  );
});

test("non-thinking policy rejects hidden reasoning content even when usage omits the count", async () => {
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    fetchImpl: async () => new Response(JSON.stringify(envelope('{"ok":true}', {
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: '{"ok":true}', reasoning_content: "hidden" },
      }],
    })), { status: 200 }),
  });
  await assert.rejects(
    dispatcher.completeTask({
      scene: "format.transform",
      messages: [{ role: "user", content: "完整输入" }],
    }),
    (error) => error.code === "MODEL_THINKING_POLICY_VIOLATION" && error.unknown === true,
  );
});

test("HTTP 500 fails closed without a duplicate paid request", async () => {
  let calls = 0;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    maxRetries: 1,
    fetchImpl: async () => {
      calls += 1;
      return new Response('{"error":"upstream"}', { status: 500 });
    },
  });
  await assert.rejects(
    dispatcher.completeTask({
      scene: "geo.answer.synthesize",
      messages: [{ role: "user", content: "完整输入" }],
    }),
    (error) => {
      assert.equal(error.code, "MODEL_HTTP_500");
      assert.equal(error.unknown, true);
      assert.equal(error.attempts.length, 1);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("HTTP 429 retries the same model/mode once and records the first attempt", async () => {
  let calls = 0;
  const requests = [];
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    maxRetries: 1,
    fetchImpl: async (_url, init) => {
      calls += 1;
      requests.push(JSON.parse(init.body));
      if (calls === 1) return new Response('{"error":"rate limited"}', { status: 429 });
      return new Response(JSON.stringify(envelope("完整回答")), { status: 200 });
    },
  });
  const result = await dispatcher.completeTask({
    scene: "geo.answer.synthesize",
    messages: [{ role: "user", content: "完整输入" }],
  });
  assert.equal(calls, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].httpStatus, 429);
  assert.equal(result.receipt.attempts.length, 1);
});

test("full-window scheduler serializes quality-critical calls", async () => {
  let active = 0;
  let maximumActive = 0;
  const dispatcher = createModelDispatcher({
    apiKey: "test-only",
    baseUrl: "https://api.deepseek.com",
    fetchImpl: async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return new Response(JSON.stringify(envelope("完整回答")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await Promise.all([
    dispatcher.completeTask({
      scene: "geo.answer.synthesize",
      messages: [{ role: "user", content: "任务一" }],
    }),
    dispatcher.completeTask({
      scene: "geo.answer.synthesize",
      messages: [{ role: "user", content: "任务二" }],
    }),
  ]);
  assert.equal(maximumActive, 1);
});

test("registry facts remain the documented model window and 1214 release", () => {
  assert.equal(DEEPSEEK_FLASH_CONTEXT_TOKENS, 1_048_576);
  assert.equal(DEEPSEEK_FLASH_MAX_OUTPUT_TOKENS, 393_216);
  assert.equal(TEXT_PRIMARY_MODEL.officialModelId, "deepseek-flash");
  assert.equal(TEXT_PRIMARY_MODEL.release, "DeepSeek-V4.1-Flash-1214");
  assert.equal(TEXT_PRIMARY_REGISTRY_VERSION, "2026-12-14.1");
  assert.equal(TOKENIZER_SOURCE,
    "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/resolve/1589ebaad349c28fa53ee02584ff0b48c1728522/tokenizer.json");
  assert.equal(DEEPSEEK_INPUT_TOKEN_BASIS, "deepseek-v4.1-1214-public-prompt-plus-host-margin/v1");
  assert.equal(HASH.length, 64);
});
