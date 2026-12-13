const test = require("node:test");
const assert = require("node:assert/strict");
const { createAIOrchestrator } = require("./ai-orchestrator");

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

test("free-only mode fails safely when no provider is configured", async () => {
  const ai = createAIOrchestrator({ env: { AI_FREE_TIER_ONLY: "true" }, fetchImpl: async () => jsonResponse(503, {}) });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }] }),
    error => error.category === "configuration_missing"
  );
});

test("OpenRouter accepts only models whose IDs end in :free", async () => {
  let requests = 0;
  const ai = createAIOrchestrator({
    env: { OPENROUTER_API_KEY: "test-key", AI_FREE_TIER_ONLY: "true" },
    fetchImpl: async (url, options) => {
      requests++;
      if (url.endsWith("/models")) {
        return jsonResponse(200, { data: [
          { id: "vendor/free-model:free", name: "Free model" },
          { id: "vendor/paid-model", name: "Paid model" }
        ] });
      }
      return jsonResponse(200, {
        choices: [{ message: { content: "free route succeeded" } }],
        usage: { prompt_tokens: 5, completion_tokens: 4 }
      });
    }
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], taskType: "general" });
  assert.equal(result.provider, "openrouter");
  assert.equal(result.model, "vendor/free-model:free");
  assert.equal(requests, 2);
});

test("paid-only model identifiers are filtered from the OpenRouter catalogue", async () => {
  const ai = createAIOrchestrator({
    env: { OPENROUTER_API_KEY: "test-key", AI_FREE_TIER_ONLY: "true" },
    fetchImpl: async url => url.endsWith("/models")
      ? jsonResponse(200, { data: [{ id: "vendor/paid-model", name: "Paid" }] })
      : jsonResponse(200, { choices: [{ message: { content: "unexpected" } }] })
  });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }] }),
    error => error.category === "configuration_invalid"
  );
});

test("Groq rate limits automatically fail over to OpenRouter", async () => {
  const ai = createAIOrchestrator({
    env: {
      GROQ_API_KEY: "groq-key",
      OPENROUTER_API_KEY: "router-key",
      GROQ_MODEL: "openai/gpt-oss-20b",
      AI_FREE_TIER_ONLY: "false"
    },
    fetchImpl: async (url, options) => {
      if (url.startsWith("https://api.groq.com")) return jsonResponse(429, { error: "limited" });
      if (url.endsWith("/models")) return jsonResponse(200, { data: [{ id: "vendor/free-model:free" }] });
      return jsonResponse(200, {
        choices: [{ message: { content: "fallback succeeded" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 }
      });
    }
  });
  const result = await ai.complete({
    messages: [{ role: "user", content: "hello" }],
    preference: "groq"
  });
  assert.equal(result.provider, "openrouter");
  assert.equal(result.model, "vendor/free-model:free");
});

test("invalid provider credentials return a classified error", async () => {
  const ai = createAIOrchestrator({
    env: { GROQ_API_KEY: "bad-key", AI_FREE_TIER_ONLY: "false" },
    fetchImpl: async () => jsonResponse(401, { error: "invalid" })
  });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "groq" }),
    error => error.category === "authentication_failure" && Array.isArray(error.providerAttempts)
  );
});
