const crypto = require("node:crypto");

const PROVIDER_DEFINITIONS = [
  {
    id: "google",
    name: "Google AI Studio",
    envKey: "GOOGLE_AI_API_KEY",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    defaultModel: "gemini-2.5-flash",
    modelEnv: "GOOGLE_AI_MODEL",
    capabilities: ["text", "coding", "reasoning", "image"]
  },
  {
    id: "qwen",
    name: "Alibaba Cloud Model Studio",
    envKey: "QWEN_API_KEY",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen3-coder-plus",
    modelEnv: "QWEN_MODEL",
    capabilities: ["text", "coding", "reasoning"]
  },
  {
    id: "groq",
    name: "Groq",
    envKey: "GROQ_API_KEY",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-20b",
    modelEnv: "GROQ_MODEL",
    capabilities: ["text", "coding", "reasoning"]
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    envKey: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "",
    modelEnv: "OPENROUTER_MODEL",
    capabilities: ["text", "coding", "reasoning", "image"]
  },
  {
    id: "cloudflare",
    name: "Cloudflare Workers AI",
    envKey: "CLOUDFLARE_API_TOKEN",
    accountEnv: "CLOUDFLARE_ACCOUNT_ID",
    defaultModel: "@cf/meta/llama-3.1-8b-instruct",
    modelEnv: "CLOUDFLARE_MODEL",
    capabilities: ["text", "coding", "classification"]
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    envKey: "NVIDIA_API_KEY",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "meta/llama-3.1-70b-instruct",
    modelEnv: "NVIDIA_MODEL",
    capabilities: ["text", "coding", "reasoning"]
  }
];

function safeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

const AGENT_ASSIGNMENT_IDS = new Set([
  "project-manager",
  "frontend",
  "backend",
  "security",
  "qa",
  "coding",
  "bug-detection",
  "code-review",
  "ui-ux",
  "testing",
  "general"
]);

function classifyProviderError(status, body, cause) {
  const text = typeof body === "string" ? body : JSON.stringify(body || {});
  if (status === 401 || status === 403) return "authentication_failure";
  if (status === 429) return "rate_limited";
  if (status === 402 || /billing|paid|credit|quota exceeded/i.test(text)) return "credits_unavailable";
  if (status === 400 || status === 404) return "configuration_invalid";
  if (status === 408 || status === 502 || status === 503 || status === 504) return "unavailable";
  if (cause) return "network_failure";
  return "unavailable";
}

function providerError(provider, status, body, cause) {
  const category = classifyProviderError(status, body, cause);
  const messages = {
    authentication_failure: "The provider rejected the configured credentials.",
    rate_limited: "The provider reached a rate limit. Try another provider.",
    credits_unavailable: "The provider has no usable free capacity or billing is required.",
    configuration_invalid: "The provider rejected the configured model or request.",
    network_failure: "The provider could not be reached.",
    unavailable: "The provider is temporarily unavailable."
  };
  const error = new Error(messages[category]);
  error.provider = provider;
  error.category = category;
  error.httpStatus = Number.isInteger(status) ? status : null;
  error.retryable = ["rate_limited", "network_failure", "unavailable"].includes(category);
  error.statusCode = 503;
  return error;
}

function isFreeOnlySetting(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() !== "false";
  return true;
}

function createAIOrchestrator({ db = null, env = process.env, fetchImpl = global.fetch } = {}) {
  const state = {
    freeOnly: isFreeOnlySetting(env.AI_FREE_TIER_ONLY),
    circuitOpenUntil: new Map(),
    failovers: [],
    activeProvider: null,
    activeModel: null,
    previousProvider: null,
    previousModel: null,
    lastReason: null,
    lastSwitchedAt: null
  };

  async function loadSettings() {
    if (!db) return;
    const row = await db.get("SELECT settings_json AS settingsJson FROM ai_admin_settings WHERE id = 1");
    if (!row?.settingsJson) return;
    try {
      const saved = JSON.parse(row.settingsJson);
      state.freeOnly = typeof saved.freeOnly === "boolean" ? saved.freeOnly : state.freeOnly;
    } catch {}
  }

  async function saveSettings(patch) {
    if (typeof patch.freeOnly === "boolean") state.freeOnly = patch.freeOnly;
    if (!db) return;
    await db.run(`INSERT INTO ai_admin_settings (id, settings_json, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
    [JSON.stringify({ freeOnly: state.freeOnly })]);
  }

  function providerStatus(definition) {
    const key = env[definition.envKey];
    const accountReady = !definition.accountEnv || Boolean(env[definition.accountEnv]);
    return {
      id: definition.id,
      name: definition.name,
      configured: Boolean(key && accountReady),
      credentialStatus: !key ? "missing" : !accountReady ? "missing_account_id" : "configured",
      freeStatus: "unverified",
      enabled: Boolean(key && accountReady),
      defaultModel: env[definition.modelEnv] || definition.defaultModel,
      capabilities: definition.capabilities,
      lastSuccessAt: null,
      lastError: null,
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, failedRequests: 0, successfulRequests: 0 }
    };
  }

  async function refreshOpenRouterModels() {
    const key = env.OPENROUTER_API_KEY;
    if (!key) return [];
    try {
      const response = await fetchImpl("https://openrouter.ai/api/v1/models", {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw providerError("openrouter", response.status, data);
      return (data.data || [])
        .filter(model => model?.id && model.id.endsWith(":free"))
        .map(model => ({
          id: model.id,
          providerId: "openrouter",
          name: model.name || model.id,
          freeStatus: "verified_free",
          enabled: true,
          capabilities: ["text", "coding", "reasoning", "image"],
          priority: 100
        }));
    } catch (error) {
      throw error;
    }
  }

  async function refreshModels() {
    const models = PROVIDER_DEFINITIONS.flatMap(definition => {
      if (definition.id === "openrouter") return [];
      return [{
        id: env[definition.modelEnv] || definition.defaultModel,
        providerId: definition.id,
        name: env[definition.modelEnv] || definition.defaultModel,
        freeStatus: "unverified",
        enabled: false,
        capabilities: definition.capabilities,
        priority: 100
      }];
    });
    try {
      models.push(...await refreshOpenRouterModels());
    } catch (error) {
      // Keep catalogue refresh explicit and non-destructive; the provider may still be retried by credential tests.
    }
    if (db) {
      for (const model of models) {
        await db.run(`INSERT INTO ai_models (id, provider_id, name, capabilities_json, free_status, enabled, priority, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT (id) DO UPDATE SET provider_id = excluded.provider_id, name = excluded.name,
          capabilities_json = excluded.capabilities_json, free_status = excluded.free_status,
          enabled = excluded.enabled, priority = excluded.priority, updated_at = excluded.updated_at`,
        [model.id, model.providerId, model.name, JSON.stringify(model.capabilities), model.freeStatus, model.enabled ? 1 : 0, model.priority]);
      }
    }
    return models;
  }

  async function listProviders() {
    await loadSettings();
    const providers = PROVIDER_DEFINITIONS.map(providerStatus);
    if (db) {
      for (const provider of providers) {
        const usage = await db.get(`SELECT COUNT(*) AS requests,
          COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens,
          COALESCE(SUM(total_tokens),0) AS totalTokens,
          SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failedRequests,
          SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successfulRequests
          FROM ai_usage_records WHERE provider_id = ?`, [provider.id]);
        if (usage) provider.usage = {
          requests: Number(usage.requests),
          inputTokens: Number(usage.inputTokens),
          outputTokens: Number(usage.outputTokens),
          totalTokens: Number(usage.totalTokens),
          failedRequests: Number(usage.failedRequests),
          successfulRequests: Number(usage.successfulRequests)
        };
      }
    }
    return providers;
  }

  async function listModels() {
    if (db) {
      const rows = await db.all("SELECT id, provider_id AS providerId, name, capabilities_json AS capabilitiesJson, free_status AS freeStatus, enabled, priority FROM ai_models ORDER BY priority DESC, id");
      if (rows.length) return rows.map(row => ({
        id: row.id,
        providerId: row.providerId,
        name: row.name,
        capabilities: (() => { try { return JSON.parse(row.capabilitiesJson); } catch { return []; } })(),
        freeStatus: row.freeStatus,
        enabled: Boolean(row.enabled),
        priority: Number(row.priority)
      }));
    }
    return refreshModels();
  }

  async function recordUsage({ providerId, modelId, inputTokens = 0, outputTokens = 0, success, taskType, errorCategory = null }) {
    if (!db) return;
    await db.run(`INSERT INTO ai_usage_records (provider_id, model_id, input_tokens, output_tokens, total_tokens, success, task_type, error_category, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    [providerId, modelId, inputTokens, outputTokens, inputTokens + outputTokens, success ? 1 : 0, taskType, errorCategory]);
  }

  async function recordFailover({ previousProvider, providerId, modelId, reason }) {
    const record = {
      id: crypto.randomUUID(),
      previousProvider: previousProvider || null,
      providerId,
      modelId,
      reason,
      switchedAt: new Date().toISOString()
    };
    state.previousProvider = previousProvider;
    state.previousModel = state.activeModel;
    state.activeProvider = providerId;
    state.activeModel = modelId;
    state.lastReason = reason;
    state.lastSwitchedAt = record.switchedAt;
    state.failovers.unshift(record);
    state.failovers = state.failovers.slice(0, 100);
    if (db) {
      await db.run(`INSERT INTO ai_failover_history (id, previous_provider_id, active_provider_id, active_model_id, reason, switched_at)
        VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [record.id, record.previousProvider, record.providerId, record.modelId, reason]);
    }
  }

  async function openRouterRefreshAndChoose(taskType) {
    const models = await refreshOpenRouterModels();
    if (!models.length) return null;
    return { provider: PROVIDER_DEFINITIONS.find(definition => definition.id === "openrouter"), model: models[0].id };
  }

  async function eligibleRoute(preference, taskType) {
    const providers = PROVIDER_DEFINITIONS;
    const preferred = preference === "hybrid" ? null : providers.find(definition => definition.id === preference);
    const byCoding = ["google", "qwen", "groq", "openrouter", "nvidia", "cloudflare"];
    const fallback = byCoding.map(id => providers.find(definition => definition.id === id)).filter(Boolean);
    const sequence = preferred ? [preferred, ...fallback.filter(definition => definition.id !== preferred.id)] : fallback;
    let verifiedFreeModels = [];
    if (db) {
      const rows = await db.all("SELECT provider_id AS providerId, id FROM ai_models WHERE enabled = 1 AND free_status = 'verified_free'");
      verifiedFreeModels = rows || [];
    }
    return sequence.filter(definition => {
      const key = env[definition.envKey];
      const accountReady = !definition.accountEnv || Boolean(env[definition.accountEnv]);
      if (!key || !accountReady) return false;
      if (definition.id === "openrouter") {
        return true;
      }
      if (state.freeOnly) {
        return verifiedFreeModels.some(model => model.providerId === definition.id);
      }
      return true;
    });
  }

  async function openAICompatible(definition, model, messages) {
    const key = env[definition.envKey];
    if (!key) throw providerError(definition.id, 503, {}, new Error("not configured"));
    const response = await fetchImpl(definition.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, temperature: 0.2 }),
      signal: AbortSignal.timeout(60000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw providerError(definition.id, response.status, data);
    const text = safeText(data.choices?.[0]?.message?.content);
    if (!text) throw providerError(definition.id, 502, {});
    return {
      text,
      provider: definition.id,
      model,
      inputTokens: Number(data.usage?.prompt_tokens || 0),
      outputTokens: Number(data.usage?.completion_tokens || 0)
    };
  }

  async function requestCloudflare(definition, model, messages) {
    const token = env.CLOUDFLARE_API_TOKEN;
    const accountId = env.CLOUDFLARE_ACCOUNT_ID;
    if (!token || !accountId) throw providerError("cloudflare", 503, {}, new Error("not configured"));
    const prompt = messages.map(item => `${item.role === "system" ? "Instructions" : "User"}: ${item.content}`).join("\n\n");
    const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${encodeURIComponent(model)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(60000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) throw providerError("cloudflare", response.status, data);
    const text = safeText(data.result?.response);
    if (!text) throw providerError("cloudflare", 502, {});
    return { text, provider: "cloudflare", model, inputTokens: 0, outputTokens: 0 };
  }

  async function request(definition, messages, taskType) {
    if (state.circuitOpenUntil.get(definition.id) > Date.now()) {
      throw providerError(definition.id, 503, { error: "Circuit breaker open" });
    }
    let model = env[definition.modelEnv] || definition.defaultModel;
    if (definition.id === "openrouter") {
      const choice = await openRouterRefreshAndChoose(taskType);
      if (!choice) throw providerError("openrouter", 404, { error: "No verified free model is available" });
      model = choice.model;
    }
    if (definition.id === "cloudflare") return requestCloudflare(definition, model, messages);
    return openAICompatible(definition, model, messages);
  }

  async function complete({ messages, preference = "hybrid", taskType = "general" }) {
    await loadSettings();
    const sequence = await eligibleRoute(preference, taskType);
    if (!sequence.length) {
      const error = new Error(state.freeOnly
        ? "No verified free AI provider is available. Free-tier-only mode rejected unverified providers."
        : "No AI provider is configured on the server.");
      error.provider = "hybrid";
      error.category = "configuration_missing";
      error.retryable = false;
      error.providerAttempts = [];
      error.statusCode = 503;
      throw error;
    }
    const attempts = [];
    let previousProvider = state.activeProvider;
    for (const definition of sequence) {
      try {
        const result = await request(definition, messages, taskType);
        attempts.push({ provider: result.provider, model: result.model, status: "available", checkedAt: new Date().toISOString() });
        await recordUsage({ providerId: result.provider, modelId: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, success: true, taskType });
        if (state.activeProvider && state.activeProvider !== result.provider) {
          await recordFailover({ previousProvider, providerId: result.provider, modelId: result.model, reason: "Automatic provider switch" });
        } else if (!state.activeProvider) {
          state.activeProvider = result.provider;
          state.activeModel = result.model;
        }
        state.circuitOpenUntil.delete(definition.id);
        return { ...result, providerAttempts: attempts };
      } catch (error) {
        attempts.push({
          provider: definition.id,
          status: error.category || "unavailable",
          httpStatus: error.httpStatus || null,
          retryable: Boolean(error.retryable),
          checkedAt: new Date().toISOString()
        });
        await recordUsage({ providerId: definition.id, modelId: env[definition.modelEnv] || definition.defaultModel, success: false, taskType, errorCategory: error.category });
        if (error.category === "rate_limited" || error.category === "unavailable" || error.category === "network_failure") {
          state.circuitOpenUntil.set(definition.id, Date.now() + 60 * 1000);
        }
      }
    }
    const error = new Error("All eligible free AI providers are unavailable.");
    error.provider = "hybrid";
    error.category = "unavailable";
    error.retryable = attempts.some(attempt => attempt.retryable);
    error.providerAttempts = attempts;
    error.statusCode = 503;
    throw error;
  }

  async function testProvider(providerId) {
    const definition = PROVIDER_DEFINITIONS.find(item => item.id === providerId);
    if (!definition) {
      const error = new Error("Provider is not supported.");
      error.statusCode = 404;
      throw error;
    }
    const key = env[definition.envKey];
    const accountReady = !definition.accountEnv || Boolean(env[definition.accountEnv]);
    if (!key || !accountReady) {
      const error = new Error("Provider credentials are not configured on the server.");
      error.statusCode = 503;
      error.category = "configuration_missing";
      throw error;
    }
    try {
      const result = await request(definition, [
        { role: "system", content: "Reply with exactly: OK" },
        { role: "user", content: "Provider connectivity test." }
      ], "health");
      await recordUsage({ providerId, modelId: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, success: true, taskType: "health" });
      return { connected: true, providerId, modelId: result.model, detail: "The provider completed a real test request." };
    } catch (error) {
      await recordUsage({ providerId, modelId: env[definition.modelEnv] || definition.defaultModel, success: false, taskType: "health", errorCategory: error.category });
      throw error;
    }
  }

  async function usage() {
    if (!db) return [];
    return db.all(`SELECT provider_id AS providerId, model_id AS modelId, COUNT(*) AS requests,
      COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens,
      COALESCE(SUM(total_tokens),0) AS totalTokens,
      SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failedRequests,
      SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS successfulRequests
      FROM ai_usage_records GROUP BY provider_id, model_id ORDER BY requests DESC`);
  }

  async function failovers() {
    if (db) {
      return db.all("SELECT id, previous_provider_id AS previousProvider, active_provider_id AS activeProvider, active_model_id AS activeModel, reason, switched_at AS switchedAt FROM ai_failover_history ORDER BY switched_at DESC LIMIT 100");
    }
    return state.failovers;
  }

  async function getSettings() {
    await loadSettings();
    return { freeTierOnly: state.freeOnly, freeQuotaSafetyMarginPercent: 10 };
  }

  async function setModelEnabled(modelId, enabled) {
    if (!db) throw new Error("Model settings require database persistence.");
    const result = await db.run("UPDATE ai_models SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [enabled ? 1 : 0, modelId]);
    if (result?.changes === 0) {
      const error = new Error("Model was not found.");
      error.statusCode = 404;
      throw error;
    }
  }

  async function assignModel(agentId, modelId) {
    if (!db) throw new Error("Model assignments require database persistence.");
    if (!AGENT_ASSIGNMENT_IDS.has(agentId)) {
      const error = new Error("Agent is not supported.");
      error.statusCode = 404;
      throw error;
    }
    await db.run(`INSERT INTO ai_model_assignments (agent_id, model_id, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (agent_id) DO UPDATE SET model_id = excluded.model_id, updated_at = excluded.updated_at`,
    [agentId, modelId]);
  }

  return {
    complete,
    testProvider,
    refreshModels,
    listProviders,
    listModels,
    usage,
    failovers,
    getSettings,
    saveSettings,
    setModelEnabled,
    assignModel,
    getActive: () => ({
      provider: state.activeProvider,
      model: state.activeModel,
      previousProvider: state.previousProvider,
      previousModel: state.previousModel,
      reason: state.lastReason,
      switchedAt: state.lastSwitchedAt
    })
  };
}

module.exports = {
  PROVIDER_DEFINITIONS,
  classifyProviderError,
  createAIOrchestrator
};
