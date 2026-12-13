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
  },
  {
    id: "mistral",
    name: "Mistral AI",
    envKey: "MISTRAL_API_KEY",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "",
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
  const aggregateMessages = {
    authentication_failure: "The provider rejected the configured credentials.",
    rate_limited: "The provider reached a rate limit. Try another provider.",
    credits_unavailable: "The provider has no usable free capacity or billing is required.",
    configuration_invalid: "The provider rejected the configured model or request.",
    network_failure: "The provider could not be reached.",
    unavailable: "The provider is temporarily unavailable."
  };
  const error = new Error(aggregateMessages[category]);
  error.provider = provider;
  error.category = category;
  error.httpStatus = Number.isInteger(status) ? status : null;
  error.retryable = ["rate_limited", "network_failure", "unavailable"].includes(category);
  error.statusCode = 503;
  return error;
}

function isFreeOnlySetting(value) {
  void value;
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
  let openRouterCatalog = [];
  let openRouterCatalogExpiresAt = 0;
  const quotaLimits = new Map();
  const quotaReservations = new Map();
  let mistralCatalogStatus = "not_checked";
  let mistralCatalogError = null;

  async function loadSettings() {
    if (!db) return;
    const row = await db.get("SELECT settings_json AS settingsJson FROM ai_admin_settings WHERE id = 1");
    if (!row?.settingsJson) return;
    try {
      const saved = JSON.parse(row.settingsJson);
      state.freeOnly = true;
      for (const [providerId, limit] of Object.entries(saved.dailyRequestLimits || {})) {
        if (PROVIDER_DEFINITIONS.some(provider => provider.id === providerId)
          && Number.isSafeInteger(limit) && limit >= 0) quotaLimits.set(providerId, limit);
      }
    } catch {}
  }

  function dailyLimit(providerId) {
    if (quotaLimits.has(providerId)) return quotaLimits.get(providerId);
    const envKey = `AI_${providerId.toUpperCase()}_DAILY_REQUEST_LIMIT`;
    const value = Number(env[envKey] ?? env.AI_DAILY_REQUEST_LIMIT);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }

  async function reserveQuota(providerId) {
    const limit = dailyLimit(providerId);
    if (!limit) return false;
    let used = 0;
    if (db) {
      const since = db.isPostgres
        ? "date_trunc('day', CURRENT_TIMESTAMP)"
        : "datetime('now', 'start of day')";
      const row = await db.get(`SELECT COUNT(*) AS requests FROM ai_usage_records
        WHERE provider_id = ? AND created_at >= ${since}`, [providerId]);
      used = Number(row?.requests || 0);
    }
    const reserved = quotaReservations.get(providerId) || 0;
    if (used + reserved >= limit) return false;
    quotaReservations.set(providerId, reserved + 1);
    return true;
  }

  function releaseQuota(providerId) {
    const reserved = quotaReservations.get(providerId) || 0;
    if (reserved <= 1) quotaReservations.delete(providerId);
    else quotaReservations.set(providerId, reserved - 1);
  }

  async function saveSettings(patch) {
    if (patch.freeOnly === false) {
      const error = new Error("Free-tier-only mode cannot be disabled.");
      error.statusCode = 400;
      throw error;
    }

    state.freeOnly = true;
    if (patch.dailyRequestLimits !== undefined) {
      if (!patch.dailyRequestLimits || typeof patch.dailyRequestLimits !== "object" || Array.isArray(patch.dailyRequestLimits)) {
        const error = new Error("Daily request limits must be an object keyed by provider.");
        error.statusCode = 400;
        throw error;
      }
      const nextLimits = new Map();
      for (const [providerId, value] of Object.entries(patch.dailyRequestLimits)) {
        if (!PROVIDER_DEFINITIONS.some(provider => provider.id === providerId)
          || !Number.isSafeInteger(value) || value < 0 || value > 100000) {
          const error = new Error("Daily request limits must be integers between 0 and 100000 for supported providers.");
          error.statusCode = 400;
          throw error;
        }
        nextLimits.set(providerId, value);
      }
      quotaLimits.clear();
      for (const [providerId, limit] of nextLimits) quotaLimits.set(providerId, limit);
    }
    if (!db) return;
    await db.run(`INSERT INTO ai_admin_settings (id, settings_json, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
    [JSON.stringify({ freeOnly: true, dailyRequestLimits: Object.fromEntries(quotaLimits) })]);
  }

  function providerStatus(definition) {
    const key = env[definition.envKey];
    const accountReady = !definition.accountEnv || Boolean(env[definition.accountEnv]);
    return {
      id: definition.id,
      name: definition.name,
      configured: Boolean(key && accountReady),
      credentialStatus: !key ? "missing" : !accountReady ? "missing_account_id" : "configured",
      freeStatus: definition.id === "openrouter" ? "verified_free_model_ids_only" : "unverified",
      enabled: false,
      defaultModel: env[definition.modelEnv] || definition.defaultModel,
      connectionStatus: "unknown",
      responseTimeMs: null,
      lastSuccessfulTestAt: null,
      lastTestAt: null,
      capabilities: definition.capabilities,
      lastSuccessAt: null,
      lastError: null,
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, failedRequests: 0, successfulRequests: 0 }
    };
  }

  async function refreshOpenRouterModels({ force = false } = {}) {
    if (!force && openRouterCatalogExpiresAt > Date.now()) return openRouterCatalog;
    const key = env.OPENROUTER_API_KEY;
    if (!key) return [];
    const response = await fetchImpl("https://openrouter.ai/api/v1/models", {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw providerError("openrouter", response.status, data);
    openRouterCatalog = (data.data || [])
      .filter(model => typeof model?.id === "string" && model.id.endsWith(":free"))
      .map(model => ({
        id: model.id,
        providerId: "openrouter",
        name: model.name || model.id,
        freeStatus: "verified_free",
        enabled: true,
        capabilities: model.architecture?.input_modalities?.includes("image")
          ? ["text", "coding", "reasoning", "image"]
          : ["text", "coding", "reasoning"],
        priority: 100
      }));
    openRouterCatalogExpiresAt = Date.now() + 5 * 60 * 1000;
    return openRouterCatalog;
  }

  async function fetchMistralModels() {
    const key = env.MISTRAL_API_KEY;
    if (!key) {
      mistralCatalogStatus = "not_configured";
      mistralCatalogError = null;
      return [];
    }
    try {
      const response = await fetchImpl("https://api.mistral.ai/v1/models", {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15000)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw providerError("mistral", response.status, data);
      if (!Array.isArray(data.data)) throw providerError("mistral", 502, {});
      mistralCatalogStatus = "available";
      mistralCatalogError = null;
      return data.data
        .filter(model => typeof model?.id === "string" && model.capabilities?.completion_chat === true)
        .map(model => ({
          id: model.id,
          providerId: "mistral",
          name: typeof model.name === "string" && model.name ? model.name : model.id,
          freeStatus: "unverified",
          enabled: false,
          capabilities: model.capabilities?.vision === true
            ? ["text", "coding", "reasoning", "image"]
            : ["text", "coding", "reasoning"],
          priority: 100
        }));
    } catch (error) {
      mistralCatalogStatus = "error";
      mistralCatalogError = error.category || "unavailable";
      throw error;
    }
  }

  async function refreshModels() {
    const models = PROVIDER_DEFINITIONS.flatMap(definition => {
      if (definition.id === "openrouter" || definition.id === "mistral") return [];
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
      models.push(...await refreshOpenRouterModels({ force: true }));
    } catch (error) {
      // Keep catalogue refresh explicit and non-destructive; the provider may still be retried by credential tests.
    }
    try {
      models.push(...await fetchMistralModels());
    } catch (error) {
      if (db) {
        await db.run(`UPDATE ai_models SET free_status = 'unverified', enabled = 0, updated_at = CURRENT_TIMESTAMP
          WHERE provider_id = 'mistral'`);
      }
    }
    if (db) {
      for (const model of models) {
        await db.run(`INSERT INTO ai_models (id, provider_id, name, capabilities_json, free_status, enabled, priority, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT (id) DO UPDATE SET provider_id = excluded.provider_id, name = excluded.name,
          capabilities_json = excluded.capabilities_json, updated_at = excluded.updated_at`,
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
        const health = await db.get(`SELECT status, latency_ms AS responseTimeMs, last_check_at AS lastTestAt,
          last_error AS lastError FROM ai_health WHERE provider_id = ?`, [provider.id]);
        const lastSuccess = await db.get(`SELECT created_at AS testedAt, model_id AS modelId
          FROM ai_usage_records WHERE provider_id = ? AND task_type = 'health' AND success = 1
          ORDER BY created_at DESC LIMIT 1`, [provider.id]);
        provider.connectionStatus = health?.status || "unknown";
        provider.responseTimeMs = health?.responseTimeMs === null || health?.responseTimeMs === undefined
          ? null : Number(health.responseTimeMs);
        provider.lastTestAt = health?.lastTestAt || null;
        provider.lastError = health?.lastError || null;
        provider.lastSuccessfulTestAt = lastSuccess?.testedAt || null;
        provider.lastSuccessfulModel = lastSuccess?.modelId || null;
        provider.enabled = provider.connectionStatus === "healthy";
        if (provider.id === "mistral") {
          provider.modelCatalogStatus = mistralCatalogStatus;
          provider.modelCatalogError = mistralCatalogError;
          provider.freeStatus = "unverified_until_zero_cost_eligibility_is_confirmed";
        }
        const verifiedModel = await db.get(`SELECT id FROM ai_models
          WHERE provider_id = ? AND enabled = 1 AND free_status = 'verified_free'
          ORDER BY priority DESC LIMIT 1`, [provider.id]);
        if (verifiedModel) {
          provider.selectedModel = verifiedModel.id;
          provider.freeStatus = provider.id === "openrouter"
            ? "verified_free_model_ids_only"
            : "verified_free_model";
        }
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

  async function eligibleRoute(preference, taskType) {
    const codingOrder = ["qwen", "groq", "google", "nvidia", "openrouter", "cloudflare", "mistral"];
    const uiOrder = ["google", "openrouter", "qwen", "groq", "cloudflare", "nvidia", "mistral"];
    const defaultOrder = ["google", "qwen", "groq", "openrouter", "nvidia", "cloudflare", "mistral"];
    const task = String(taskType || "general").toLowerCase();
    const order = /coding|backend|frontend/.test(task) ? codingOrder
      : /ui|ux/.test(task) ? uiOrder
        : defaultOrder;
    const orderedProviders = order.map(id => PROVIDER_DEFINITIONS.find(item => item.id === id)).filter(Boolean);
    const preferred = preference === "hybrid" ? null : PROVIDER_DEFINITIONS.find(item => item.id === preference);
    const sequence = preferred
      ? [preferred, ...orderedProviders.filter(item => item.id !== preferred.id)]
      : orderedProviders;
    let openRouterModels = [];
    if (env.OPENROUTER_API_KEY) {
      try { openRouterModels = await refreshOpenRouterModels(); } catch {}
    }
    let models = [];
    let assignments = [];
    if (db) {
      models = await db.all(`SELECT id, provider_id AS providerId, capabilities_json AS capabilitiesJson, priority
        FROM ai_models WHERE enabled = 1 AND free_status = 'verified_free'
        ORDER BY priority DESC, id`);
      assignments = await db.all("SELECT agent_id AS agentId, model_id AS modelId FROM ai_model_assignments");
    }
    const available = sequence.flatMap(definition => {
      const key = env[definition.envKey];
      const accountReady = !definition.accountEnv || Boolean(env[definition.accountEnv]);
      if (!key || !accountReady) return [];
      const verified = definition.id === "openrouter"
        ? openRouterModels.filter(model => !db || models.some(saved => saved.id === model.id && saved.providerId === definition.id))
        : models.filter(model => model.providerId === definition.id);
      const taskAssignment = assignments.find(item => item.agentId === taskType);
      const assigned = taskAssignment && verified.find(model => model.id === taskAssignment.modelId);
      const compatible = verified.filter(model => {
        let capabilities = [];
        try { capabilities = JSON.parse(model.capabilitiesJson || "[]"); } catch {}
        return !/image|ui|ux/.test(task) || capabilities.includes("image") || definition.id !== "openrouter";
      });
      const sorted = assigned && compatible.some(model => model.id === assigned.id)
        ? [assigned, ...compatible.filter(model => model.id !== assigned.id)]
        : compatible;
      return sorted.map(model => ({ definition, modelId: model.id }));
    });
    const assignment = assignments.find(item => item.agentId === taskType);
    if (assignment) {
      const assignedRoute = available.find(route => route.modelId === assignment.modelId);
      if (assignedRoute) return [assignedRoute, ...available.filter(route => route.modelId !== assignment.modelId)];
    }
    return available;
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

  async function request(definition, model, messages) {
    if (state.circuitOpenUntil.get(definition.id) > Date.now()) {
      throw providerError(definition.id, 503, { error: "Circuit breaker open" });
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
    let lastFailureCategory = null;
    for (const route of sequence) {
      const { definition, modelId } = route;
      const reserved = await reserveQuota(definition.id);
      if (!reserved) {
        attempts.push({
          provider: definition.id,
          model: modelId,
          status: "quota_exhausted",
          retryable: false,
          checkedAt: new Date().toISOString()
        });
        lastFailureCategory = "quota_exhausted";
        continue;
      }
      try {
        const result = await request(definition, modelId, messages);
        attempts.push({ provider: result.provider, model: result.model, status: "available", checkedAt: new Date().toISOString() });
        await recordUsage({ providerId: result.provider, modelId: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, success: true, taskType });
        if (state.activeProvider && state.activeProvider !== result.provider) {
          await recordFailover({
            previousProvider,
            providerId: result.provider,
            modelId: result.model,
            reason: `Automatic failover after ${lastFailureCategory || "provider change"}`
          });
        } else if (!state.activeProvider) {
          state.activeProvider = result.provider;
          state.activeModel = result.model;
        }
        state.circuitOpenUntil.delete(definition.id);
        return { ...result, providerAttempts: attempts };
      } catch (originalError) {
        const error = originalError.category
          ? originalError
          : providerError(definition.id, null, null, originalError);
        lastFailureCategory = error.category;
        attempts.push({
          provider: definition.id,
          status: error.category || "unavailable",
          httpStatus: error.httpStatus || null,
          retryable: Boolean(error.retryable),
          checkedAt: new Date().toISOString()
        });
        await recordUsage({ providerId: definition.id, modelId, success: false, taskType, errorCategory: error.category });
        if (["rate_limited", "unavailable", "network_failure"].includes(error.category)) {
          state.circuitOpenUntil.set(definition.id, Date.now() + 60 * 1000);
        } else if (error.category === "authentication_failure") {
          state.circuitOpenUntil.set(definition.id, Date.now() + 5 * 60 * 1000);
        }
      } finally {
        releaseQuota(definition.id);
      }
    }
    const categoryPriority = ["authentication_failure", "configuration_invalid", "credits_unavailable", "quota_exhausted", "rate_limited", "network_failure", "unavailable"];
    const category = categoryPriority.find(candidate => attempts.some(attempt => attempt.status === candidate)) || "unavailable";
    const aggregateMessages = {
      authentication_failure: "The provider could not authenticate the configured credentials.",
      configuration_invalid: "The provider rejected the configured model or request configuration.",
      credits_unavailable: "Provider credits or quota are unavailable.",
      quota_exhausted: "The configured daily free-request limit has been reached.",
      rate_limited: "The provider rate limit reached. Try again later.",
      network_failure: "The provider could not be reached.",
      unavailable: "All eligible AI providers are unavailable."
    };
    const error = new Error(aggregateMessages[category]);
    error.provider = "hybrid";
    error.category = category;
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
    if (!env[definition.envKey] || (definition.accountEnv && !env[definition.accountEnv])) {
      const error = new Error("Provider credentials are not configured on the server.");
      error.statusCode = 503;
      error.category = "configuration_missing";
      throw error;
    }
    await loadSettings();
    if (providerId === "mistral") {
      if (!await reserveQuota(providerId)) {
        const error = new Error("The configured daily free-request limit has been reached.");
        error.statusCode = 429;
        error.category = "quota_exhausted";
        throw error;
      }
      const startedAt = Date.now();
      try {
        const models = await fetchMistralModels();
        await recordUsage({ providerId, modelId: "model-catalogue", success: true, taskType: "health" });
        return {
          connected: true,
          providerId,
          modelId: null,
          availableChatModels: models.length,
          responseTimeMs: Date.now() - startedAt,
          testedAt: new Date().toISOString(),
          freeStatus: "unverified",
          detail: "The authenticated model catalogue request succeeded. No inference request was sent."
        };
      } catch (error) {
        const classified = error.category ? error : providerError(providerId, null, null, error);
        await recordUsage({ providerId, modelId: "model-catalogue", success: false, taskType: "health", errorCategory: classified.category });
        throw classified;
      } finally {
        releaseQuota(providerId);
      }
    }
    const route = (await eligibleRoute(providerId, "health")).find(item => item.definition.id === providerId);
    if (!route) {
      const error = new Error("No enabled model verified for free usage is available; no provider request was sent.");
      error.statusCode = 409;
      error.category = "configuration_invalid";
      throw error;
    }
    if (!await reserveQuota(providerId)) {
      const error = new Error("The configured daily free-request limit has been reached.");
      error.statusCode = 429;
      error.category = "quota_exhausted";
      throw error;
    }
    const startedAt = Date.now();
    try {
      const result = await request(definition, route.modelId, [
        { role: "system", content: "Reply with exactly: OK" },
        { role: "user", content: "Provider connectivity test." }
      ]);
      await recordUsage({ providerId, modelId: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens, success: true, taskType: "health" });
      return {
        connected: true,
        providerId,
        modelId: result.model,
        responseTimeMs: Date.now() - startedAt,
        testedAt: new Date().toISOString(),
        freeStatus: providerId === "openrouter" ? "verified_free_model_id" : "verified_free_model",
        detail: "The provider completed a real test request."
      };
    } catch (error) {
      const classified = error.category ? error : providerError(providerId, null, null, error);
      await recordUsage({ providerId, modelId: route.modelId, success: false, taskType: "health", errorCategory: classified.category });
      throw classified;
    } finally {
      releaseQuota(providerId);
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
    return {
      freeTierOnly: true,
      freeQuotaSafetyMarginPercent: 10,
      dailyRequestLimits: Object.fromEntries(PROVIDER_DEFINITIONS.map(provider => [
        provider.id,
        dailyLimit(provider.id)
      ]))
    };
  }

  async function setModelEnabled(modelId, enabled) {
    if (!db) throw new Error("Model settings require database persistence.");
    await loadSettings();
    if (enabled && state.freeOnly) {
      const model = await db.get("SELECT free_status AS freeStatus FROM ai_models WHERE id = ?", [modelId]);
      if (!model || model.freeStatus !== "verified_free") {
        const error = new Error("Only verified free models can be enabled while free-tier-only mode is active.");
        error.statusCode = 409;
        throw error;
      }
    }
    const result = await db.run("UPDATE ai_models SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [enabled ? 1 : 0, modelId]);
    if (result?.changes === 0) {
      const error = new Error("Model was not found.");
      error.statusCode = 404;
      throw error;
    }
  }

  async function setModelFreeVerified(modelId, verified) {
    if (!db) throw new Error("Model verification requires database persistence.");
    await loadSettings();
    const model = await db.get("SELECT provider_id AS providerId FROM ai_models WHERE id = ?", [modelId]);
    if (!model) {
      const error = new Error("Model was not found.");
      error.statusCode = 404;
      throw error;
    }
    if (verified && model.providerId === "openrouter" && !modelId.endsWith(":free")) {
      const error = new Error("OpenRouter models must use the provider's :free model identifier.");
      error.statusCode = 409;
      throw error;
    }
    await db.run(`UPDATE ai_models SET free_status = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [verified ? "verified_free" : "unverified", 0, modelId]);
  }

  async function assignModel(agentId, modelId) {
    if (!db) throw new Error("Model assignments require database persistence.");
    await loadSettings();
    if (!AGENT_ASSIGNMENT_IDS.has(agentId)) {
      const error = new Error("Agent is not supported.");
      error.statusCode = 404;
      throw error;
    }
    if (state.freeOnly) {
      const model = await db.get("SELECT free_status AS freeStatus FROM ai_models WHERE id = ? AND enabled = 1", [modelId]);
      if (!model || model.freeStatus !== "verified_free") {
        const error = new Error("Only enabled, verified-free models can be assigned while free-tier-only mode is active.");
        error.statusCode = 409;
        throw error;
      }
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
    setModelFreeVerified,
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
