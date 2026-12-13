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

function makeDb(models = []) {
  const usage = [];
  return {
    isPostgres: false,
    usage,
    get: async (query, params) => {
      if (query.includes("ai_admin_settings")) return null;
      if (query.includes("COUNT(*) AS requests")) return { requests: usage.filter(row => row.providerId === "google").length };
      if (query.includes("FROM ai_models WHERE id = ?")) {
        const model = models.find(item => item.id === params[0]);
        return model ? { providerId: model.providerId, freeStatus: model.freeStatus } : null;
      }
      return null;
    },
    all: async query => {
      if (query.includes("FROM ai_models")) return models.filter(model => model.freeStatus === "verified_free" && model.enabled !== false);
      if (query.includes("ai_model_assignments")) return [];
      return [];
    },
    run: async (query, params) => {
      if (query.includes("INSERT INTO ai_usage_records")) {
        usage.push({ providerId: params[0], modelId: params[1], success: params[5] });
      }
      if (query.includes("UPDATE ai_models SET free_status")) {
        const model = models.find(item => item.id === params[2]);
        if (model) {
          model.freeStatus = params[0];
          model.enabled = Boolean(params[1]);
        }
      }
      if (query.includes("UPDATE ai_models SET enabled")) {
        const model = models.find(item => item.id === params[1]);
        if (model) model.enabled = Boolean(params[0]);
      }
      return { changes: 1 };
    }
  };
}

function eligibleModels(providerIds) {
  const modelIds = {
    google: "gemini-free-verified",
    qwen: "qwen-free-verified",
    groq: "groq-free-verified",
    cloudflare: "@cf/test-free-verified",
    nvidia: "nvidia-free-verified",
    openrouter: "vendor/free-model:free"
  };
  return providerIds.map(providerId => ({
    id: modelIds[providerId],
    providerId,
    capabilitiesJson: JSON.stringify(["text", "coding", "reasoning", "image"]),
    freeStatus: "verified_free",
    enabled: true,
    priority: 100
  }));
}

function providerEnv(providerIds, extra = {}) {
  const envKeys = {
    google: { GOOGLE_AI_API_KEY: "test-google" },
    qwen: { QWEN_API_KEY: "test-qwen" },
    groq: { GROQ_API_KEY: "test-groq" },
    cloudflare: { CLOUDFLARE_API_TOKEN: "test-cf", CLOUDFLARE_ACCOUNT_ID: "test-account" },
    nvidia: { NVIDIA_API_KEY: "test-nvidia" },
    openrouter: { OPENROUTER_API_KEY: "test-router" }
  };
  return Object.assign({ AI_DAILY_REQUEST_LIMIT: "10" }, ...providerIds.map(id => envKeys[id]), extra);
}

function successBody(text = "ok") {
  return { choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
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
    env: { OPENROUTER_API_KEY: "test-key", AI_FREE_TIER_ONLY: "true", AI_DAILY_REQUEST_LIMIT: "10" },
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
    env: { OPENROUTER_API_KEY: "test-key", AI_FREE_TIER_ONLY: "true", AI_DAILY_REQUEST_LIMIT: "10" },
    fetchImpl: async url => url.endsWith("/models")
      ? jsonResponse(200, { data: [{ id: "vendor/paid-model", name: "Paid" }] })
      : jsonResponse(200, { choices: [{ message: { content: "unexpected" } }] })
  });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }] }),
    error => error.category === "configuration_missing"
  );
});

test("Groq rate limits automatically fail over to OpenRouter", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["groq", "openrouter"])),
    env: {
      GROQ_API_KEY: "groq-key",
      OPENROUTER_API_KEY: "router-key",
      GROQ_MODEL: "openai/gpt-oss-20b",
      AI_FREE_TIER_ONLY: "false",
      AI_DAILY_REQUEST_LIMIT: "10"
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
    db: makeDb(eligibleModels(["groq"])),
    env: { GROQ_API_KEY: "bad-key", AI_FREE_TIER_ONLY: "false", AI_DAILY_REQUEST_LIMIT: "10" },
    fetchImpl: async () => jsonResponse(401, { error: "invalid" })
  });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "groq" }),
    error => error.category === "authentication_failure" && Array.isArray(error.providerAttempts)
  );
});

test("Gemini rate limits fail over to another verified free provider", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["google", "qwen"])),
    env: providerEnv(["google", "qwen"]),
    fetchImpl: async (url, options) => url.startsWith("https://generativelanguage.googleapis.com")
      ? jsonResponse(429, { error: "rate limited" })
      : jsonResponse(200, successBody("qwen fallback"))
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "google" });
  assert.equal(result.provider, "qwen");
});

test("Qwen outage fails over without selecting a paid model", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["qwen", "groq"])),
    env: providerEnv(["qwen", "groq"]),
    fetchImpl: async (url, options) => url.startsWith("https://dashscope-intl.aliyuncs.com")
      ? jsonResponse(503, { error: "unavailable" })
      : jsonResponse(200, successBody("free fallback"))
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "qwen" });
  assert.equal(result.provider, "groq");
  assert.equal(result.model, "groq-free-verified");
});

test("Groq authentication failures fail over to a verified free provider", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["groq", "google"])),
    env: providerEnv(["groq", "google"]),
    fetchImpl: async (url, options) => url.startsWith("https://api.groq.com")
      ? jsonResponse(401, { error: "invalid key" })
      : jsonResponse(200, successBody("google fallback"))
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "groq" });
  assert.equal(result.provider, "google");
});

test("an OpenRouter catalogue without free models does not route to a paid model", async () => {
  let paidModelRequested = false;
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["openrouter", "google"])),
    env: providerEnv(["openrouter", "google"]),
    fetchImpl: async (url, options) => {
      if (url.endsWith("/models")) return jsonResponse(200, { data: [{ id: "vendor/paid-model" }] });
      if (url.startsWith("https://openrouter.ai/api/v1/chat")) paidModelRequested = true;
      return jsonResponse(200, successBody("fallback"))
    }
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "openrouter" });
  assert.equal(result.provider, "google");
  assert.equal(paidModelRequested, false);
});

test("Cloudflare server errors fail over to a verified free provider", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["cloudflare", "nvidia"])),
    env: providerEnv(["cloudflare", "nvidia"]),
    fetchImpl: async url => url.includes("/accounts/")
      ? jsonResponse(500, { success: false })
      : jsonResponse(200, successBody("nvidia fallback"))
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "cloudflare" });
  assert.equal(result.provider, "nvidia");
});

test("NVIDIA outage fails over to another verified free provider", async () => {
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(["nvidia", "qwen"])),
    env: providerEnv(["nvidia", "qwen"]),
    fetchImpl: async url => url.startsWith("https://integrate.api.nvidia.com")
      ? jsonResponse(502, { error: "unavailable" })
      : jsonResponse(200, successBody("qwen fallback"))
  });
  const result = await ai.complete({ messages: [{ role: "user", content: "hello" }], preference: "nvidia" });
  assert.equal(result.provider, "qwen");
});

test("all unavailable providers stop safely with a classified error", async () => {
  const providers = ["google", "qwen", "groq", "openrouter", "cloudflare", "nvidia"];
  const ai = createAIOrchestrator({
    db: makeDb(eligibleModels(providers)),
    env: providerEnv(providers),
    fetchImpl: async url => url.endsWith("/models")
      ? jsonResponse(200, { data: [{ id: "vendor/free-model:free" }] })
      : jsonResponse(503, { error: "unavailable" })
  });
  await assert.rejects(
    ai.complete({ messages: [{ role: "user", content: "hello" }] }),
    error => error.category === "unavailable" && error.providerAttempts.length === providers.length
  );
});

test("daily request limits prevent provider requests when exhausted", async () => {
  const db = makeDb(eligibleModels(["google", "qwen"]));
  db.get = async query => {
    if (query.includes("ai_admin_settings")) return null;
    if (query.includes("COUNT(*) AS requests")) return { requests: 1 };
    return null;
  };
  let requests = 0;
  const ai = createAIOrchestrator({
    db,
    env: providerEnv(["google", "qwen"], { AI_GOOGLE_DAILY_REQUEST_LIMIT: "1", AI_QWEN_DAILY_REQUEST_LIMIT: "0" }),
    fetchImpl: async () => {
      requests++;
      return jsonResponse(200, successBody());
    }
  });
  await assert.rejects(ai.complete({ messages: [{ role: "user", content: "hello" }] }), error => error.category === "quota_exhausted");
  assert.equal(requests, 0);
});

test("provider connection test uses only an enabled verified free model and reports latency", async () => {
  const db = makeDb(eligibleModels(["google"]));
  let requestedModel;
  const ai = createAIOrchestrator({
    db,
    env: providerEnv(["google"]),
    fetchImpl: async (url, options) => {
      requestedModel = JSON.parse(options.body).model;
      return jsonResponse(200, successBody("OK"));
    }
  });
  const result = await ai.testProvider("google");
  assert.equal(result.connected, true);
  assert.equal(result.modelId, "gemini-free-verified");
  assert.equal(requestedModel, result.modelId);
  assert.equal(Number.isInteger(result.responseTimeMs), true);
});

test("provider connection test does not send an unverified model", async () => {
  const db = makeDb([{ ...eligibleModels(["google"])[0], freeStatus: "unverified" }]);
  let requests = 0;
  const ai = createAIOrchestrator({
    db,
    env: providerEnv(["google"]),
    fetchImpl: async () => {
      requests++;
      return jsonResponse(200, successBody("unexpected"));
    }
  });
  await assert.rejects(ai.testProvider("google"), error => error.category === "configuration_invalid");
  assert.equal(requests, 0);
});

test("manual free verification requires enablement as a separate step and rejects paid OpenRouter IDs", async () => {
  const qwenModel = {
    id: "qwen-free-candidate",
    providerId: "qwen",
    capabilitiesJson: "[]",
    freeStatus: "unverified",
    enabled: false,
    priority: 100
  };
  const paidRouterModel = {
    id: "vendor/paid-model",
    providerId: "openrouter",
    capabilitiesJson: "[]",
    freeStatus: "unverified",
    enabled: false,
    priority: 100
  };
  const ai = createAIOrchestrator({ db: makeDb([qwenModel, paidRouterModel]), env: {} });
  await assert.rejects(ai.setModelFreeVerified(paidRouterModel.id, true), error => error.statusCode === 409);
  assert.equal(paidRouterModel.freeStatus, "unverified");
  await ai.setModelFreeVerified(qwenModel.id, true);
  assert.equal(qwenModel.freeStatus, "verified_free");
  assert.equal(qwenModel.enabled, false);
  await ai.setModelEnabled(qwenModel.id, true);
  assert.equal(qwenModel.enabled, true);
});

test("Mistral catalogue refresh discovers current chat models but keeps them unverified and disabled", async () => {
  const ai = createAIOrchestrator({
    db: makeDb([]),
    env: { MISTRAL_API_KEY: "test-mistral", AI_MISTRAL_DAILY_REQUEST_LIMIT: "5" },
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.mistral.ai/v1/models");
      assert.equal(options.headers.Authorization, "Bearer test-mistral");
      return jsonResponse(200, {
        data: [
          { id: "mistral-chat-current", name: "Current Chat Model", capabilities: { completion_chat: true, vision: false } },
          { id: "mistral-embed-current", name: "Embedding Model", capabilities: { completion_chat: false } }
        ]
      });
    }
  });
  const models = await ai.refreshModels();
  const discovered = models.filter(model => model.providerId === "mistral");
  assert.deepEqual(discovered.map(model => model.id), ["mistral-chat-current"]);
  assert.equal(discovered[0].freeStatus, "unverified");
  assert.equal(discovered[0].enabled, false);
});

test("Mistral connection test only calls the authenticated model catalogue", async () => {
  const ai = createAIOrchestrator({
    db: makeDb([]),
    env: { MISTRAL_API_KEY: "test-mistral", AI_MISTRAL_DAILY_REQUEST_LIMIT: "5" },
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.mistral.ai/v1/models");
      assert.equal(options.method, undefined);
      return jsonResponse(200, { data: [{ id: "mistral-chat-current", capabilities: { completion_chat: true } }] });
    }
  });
  const result = await ai.testProvider("mistral");
  assert.equal(result.connected, true);
  assert.equal(result.availableChatModels, 1);
  assert.equal(result.modelId, null);
  assert.equal(result.freeStatus, "unverified");
});

test("Mistral models cannot enter automatic routing before free verification and enablement", async () => {
  const mistralModel = {
    id: "mistral-chat-current",
    providerId: "mistral",
    capabilitiesJson: JSON.stringify(["text", "coding", "reasoning"]),
    freeStatus: "unverified",
    enabled: false,
    priority: 100
  };
  const ai = createAIOrchestrator({
    db: makeDb([mistralModel, ...eligibleModels(["google"])]),
    env: {
      MISTRAL_API_KEY: "test-mistral",
      GOOGLE_AI_API_KEY: "test-google",
      AI_DAILY_REQUEST_LIMIT: "5"
    },
    fetchImpl: async url => {
      assert.ok(url.startsWith("https://generativelanguage.googleapis.com"));
      return jsonResponse(200, successBody("Google fallback"));
    }
  });
  const result = await ai.complete({
    messages: [{ role: "user", content: "hello" }],
    preference: "mistral"
  });
  assert.equal(result.provider, "google");
});

test("enabled verified Mistral models route through the official chat-completions endpoint and track usage", async () => {
  const db = makeDb([{
    id: "mistral-free-model",
    providerId: "mistral",
    capabilitiesJson: JSON.stringify(["text", "coding", "reasoning"]),
    freeStatus: "verified_free",
    enabled: true,
    priority: 100
  }]);
  const ai = createAIOrchestrator({
    db,
    env: { MISTRAL_API_KEY: "test-mistral", AI_MISTRAL_DAILY_REQUEST_LIMIT: "5" },
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.mistral.ai/v1/chat/completions");
      assert.equal(options.headers.Authorization, "Bearer test-mistral");
      assert.equal(JSON.parse(options.body).model, "mistral-free-model");
      return jsonResponse(200, successBody("Mistral response"));
    }
  });
  const result = await ai.complete({
    messages: [{ role: "user", content: "hello" }],
    preference: "mistral"
  });
  assert.equal(result.provider, "mistral");
  assert.equal(db.usage[0].providerId, "mistral");
  assert.equal(db.usage[0].success, 1);
});

test("Mistral rate limits fail over to another enabled verified-free provider", async () => {
  const db = makeDb([{
    id: "mistral-free-model",
    providerId: "mistral",
    capabilitiesJson: JSON.stringify(["text", "coding", "reasoning"]),
    freeStatus: "verified_free",
    enabled: true,
    priority: 100
  }, ...eligibleModels(["google"])]);
  const ai = createAIOrchestrator({
    db,
    env: {
      MISTRAL_API_KEY: "test-mistral",
      GOOGLE_AI_API_KEY: "test-google",
      AI_DAILY_REQUEST_LIMIT: "5"
    },
    fetchImpl: async url => url.startsWith("https://api.mistral.ai")
      ? jsonResponse(429, { error: "rate limited" })
      : jsonResponse(200, successBody("Google fallback"))
  });
  const result = await ai.complete({
    messages: [{ role: "user", content: "hello" }],
    preference: "mistral"
  });
  assert.equal(result.provider, "google");
  assert.equal(result.providerAttempts[0].provider, "mistral");
  assert.equal(result.providerAttempts[0].status, "rate_limited");
});
