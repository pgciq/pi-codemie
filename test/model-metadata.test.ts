// Model metadata: limits, reasoning detection, per-token rates, conversion of a
// CodeMie llm_models entry, protocol routing and the seed list.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  convertLlmModel,
  detectLimits,
  isReasoningModel,
  isValidRate,
  rate,
  routeModels,
  seedModels,
} from "../extensions/codemie.ts";

describe("detectLimits", () => {
  const cases: [string, number, number][] = [
    ["claude-sonnet-4-6", 200000, 64000],
    ["gemini-3.1-pro", 1048576, 65536],
    ["gpt-4.1-mini", 1048576, 32768],
    ["gpt-5.5-2026-04-24", 1050000, 128000],
    ["gpt-5.6-luna-2026-07-09", 1050000, 128000],
    ["gpt-5-5-preview", 1050000, 128000],
    ["gpt-5-6-sol", 1050000, 128000],
    ["gpt-5-2025-08-07", 400000, 128000],
    ["gpt-5.4-2026-03-05", 400000, 128000],
    ["o1", 200000, 100000],
    ["o1-preview", 200000, 100000],
    ["o3-mini", 200000, 100000],
    ["o4-mini-2025-04-16", 200000, 100000],
    ["qwen.qwen3-coder-30b-a3b-v1", 262144, 131072],
    ["moonshotai.kimi-k2.5", 262144, 131072],
    ["kimi-k2", 262144, 131072],
    ["deepseek-v4-pro", 65536, 65536],
    ["llama-4", 128000, 4096],
    ["o2-mini", 128000, 4096],
  ];
  for (const [id, contextWindow, maxTokens] of cases) {
    test(`${id} -> ${contextWindow}/${maxTokens}`, () => {
      assert.deepEqual(detectLimits(id), { contextWindow, maxTokens });
    });
  }
});

describe("isReasoningModel", () => {
  for (const id of ["claude-haiku-4-5", "gemini-3-flash", "gpt-5-mini", "o1", "o3-mini", "o4-mini", "deepseek-v4", "moonshotai.kimi", "kimi-k2"]) {
    test(`${id} reasons`, () => assert.equal(isReasoningModel(id), true));
  }
  for (const id of ["gpt-4.1", "qwen.qwen3", "o1x", "o2-mini", "llama-4"]) {
    test(`${id} does not reason`, () => assert.equal(isReasoningModel(id), false));
  }
});

describe("isValidRate and rate", () => {
  test("isValidRate accepts finite non-negative numbers only", () => {
    assert.equal(isValidRate(0), true);
    assert.equal(isValidRate(1.5), true);
    assert.equal(isValidRate(-1), false);
    assert.equal(isValidRate(Number.NaN), false);
    assert.equal(isValidRate(Number.POSITIVE_INFINITY), false);
    assert.equal(isValidRate("1"), false);
    assert.equal(isValidRate(undefined), false);
  });

  test("rate converts per-token to per-million", () => {
    assert.ok(Math.abs(rate(3e-6) - 3) < 1e-9);
    assert.ok(Math.abs(rate(1.5e-5) - 15) < 1e-9);
    assert.equal(rate(0), 0);
  });

  test("rate returns 0 for invalid input and overflow", () => {
    assert.equal(rate(-1e-6), 0);
    assert.equal(rate(Number.NaN), 0);
    assert.equal(rate(Number.POSITIVE_INFINITY), 0);
    assert.equal(rate(undefined), 0);
    assert.equal(rate(1e308), 0);
  });
});

describe("convertLlmModel", () => {
  test("id falls back from deployment_name to base_name to label", () => {
    assert.equal(convertLlmModel({ deployment_name: "d", base_name: "b", label: "L" }).id, "d");
    const fromBase = convertLlmModel({ base_name: "b", label: "Label" });
    assert.equal(fromBase.id, "b");
    assert.equal(fromBase.name, "Label");
    const fromLabel = convertLlmModel({ label: "only-label" });
    assert.equal(fromLabel.id, "only-label");
    assert.equal(fromLabel.name, "only-label");
  });

  test("name defaults to the id", () => {
    assert.equal(convertLlmModel({ deployment_name: "gpt-4.1" }).name, "gpt-4.1");
  });

  test("costs convert to per-million and limits come from the id", () => {
    const model = convertLlmModel({
      deployment_name: "gpt-4.1",
      cost: {
        input: 2e-6,
        output: 8e-6,
        cache_read_input_token_cost: 5e-7,
        cache_creation_input_token_cost: -1,
      },
    });
    assert.ok(Math.abs(model.cost.input - 2) < 1e-9);
    assert.ok(Math.abs(model.cost.output - 8) < 1e-9);
    assert.ok(Math.abs(model.cost.cacheRead - 0.5) < 1e-9);
    assert.equal(model.cost.cacheWrite, 0);
    assert.equal(model.contextWindow, 1048576);
    assert.equal(model.maxTokens, 32768);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
  });

  test("missing cost gives zero rates", () => {
    assert.deepEqual(convertLlmModel({ deployment_name: "x" }).cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  for (const id of ["gpt-5-2-2025-12-11", "gpt-5.2-x", "gpt-5-1-codex-2025-11-13", "gpt-5.1-codex", "gpt-5-3-codex", "gpt-5.3-codex", "gpt-5-4-x", "gpt-5.4-2026-03-05", "gpt-5-5-x", "gpt-5.5-2026-04-24", "gpt-5-6-x", "gpt-5.6-sol-2026-07-09"]) {
    test(`${id} uses the Responses API`, () => {
      assert.equal(convertLlmModel({ deployment_name: id }).api, "openai-responses");
    });
  }

  test("older GPT-5 ids keep the default API", () => {
    assert.equal(convertLlmModel({ deployment_name: "gpt-5-2025-08-07" }).api, undefined);
    assert.equal(convertLlmModel({ deployment_name: "gpt-5-1-2025" }).api, undefined);
  });

  test("reasoning models get a thinking map that never sends minimal upstream", () => {
    const model = convertLlmModel({ deployment_name: "claude-haiku-4-5" });
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.thinkingLevelMap, {
      off: null,
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    assert.ok(!Object.values(model.thinkingLevelMap).includes("minimal"));
  });

  for (const id of ["claude-sonnet-4-6", "claude-sonnet-4-6-vertex", "claude-sonnet-5", "claude-sonnet-5-5", "claude-opus-4-6-20260205", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-opus-5-5"]) {
    test(`${id} forces adaptive thinking`, () => {
      assert.deepEqual(convertLlmModel({ deployment_name: id }).compat, { forceAdaptiveThinking: true });
    });
  }

  for (const id of ["claude-opus-4-5-20251101", "claude-sonnet-4-5-20250929", "claude-4-5-sonnet", "claude-haiku-5-5"]) {
    test(`${id} does not force adaptive thinking`, () => {
      assert.equal(convertLlmModel({ deployment_name: id }).compat, undefined);
    });
  }

  test("capabilities come from multimodal, supports_image_generation and features.tools", () => {
    const model = convertLlmModel({
      deployment_name: "gemini-3.1-flash-image",
      multimodal: true,
      supports_image_generation: true,
      features: { tools: true, streaming: true },
    });
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.capabilities, {
      tools: true,
      vision: true,
      image: true,
      video: false,
      audio: false,
      reasoning: true,
    });
  });

  test("capabilities default to false", () => {
    const model = convertLlmModel({ deployment_name: "llama-4", features: { tools: "yes" }, supports_image_generation: "true" });
    assert.deepEqual(model.capabilities, {
      tools: false,
      vision: false,
      image: false,
      video: false,
      audio: false,
      reasoning: false,
    });
  });

  test("gpt-6 ids produce a model", () => {
    // fix_gpt6_model_metadata owns the limits and reasoning of gpt-6*; until
    // it lands, only assert that a model is produced.
    const model = convertLlmModel({ deployment_name: "gpt-6.1-sol" });
    assert.equal(model.id, "gpt-6.1-sol");
    assert.equal(typeof model.contextWindow, "number");
  });
});

describe("routeModels", () => {
  const apiUrl = "https://codemie.test/code-assistant-api";

  test("Claude speaks Anthropic Messages at the API root", () => {
    const [claude] = routeModels([convertLlmModel({ deployment_name: "claude-opus-4-7" })], apiUrl);
    assert.equal(claude.api, "anthropic-messages");
    assert.equal(claude.baseUrl, apiUrl);
    assert.deepEqual(claude.compat, { forceAdaptiveThinking: true });
  });

  test("other models gain supportsReasoningEffort and keep their compat", () => {
    const source = { ...convertLlmModel({ deployment_name: "gpt-5.5-2026-04-24" }), compat: { existing: 1 } };
    const [routed] = routeModels([source], apiUrl);
    assert.deepEqual(routed.compat, { existing: 1, supportsReasoningEffort: true });
    assert.equal(routed.api, "openai-responses");
    assert.equal(routed.baseUrl, undefined);
    assert.deepEqual(source.compat, { existing: 1 });
  });

  test("models without compat get one", () => {
    const [routed] = routeModels([convertLlmModel({ deployment_name: "gpt-4.1" })], apiUrl);
    assert.deepEqual(routed.compat, { supportsReasoningEffort: true });
  });
});

describe("seedModels", () => {
  test("returns a non-empty list of converted models with unique ids", () => {
    const models = seedModels();
    assert.ok(models.length > 0);
    const ids = models.map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const model of models) {
      assert.deepEqual(model, convertLlmModel({ deployment_name: model.id }));
    }
  });

  test("contains Claude, GPT and Gemini entries", () => {
    const ids = seedModels().map((m) => m.id);
    assert.ok(ids.some((id) => id.startsWith("claude")));
    assert.ok(ids.some((id) => id.startsWith("gpt-")));
    assert.ok(ids.some((id) => id.startsWith("gemini")));
  });
});
