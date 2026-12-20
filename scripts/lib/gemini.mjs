/**
 * gemini.mjs — 星核广场（AI 星侠 / lk888）OpenAI 兼容对话接口的最小封装
 *
 * 用到的接口：POST {api_base}/v1/chat/completions（Bearer Key）
 * 实测返回：choices[0].message.content 为正文；同时可能带 reasoning_content（思考过程）。
 * 注意：reasoning 也计入 max_tokens，给少了会出现 "content 为空、只有思考过程"，因此默认给足 8192，
 * 遇到空正文会自动加大预算重试一次。
 *
 * 配置（环境变量，密钥不要写进仓库）：
 *   XINGHE_API_KEY    星核广场 API Key（客户仓库放 GitHub Secrets）
 *   XINGHE_API_BASE   可选，默认 https://api.lk888.ai/api
 *   XINGHE_MODEL      可选，默认 gem-4-neon（小语种写稿/本地化质量更好；批量任务可换 flash 系列省算力）
 *   XINGHE_KEY_FILE   可选，本机调试时指向数字人工厂的 data/workbench.json（读取里面的 api_base / api_key）
 */
import fs from "node:fs/promises";

const DEFAULT_API_BASE = "https://api.lk888.ai/api";
const DEFAULT_MODEL = "gem-4-neon";

function clean(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/** 读取星核广场配置；返回 { ok, missing, apiKey, apiBase, model, keyFileError }（永远不回显密钥）。 */
export async function resolveGeminiConfig(env = process.env) {
  let apiKey = clean(env.XINGHE_API_KEY || env.LK888_API_KEY);
  let apiBase = clean(env.XINGHE_API_BASE);
  const keyFile = clean(env.XINGHE_KEY_FILE);
  let keyFileError = "";
  if ((!apiKey || !apiBase) && keyFile) {
    try {
      const doc = JSON.parse(await fs.readFile(keyFile, "utf8"));
      if (!apiKey) apiKey = clean(doc.api_key || doc.apiKey);
      if (!apiBase) apiBase = clean(doc.api_base || doc.apiBase);
    } catch (error) {
      keyFileError = `读取 XINGHE_KEY_FILE 失败：${String(error?.message || error).slice(0, 120)}`;
    }
  }
  const config = {
    apiKey,
    apiBase: (apiBase || DEFAULT_API_BASE).replace(/\/+$/, ""),
    model: clean(env.XINGHE_MODEL) || DEFAULT_MODEL,
    keyFileError,
  };
  const missing = [];
  if (!config.apiKey) missing.push("XINGHE_API_KEY");
  return { ...config, ok: missing.length === 0, missing };
}

/** 从模型输出里抠出 JSON（容忍 ```json 代码块与前后寒暄）。 */
export function extractJson(raw) {
  let text = clean(raw);
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const candidates = [text];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  let lastError = null;
  for (const item of candidates) {
    if (!item) continue;
    try {
      return JSON.parse(item);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`模型输出不是合法 JSON（${String(lastError?.message || "空内容").slice(0, 100)}）`);
}

function retryableError(error) {
  const message = String(error?.message || "");
  if (error?.code === "EMPTY_CONTENT") return true;
  if (/星核广场接口返回 (429|5\d\d)/.test(message)) return true;
  if (error?.name === "TypeError" || error?.name === "AbortError") return true;
  return false;
}

/** 单次对话请求（不重试）。返回 { content, finishReason, usage, model }。 */
export async function geminiChat({
  messages,
  config,
  fetchImpl = globalThis.fetch,
  timeoutMs = 240000,
  maxTokens = 8192,
  temperature = 0.25,
} = {}) {
  if (!config?.apiKey) throw new Error("缺少星核广场 API Key");
  if (typeof fetchImpl !== "function") throw new Error("当前 Node 环境不支持 fetch");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${config.apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`星核广场接口返回 ${response.status}：${raw.slice(0, 200)}`);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("星核广场接口返回的不是 JSON");
    }
    const message = data?.choices?.[0]?.message || {};
    const content = clean(message.content);
    const finishReason = clean(data?.choices?.[0]?.finish_reason);
    if (!content) {
      const hasReasoning = Boolean(clean(message.reasoning_content));
      const error = new Error(
        hasReasoning || finishReason === "length"
          ? "模型只输出了思考过程/被长度截断，没有给出正文"
          : "模型返回内容为空",
      );
      error.code = "EMPTY_CONTENT";
      error.finishReason = finishReason;
      throw error;
    }
    return { content, finishReason, usage: data?.usage || null, model: data?.model || config.model };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`星核广场接口超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 带重试的对话请求：网络抖动 / 429 / 5xx / 只有思考过程（自动加大预算）时重试。 */
export async function geminiAsk({
  messages,
  config,
  fetchImpl = globalThis.fetch,
  retries = 2,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ...rest
} = {}) {
  let lastError = null;
  let maxTokens = rest.maxTokens || 8192;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await geminiChat({ messages, config, fetchImpl, ...rest, maxTokens });
    } catch (error) {
      lastError = error;
      if (attempt >= retries || !retryableError(error)) break;
      if (error?.code === "EMPTY_CONTENT") maxTokens = Math.min(maxTokens * 2, 16384);
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastError;
}
