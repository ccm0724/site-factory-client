#!/usr/bin/env node
/**
 * onboard_intake.mjs — 「官网 + 业务介绍 PPTX/资料」自动拆解 → 建站配置草稿 + 缺项清单
 *
 * 客户只给「官网 URL + PPTX/文档/图片」，这一步自动完成：
 *   1) 拆解官网（同源 ≤6 页）与 content/materials/ 里的 PPTX/docx/xlsx/文本/图片（含 PPTX 内嵌图片）
 *   2) 规则识别（邮箱 / 电话 / 认证 / 年限 / 成立年 / 主色 / 主视觉图）
 *      + 可选 LLM 拆解（星核广场 DeepSeek-V4.1-Flash，DEEPSEEK_API_KEY / XINGHE_API_KEY；每条必须给原文逐字证据 + 数字必须在原文出现，否则丢弃）
 *   3) 与 client.config.yaml 里你已经填的值合并（已有的永远不覆盖）
 *   4) 产出 state/onboard_plan.json（机器读）+ state/onboard_missing.md（给人看的缺项清单）
 *      --apply ：把拆解结果填进 client.config.yaml 的空项（保留注释；products 只在为空时写入）
 *      --build ：若配置已齐全，直接调用 client_setup 建站；缺项则列出清单并退出码 2
 *
 * 用法：
 *   node scripts/onboard_intake.mjs --url https://www.acme.com --lang es-MX [--site acme-mx] \
 *     [--materials content/materials] [--offline] [--allow-local] [--no-llm] [--apply] [--build] [--json]
 *
 * 红线：不编造事实。缺的字段不猜，进「缺项清单」等客户补充；LLM 输出的每条都要过原文证据 + 数字锚定校验。
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument, isMap } from "yaml";
import { parseArgs } from "./lib/site_factory_core.mjs";
import { collectIntake, DEFAULT_ROOT, MATERIALS_SUBDIR } from "./intake_profile.mjs";
import { SUPPORTED_LANGS as REGISTRY_LANGS, getLanguage, languageName, nameZh, suffixFor, uiFor } from "./lib/languages.mjs";
import { missingTrustFields, stripTrustEvidence, trustLedgerFromDraft } from "./lib/trust_intake.mjs";
import { applyLocalizedChangesToDoc, cjkLocalizeCandidates, translateCjkConfig } from "./lib/translate_config.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SUPPORTED_LANGS = REGISTRY_LANGS;
export const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const PROJECT_RE = /^[a-z0-9](?:[a-z0-9-]{1,51}[a-z0-9])$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+\d][\d\s().-]{5,}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const LLM_CORPUS_LIMIT = 9000;
const LLM_CORPUS_PER_SOURCE = 3200;

const text = (value) => (value === undefined || value === null ? "" : String(value).trim());

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isEmptyValue(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return !value.trim();
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

function getPath(obj, dotPath) {
  let cur = obj;
  for (const key of String(dotPath).split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Lowercase, strip diacritics & punctuation — for evidence/substring grounding. */
export function compactText(input) {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, (ch) => (ch === "Đ" ? "D" : "d"))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function extractNumbers(value) {
  return [...String(value ?? "").matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => m[0].replace(/[.,]/g, ""));
}

function slugifyAscii(value, fallback = "") {
  const cleaned = String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return cleaned.length >= 2 ? cleaned : fallback;
}

export function deriveSiteId(host, lang = "") {
  const label = String(host || "").toLowerCase().replace(/^www\./, "").split(".")[0] || "";
  let base = slugifyAscii(label, "site").slice(0, 30);
  const suffix = suffixFor(lang);
  let id = suffix ? `${base}-${suffix}` : base;
  if (id.length < 3) id = `${id}-site`;
  id = id.replace(/-+$/g, "");
  if (id.length < 3) id = "acme-site";
  return id.slice(0, 40).replace(/-+$/g, "");
}

function cleanTitle(raw) {
  const s = String(raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const first = s.split(/\s+[|–—]\s+|\s+-\s+|\s*｜\s*/)[0].trim();
  const picked = first.length >= 2 && first.length <= 80 ? first : s.slice(0, 80);
  return picked;
}

export function deriveBrand(name) {
  const s = String(name || "").trim();
  if (!s) return "";
  const first = s.split(/\s+/)[0].replace(/[,.;:]+$/g, "");
  if (/^[A-Za-z0-9&.'-]{2,20}$/.test(first)) return first;
  if (/^[\p{L}\p{N}]{2,12}$/u.test(s)) return s;
  return "";
}

function ctaFor(lang) {
  return uiFor(lang).cta || "Solicitar cotización →";
}

/* ------------------------------------------------------------------ */
/* Reading existing config                                             */
/* ------------------------------------------------------------------ */

export async function readClientConfig(root) {
  const file = path.join(root, "client.config.yaml");
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { file, raw: "", config: {}, exists: false };
  }
  if (!raw.trim()) return { file, raw, config: {}, exists: true };
  let config;
  try {
    config = parseYaml(raw) || {};
  } catch (error) {
    throw new Error(`client.config.yaml 格式写错了（YAML 解析失败）：${String(error?.message || error).slice(0, 200)}`);
  }
  if (!isPlainObject(config)) throw new Error("client.config.yaml 内容格式不对：需要是一个 YAML 对象");
  return { file, raw, config, exists: true };
}

function existingProducts(rawProducts) {
  const list = Array.isArray(rawProducts) ? rawProducts : [];
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const name = text(item.name);
    const bullets = (Array.isArray(item.bullets) ? item.bullets : []).map(text).filter(Boolean);
    if (!name || !bullets.length) continue;
    out.push({
      sku: text(item.sku) || slugifyAscii(item.name_en || name, `product-${out.length + 1}`),
      name,
      name_en: text(item.name_en) || name,
      tag: text(item.tag),
      bullets,
      image: text(item.image),
      cta: text(item.cta) || "",
      status: text(item.status) || "active",
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* LLM prompt & grounded validation                                    */
/* ------------------------------------------------------------------ */

export function buildCorpusForLlm(texts = {}) {
  const sources = [...(texts.pages || []), ...(texts.docs || [])]
    .map((item) => ({ source: item.source || "", text: String(item.text || "").replace(/\r\n/g, "\n").trim() }))
    .filter((item) => item.text.length > 0);
  const chunks = [];
  let total = 0;
  for (const item of sources) {
    const piece = item.text.slice(0, LLM_CORPUS_PER_SOURCE);
    if (total + piece.length > LLM_CORPUS_LIMIT) {
      const remain = LLM_CORPUS_LIMIT - total;
      if (remain > 200) chunks.push(`[来源: ${item.source}]\n${piece.slice(0, remain)}`);
      break;
    }
    chunks.push(`[来源: ${item.source}]\n${piece}`);
    total += piece.length;
  }
  return chunks.join("\n\n");
}

export function buildLlmPrompt({ lang, corpus }) {
  const targetLang = (getLanguage(lang) || getLanguage("es-MX"));
  const targetLabel = `${targetLang.name_zh} ${targetLang.locale_name}`;
  const system = [
    "你是外贸独立站资料整理助手。只根据用户提供的「官网与业务资料原文」提取建站配置，严禁编造。",
    "只输出一个 JSON 对象（不要 markdown 代码块、不要解释）。结构：",
    "{",
    '  "name": {"value": "公司/站点展示名", "evidence": "原文逐字引用"},',
    '  "brand": {"value": "品牌短名（≤20字符）", "evidence": "..."},',
    '  "product": {"value": "主打产品/品类", "evidence": "..."},',
    '  "market": {"value": "目标客户/应用市场", "evidence": "..."},',
    '  "origin": {"value": "公司/工厂所在地", "evidence": "..."},',
    '  "sector": {"value": "行业描述关键词（2-6 个词）", "evidence": "..."},',
    '  "years": {"value": 12, "evidence": "..."},',
    '  "lead_time": {"value": "如 15–30 días", "evidence": "..."},',
    '  "capacity": {"value": "如 300+ proyectos", "evidence": "..."},',
    '  "certification": {"value": "如 ISO 9001", "evidence": "..."},',
    '  "response": {"value": "如 24 h", "evidence": "..."},',
    '  "email": {"value": "...", "evidence": "..."},',
    '  "phone": {"value": "...", "evidence": "..."},',
    '  "strengths": [{"value": "...", "evidence": "..."}],',
    '  "products": [{"name": "...", "name_en": "...", "tag": "...", "bullets": ["..."], "evidence": "..."}],',
    '  "trust": {',
    '    "legal_name": {"value": "法定公司全称（含 Co., Ltd / S.A. de C.V. 等）", "evidence": "..."},',
    '    "founded": {"value": "成立年份，如 2006", "evidence": "..."},',
    '    "address": {"value": "详细地址", "evidence": "..."},',
    '    "whatsapp": {"value": "+52 ...", "evidence": "..."},',
    '    "certifications": [{"name": "ISO 9001", "number": "证书编号", "issuer": "发证机构", "valid_until": "2028-06-30", "evidence": "..."}],',
    '    "warranty": {"period": "...", "coverage": "...", "exclusions": "...", "evidence": "..."},',
    '    "cases": [{"country": "...", "industry": "...", "capacity_m3d": "...", "process": "...", "result": "...", "year": "2025", "evidence": "..."}],',
    '    "testing": [{"title": "...", "summary": "...", "year": "2025", "evidence": "..."}],',
    '    "team": [{"name": "...", "role": "...", "evidence": "..."}],',
    '    "quality_notes": [{"value": "...", "evidence": "..."}],',
    '    "same_as": [{"value": "https://... 官网/社媒主页", "evidence": "..."}]',
    "  }",
    "}",
    `规则：`,
    `- 每个字段的 evidence 必须从原文逐字复制（连续片段，不能改写、不能加省略号）；找不到原文依据的字段直接不输出（不要输出 null 或猜测）。`,
    `- 数字、型号、认证编号、年限、交期、产能、响应时间必须来自原文；原文没有的不要写。`,
    `- 所有 value 用 ${targetLabel}（语言代码 ${targetLang.code}）书写（原文是其他语言时翻译成该语言，数字/型号/认证保持原样）；evidence 保持原文语言。`,
    "- products 提取 2–6 个真实产品，每个给 1–4 条 bullets（保留原文数字/参数）；没有产品信息就不输出 products。",
    "- strengths 最多 4 条，只写原文明确提到的优势。",
    "- trust 只提取原文明确写出的公司主体、认证、质保、客户案例、检测/试验、团队信息；原文没写的子字段直接省略（不要猜证书编号/发证机构/日期）；cases 每条至少要有 country、industry、result；certifications 的 number/issuer/valid_until 原文没有就省略。",
  ].join("\n");
  const user = `目标语言：${targetLabel}（${targetLang.code}）\n\n【官网与业务资料原文】\n${corpus}`;
  return { system, user };
}

function parseJsonLoose(raw) {
  let s = String(raw || "").trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    return JSON.parse(s);
  } catch {
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callDeepSeekJson({ system, user, env = process.env, fetchImpl = globalThis.fetch }) {
  const key = text(env.DEEPSEEK_API_KEY) || text(env.XINGHE_API_KEY);
  if (!key) return null;
  const base = String(env.RADAR_LLM_BASE || "https://api.lk888.ai/api/v1").replace(/\/+$/, "");
  const model = String(env.RADAR_LLM_MODEL || "deepseek-v4.1-flash");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}${payload?.error?.message ? `：${String(payload.error.message).slice(0, 120)}` : ""}`);
    const content = payload?.choices?.[0]?.message?.content || "";
    return parseJsonLoose(content);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keep only LLM values backed by verbatim evidence in the source text, and whose digits
 * also appear in the source. Anything ungrounded is dropped and reported in `rejected`.
 */
export function validateLlmProposal(raw, corpusCompact, { lang: _lang = "" } = {}) {
  const clean = {};
  const rejected = [];
  if (!raw || typeof raw !== "object") return { clean, rejected };

  const normalizeValue = (value) => {
    if (typeof value === "number") return String(value);
    if (typeof value !== "string") return "";
    return value.replace(/\s+/g, " ").trim();
  };
  const grounded = (evidence) => {
    const e = compactText(evidence);
    return e.length >= 6 && corpusCompact.includes(e);
  };
  const numbersGrounded = (value) => extractNumbers(value).every((n) => corpusCompact.includes(n));

  const take = (key, options = {}) => {
    const entry = raw[key];
    if (entry === undefined || entry === null) return;
    const { maxLen = 160, pattern = null, numericGuard = true, numeric = false } = options;
    if (!isPlainObject(entry)) {
      rejected.push({ key, reason: "格式不对" });
      return;
    }
    let value = normalizeValue(entry.value);
    if (!value) {
      rejected.push({ key, reason: "空值" });
      return;
    }
    if (numeric) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0 || n > 200) {
        rejected.push({ key, reason: "不是有效数字" });
        return;
      }
      value = n;
    } else if (value.length > maxLen) {
      value = value.slice(0, maxLen).trim();
    }
    const evidence = text(entry.evidence);
    if (!grounded(evidence)) {
      rejected.push({ key, reason: "证据不在原文中" });
      return;
    }
    if (numericGuard && !numbersGrounded(String(value))) {
      rejected.push({ key, reason: "数字不在原文中" });
      return;
    }
    if (pattern && !pattern.test(String(value))) {
      rejected.push({ key, reason: "格式不对" });
      return;
    }
    clean[key] = { value, evidence };
  };

  take("name", { maxLen: 120 });
  take("brand", { maxLen: 40 });
  take("product", { maxLen: 120 });
  take("market", { maxLen: 160 });
  take("origin", { maxLen: 120 });
  take("sector", { maxLen: 160 });
  take("years", { numeric: true });
  take("lead_time", { maxLen: 60 });
  take("capacity", { maxLen: 60 });
  take("certification", { maxLen: 60 });
  take("response", { maxLen: 60 });
  take("email", { maxLen: 120, pattern: EMAIL_RE });
  take("phone", { maxLen: 60, pattern: PHONE_RE });

  // strengths
  if (Array.isArray(raw.strengths)) {
    const out = [];
    for (const [idx, entry] of raw.strengths.slice(0, 6).entries()) {
      if (!isPlainObject(entry)) continue;
      const value = normalizeValue(entry.value);
      const evidence = text(entry.evidence);
      if (!value || !grounded(evidence) || !numbersGrounded(value)) {
        rejected.push({ key: `strengths[${idx}]`, reason: value ? "证据或数字不在原文中" : "空值" });
        continue;
      }
      out.push({ value: value.slice(0, 140), evidence });
      if (out.length >= 4) break;
    }
    if (out.length) clean.strengths = out;
  }

  // products
  if (Array.isArray(raw.products)) {
    const out = [];
    const seen = new Set();
    for (const [idx, entry] of raw.products.slice(0, 8).entries()) {
      if (!isPlainObject(entry)) continue;
      const name = normalizeValue(entry.name).slice(0, 140);
      const nameEn = normalizeValue(entry.name_en || entry.name).slice(0, 140);
      const tag = normalizeValue(entry.tag).slice(0, 50);
      const bullets = (Array.isArray(entry.bullets) ? entry.bullets : [])
        .map((item) => normalizeValue(item).slice(0, 180))
        .filter(Boolean)
        .slice(0, 4);
      const evidence = text(entry.evidence);
      if (!name || !bullets.length) {
        rejected.push({ key: `products[${idx}]`, reason: "缺产品名或卖点" });
        continue;
      }
      if (!grounded(evidence)) {
        rejected.push({ key: `products[${idx}]`, reason: "证据不在原文中" });
        continue;
      }
      if (!numbersGrounded([name, tag, ...bullets].join(" "))) {
        rejected.push({ key: `products[${idx}]`, reason: "数字不在原文中" });
        continue;
      }
      const dedupe = compactText(name);
      if (!dedupe || seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ name, name_en: nameEn || name, tag, bullets, evidence });
      if (out.length >= 6) break;
    }
    if (out.length) clean.products = out;
  }

  // trust ledger proposals (grounded fields for /about/ /quality/ /cases/ /factory/)
  const trustCheck = validateTrustProposal(raw.trust, corpusCompact);
  if (Object.keys(trustCheck.clean).length) clean.trust = trustCheck.clean;
  for (const item of trustCheck.rejected) rejected.push({ key: `trust.${item.key}`, reason: item.reason });

  return { clean, rejected };
}

const TRUST_SUFFIX_RE = /(?:Co\.,?\s?Ltd\.?|Company\s+Limited|Pte\.?\s?Ltd\.?|Pty\.?\s?Ltd\.?|S\.A\.S\.?|S\.A\.(?:\s+de\s+C\.V\.)?|S\.L\.U\.?|S\.L\.?|S\.p\.A\.|S\.r\.l\.?|S\.R\.L\.?|B\.V\.?|GmbH|L\.L\.C\.?|LLC|Inc\.?|Incorporated|Corp\.?|Corporation|Limited|Ltda\.?|PLC|JSC|股份有限公司|有限责任公司|有限公司)$/i;
const TRUST_DATE_RE = /^(?:19|20)\d{2}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;
const TRUST_YEAR_RE = /^(?:19|20)\d{2}$/;
const TRUST_URL_RE = /^https?:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[^\s]*)?$/;

/**
 * Validate LLM-proposed trust ledger fields: every value needs verbatim evidence in the source corpus
 * and all digits must appear in the source; malformed entries are dropped and reported.
 */
export function validateTrustProposal(rawTrust, corpusCompact) {
  const clean = {};
  const rejected = [];
  if (!isPlainObject(rawTrust)) return { clean, rejected };
  const grounded = (evidence) => {
    const e = compactText(evidence);
    return e.length >= 6 && corpusCompact.includes(e);
  };
  const numbersGrounded = (value) => extractNumbers(value).every((n) => corpusCompact.includes(n));
  const str = (value, max = 120) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const plain = (entry, { max = 120, pattern = null, numericGuard = true } = {}) => {
    if (!isPlainObject(entry)) return null;
    const value = str(entry.value, max);
    const evidence = text(entry.evidence);
    if (!value || !grounded(evidence)) return null;
    if (numericGuard && !numbersGrounded(value)) return null;
    if (pattern && !pattern.test(value)) return null;
    return { value, evidence };
  };
  const take = (target, key, opts) => {
    const hit = plain(rawTrust[key], opts);
    if (hit) target[key] = hit;
  };
  const entity = {};
  const contacts = {};
  take(entity, "legal_name", { max: 90, pattern: TRUST_SUFFIX_RE });
  take(entity, "founded", { max: 4, pattern: TRUST_YEAR_RE });
  take(entity, "address", { max: 160 });
  take(contacts, "whatsapp", { max: 40, pattern: /^\+?\d[\d\s\-()]{6,}$/ });
  if (Object.keys(entity).length) clean.entity = entity;
  if (Object.keys(contacts).length) clean.contacts = contacts;

  const items = (key, limit) => (Array.isArray(rawTrust[key]) ? rawTrust[key].slice(0, limit) : []);

  const certs = [];
  for (const [idx, item] of items("certifications", 8).entries()) {
    if (!isPlainObject(item)) continue;
    const name = str(item.name, 60);
    const evidence = text(item.evidence);
    if (!name || !grounded(evidence)) {
      rejected.push({ key: `certifications[${idx}]`, reason: name ? "证据不在原文中" : "缺名称" });
      continue;
    }
    const cert = { name, evidence };
    for (const [field, pattern, max] of [["number", /^[A-Za-z0-9][A-Za-z0-9\-/]{2,25}$/, 26], ["issuer", null, 60], ["valid_until", TRUST_DATE_RE, 10]]) {
      const value = str(item[field], max);
      if (!value) continue;
      if (pattern && !pattern.test(value)) { rejected.push({ key: `certifications[${idx}].${field}`, reason: "格式不对" }); continue; }
      if (!numbersGrounded(value)) { rejected.push({ key: `certifications[${idx}].${field}`, reason: "数字不在原文中" }); continue; }
      cert[field] = value;
    }
    certs.push(cert);
  }
  if (certs.length) clean.certifications = certs;

  if (isPlainObject(rawTrust.warranty)) {
    const evidence = text(rawTrust.warranty.evidence);
    if (grounded(evidence)) {
      const out = { evidence };
      for (const field of ["period", "coverage", "exclusions"]) {
        const value = str(rawTrust.warranty[field], 140);
        if (value && numbersGrounded(value)) out[field] = value;
      }
      if (out.period || out.coverage || out.exclusions) clean.warranty = out;
      else rejected.push({ key: "warranty", reason: "缺有效字段" });
    } else {
      rejected.push({ key: "warranty", reason: "证据不在原文中" });
    }
  }

  const cases = [];
  for (const [idx, item] of items("cases", 8).entries()) {
    if (!isPlainObject(item)) continue;
    const row = {};
    for (const [field, max] of [["country", 40], ["industry", 60], ["capacity_m3d", 40], ["process", 80], ["result", 120], ["year", 4]]) {
      const value = str(item[field], max);
      if (value) row[field] = value;
    }
    if (!row.country || !row.industry || !row.result) { rejected.push({ key: `cases[${idx}]`, reason: "缺国家/行业/结果" }); continue; }
    const evidence = text(item.evidence);
    if (!grounded(evidence)) { rejected.push({ key: `cases[${idx}]`, reason: "证据不在原文中" }); continue; }
    if (!numbersGrounded(Object.values(row).join(" "))) { rejected.push({ key: `cases[${idx}]`, reason: "数字不在原文中" }); continue; }
    if (row.year && !TRUST_YEAR_RE.test(row.year)) delete row.year;
    cases.push({ ...row, evidence });
  }
  if (cases.length) clean.cases = cases;

  const testing = [];
  for (const [idx, item] of items("testing", 5).entries()) {
    if (!isPlainObject(item)) continue;
    const title = str(item.title, 80);
    const summary = str(item.summary, 140);
    const evidence = text(item.evidence);
    if (!title || !summary || !grounded(evidence) || !numbersGrounded(`${title} ${summary}`)) {
      rejected.push({ key: `testing[${idx}]`, reason: "缺内容或证据不在原文中" });
      continue;
    }
    const row = { title, summary, evidence };
    const year = str(item.year, 4);
    if (TRUST_YEAR_RE.test(year)) row.year = year;
    testing.push(row);
  }
  if (testing.length) clean.testing = testing;

  const team = [];
  for (const [idx, item] of items("team", 6).entries()) {
    if (!isPlainObject(item)) continue;
    const name = str(item.name, 60);
    const role = str(item.role, 60);
    const evidence = text(item.evidence);
    if (!name || !grounded(evidence) || !numbersGrounded(`${name} ${role}`)) {
      rejected.push({ key: `team[${idx}]`, reason: "缺姓名或证据不在原文中" });
      continue;
    }
    team.push({ name, role, evidence });
  }
  if (team.length) clean.team = team;

  const notes = [];
  for (const [idx, item] of items("quality_notes", 6).entries()) {
    const note = plain(item, { max: 140 });
    if (note) notes.push(note);
    else rejected.push({ key: `quality_notes[${idx}]`, reason: "缺内容或证据不在原文中" });
  }
  if (notes.length) clean.quality_notes = notes;

  const sameAs = [];
  for (const [idx, item] of items("same_as", 5).entries()) {
    const entry = typeof item === "string" ? { value: item, evidence: item } : item;
    if (!isPlainObject(entry)) continue;
    const value = str(entry.value, 160).replace(/\/+$/, "");
    const evidence = text(entry.evidence);
    if (!TRUST_URL_RE.test(value) || !grounded(evidence) || !numbersGrounded(value)) {
      rejected.push({ key: `same_as[${idx}]`, reason: "不是有原文依据的网址" });
      continue;
    }
    if (!sameAs.some((x) => x.value.toLowerCase() === value.toLowerCase())) sameAs.push({ value, evidence });
  }
  if (sameAs.length) clean.same_as = sameAs;

  return { clean, rejected };
}

/* ------------------------------------------------------------------ */
/* Rule-based extraction                                               */
/* ------------------------------------------------------------------ */

function collectCandidates(report) {
  const candidates = Array.isArray(report?.profile_candidates) ? report.profile_candidates : [];
  const valuesOf = (field) => {
    const seen = new Set();
    const out = [];
    for (const item of candidates) {
      if (item.field !== field) continue;
      const value = text(item.value);
      if (!value || seen.has(value.toLowerCase())) continue;
      seen.add(value.toLowerCase());
      out.push({ value, evidence: Array.isArray(item.evidence) ? item.evidence : [] });
    }
    return out;
  };
  return { valuesOf, candidates };
}

function rulesFromReport(report, now) {
  const { valuesOf, candidates } = collectCandidates(report);
  const rule = {};
  const nameHint = valuesOf("company.name_hint")[0];
  const titleHint = valuesOf("company.website_title")[0];
  if (nameHint) rule.name = nameHint;
  else if (titleHint) {
    const cleaned = cleanTitle(titleHint.value);
    if (cleaned) rule.name = { value: cleaned, evidence: titleHint.evidence };
  }
  const emails = valuesOf("contacts.email_hint").filter((item) => EMAIL_RE.test(item.value));
  if (emails.length) rule.email = emails[0];
  const phones = valuesOf("contacts.phone_hint").filter((item) => PHONE_RE.test(item.value));
  if (phones.length) rule.phone = phones[0];
  const certs = valuesOf("company.certifications_hint").map((item) => item.value);
  if (certs.length) {
    const primary = certs.find((value) => /^ISO\s?9001/i.test(value)) || certs[0];
    const evidence = valuesOf("company.certifications_hint").find((item) => item.value === primary)?.evidence || [];
    rule.certification = { value: primary, evidence };
    rule.certifications = certs;
  }
  for (const item of candidates) {
    if (item.field === "company.years_hint") {
      const years = Number.parseInt(item.value, 10);
      if (Number.isFinite(years) && years >= 1 && years <= 200) {
        rule.years = { value: years, evidence: Array.isArray(item.evidence) ? item.evidence : [] };
        break;
      }
    }
  }
  if (!rule.years) {
    for (const item of candidates) {
      if (item.field !== "company.founded_hint") continue;
      const match = String(item.value).match(/\b(19|20)\d{2}\b/);
      if (!match) continue;
      const year = Number(match[0]);
      if (year < 1850 || year > now.getFullYear()) continue;
      const years = now.getFullYear() - year;
      if (years >= 1 && years <= 200) {
        rule.years = { value: years, evidence: Array.isArray(item.evidence) ? item.evidence : [] };
        rule.founded = { value: String(year), evidence: Array.isArray(item.evidence) ? item.evidence : [] };
        break;
      }
    }
  }
  const themeColor = text(report?.brand_hints?.theme_color);
  if (COLOR_RE.test(themeColor)) rule.primary_color = { value: themeColor, evidence: [] };
  return rule;
}

/* ------------------------------------------------------------------ */
/* Plan builder                                                        */
/* ------------------------------------------------------------------ */

const HOW_CONFIG = "在 client.config.yaml 对应位置填好后提交到 main（会自动重新拆解并继续建站）";
const HOW_MATERIALS = "把包含这项信息的资料（PPTX/文档/文字/图片）放到 content/materials/ 后提交到 main，或在开通页 / client.config.yaml 里直接填好（中文会自动翻译成目标语言）";

const MISSING_DEFS = [
  ["site.name", "站点/公司展示名", "站点/公司展示名（如 ACME Soluciones Industriales；可直接填中文，提交后自动翻译）", HOW_CONFIG],
  ["site.brand", "品牌短名", "品牌短名（如 ACME，会加在网页标题后面；可直接填中文，提交后自动翻译）", HOW_CONFIG],
  ["site.project", "Cloudflare 项目名", "Cloudflare Pages 项目名（小写字母/数字/连字符，需全球唯一）", HOW_CONFIG],
  ["site.product", "主打产品/品类", "主打产品/品类（可直接填中文，提交后自动翻译成目标语言；如 bombas industriales）", HOW_MATERIALS],
  ["site.market", "目标客户/市场", "目标客户/应用市场（可直接填中文，提交后自动翻译成目标语言；如 plantas de agua en México）", HOW_MATERIALS],
  ["site.origin", "所在地", "公司/工厂所在地（可直接填中文，提交后自动翻译成目标语言；如 浙江杭州 / Monterrey, México）", HOW_MATERIALS],
  ["site.years", "行业年限", "行业年限（大于 0 的数字，如 12）", HOW_MATERIALS],
  ["facts.lead_time", "交期", "交期（如 15–30 天；可直接填中文，必须真实）", HOW_MATERIALS],
  ["facts.capacity", "产能/业绩", "产能/业绩（如 年产 300 万 m² 或 200+ proyectos；可直接填中文，必须真实）", HOW_MATERIALS],
  ["facts.certification", "认证", "认证（如 ISO 9001；确实没有就按真实情况写，不要编）", HOW_MATERIALS],
  ["facts.response", "技术响应时间", "技术响应时间（如 24 小时；可直接填中文，必须真实）", HOW_MATERIALS],
];

function proposedValue(proposed, field) {
  return proposed[field]?.value;
}

export async function buildOnboardPlan(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const now = options.now instanceof Date ? options.now : new Date();
  const existingConfig = isPlainObject(options.config) ? options.config : (await readClientConfig(root)).config || {};
  const existingSite = isPlainObject(existingConfig.site) ? existingConfig.site : {};
  const existingCompany = isPlainObject(existingConfig.company) ? existingConfig.company : {};

  const cliUrls = (options.urls || []).map(text).filter(Boolean);
  const configUrl = text(existingConfig.website_url);
  const urls = cliUrls.length ? cliUrls : (configUrl ? [configUrl] : []);
  const lang = text(options.lang || existingSite.lang);
  const materialsDir = options.materialsDir || MATERIALS_SUBDIR;

  const intake = await collectIntake({
    root,
    urls,
    site: text(options.siteId || existingSite.id) || null,
    materialsDir,
    offline: Boolean(options.offline),
    allowLocal: Boolean(options.allowLocal),
    maxPages: options.maxPages,
    maxImages: options.maxImages,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    log: options.log || null,
  });
  const report = intake.report;
  const warnings = [...(report.warnings || [])];

  // ---- 中文填写 → 自动翻译成目标语言（用户缺项直接填中文也能建站） ----
  const localized = { lang: "", model: "", changes: [], rejected: [], skipped: "", error: "" };
  const langForTranslate = SUPPORTED_LANGS.includes(lang) ? lang : "";
  if (langForTranslate) {
    localized.lang = langForTranslate;
    if (options.llm === false && typeof options.translate !== "function") {
      const pendingCjk = cjkLocalizeCandidates(existingConfig);
      if (pendingCjk.length) {
        warnings.push(
          `检测到用中文填写的字段（${pendingCjk.map((item) => item.field).join("、")}），但已关闭 AI（--no-llm），未自动翻译；请改写为目标语言`,
        );
      }
    } else {
      const t = await translateCjkConfig({
        config: existingConfig,
        lang: langForTranslate,
        env: options.env || process.env,
        fetchImpl: options.fetchImpl,
        translate: typeof options.translate === "function" ? options.translate : null,
      });
      localized.model = t.model || "";
      localized.changes = t.changes;
      localized.rejected = t.rejected;
      localized.skipped = t.skipped;
      localized.error = t.error;
      if (t.skipped === "no-key") {
        warnings.push(
          `检测到用中文填写的字段（${t.candidates.map((item) => item.field).join("、")}），但未配置 AI 翻译密钥（XINGHE_API_KEY / DEEPSEEK_API_KEY），已按原文保留；请改写为目标语言后重试`,
        );
      } else if (t.skipped === "empty") {
        warnings.push("中文自动翻译没有返回结果，已按原文保留；请改写为目标语言或重试");
      } else if (t.skipped === "no-lang") {
        warnings.push("未设置目标语言（site.lang），中文填写无法自动翻译；请先选择目标语言");
      }
      if (t.error) warnings.push(`中文自动翻译失败（已按原文保留）：${t.error}`);
      if (t.rejected.length) {
        warnings.push(
          `中文自动翻译有 ${t.rejected.length} 项未采用：` + t.rejected.map((item) => `${item.field}（${item.reason}）`).join("、"),
        );
      }
    }
  }

  // ---- LLM (optional) ----
  const corpusText = buildCorpusForLlm(intake.texts);
  const corpusCompact = compactText([
    ...(intake.texts?.pages || []).map((item) => item.text),
    ...(intake.texts?.docs || []).map((item) => item.text),
  ].join("\n"));
  let llmRaw = null;
  let llmUsed = false;
  let llmError = "";
  let llmModel = "";
  const llmMode = options.llmMode || "auto";
  if (corpusText && options.llm !== false && llmMode !== "off") {
    const prompt = buildLlmPrompt({ lang: SUPPORTED_LANGS.includes(lang) ? lang : "es-MX", corpus: corpusText });
    try {
      if (typeof options.llm === "function") {
        llmRaw = await options.llm({ ...prompt, lang: SUPPORTED_LANGS.includes(lang) ? lang : "es-MX" });
        llmModel = "injected";
        llmUsed = Boolean(llmRaw);
      } else {
        const env = options.env || process.env;
        if (text(env.DEEPSEEK_API_KEY) || text(env.XINGHE_API_KEY)) {
          llmModel = String(env.RADAR_LLM_MODEL || "deepseek-v4.1-flash");
          llmRaw = await callDeepSeekJson({ ...prompt, env, fetchImpl: options.fetchImpl });
          llmUsed = Boolean(llmRaw);
        }
      }
    } catch (error) {
      llmError = String(error?.message || error).slice(0, 200);
    }
  }
  const llmCheck = llmUsed ? validateLlmProposal(llmRaw, corpusCompact, { lang }) : { clean: {}, rejected: [] };
  const llm = llmCheck.clean;
  if (llmCheck.rejected.length) {
    const summary = llmCheck.rejected.slice(0, 6).map((item) => `${item.key}（${item.reason}）`).join("、");
    warnings.push(`AI 候选有 ${llmCheck.rejected.length} 条因缺少原文依据未采用：${summary}`);
  }
  if (llmError) warnings.push(`AI 拆解调用失败（已退回规则识别）：${llmError}`);

  // ---- proposals ----
  const rules = rulesFromReport(report, now);
  const proposed = {};
  const put = (field, value, source, evidence = []) => {
    if (value === undefined || value === null || value === "") return;
    proposed[field] = {
      value,
      source,
      evidence: (Array.isArray(evidence) ? evidence : [evidence]).map(text).filter(Boolean).slice(0, 4),
    };
  };
  const existingAt = (field) => getPath(existingConfig, field);
  const pick = (field, { llmKey = null, rule = null, derived = null, normalize = null, emptyIf = null } = {}) => {
    const cur = existingAt(field);
    if (!(emptyIf ? emptyIf(cur) : isEmptyValue(cur))) {
      put(field, normalize ? normalize(cur) : cur, "existing");
      return;
    }
    if (llmKey && llm[llmKey]) {
      const value = normalize ? normalize(llm[llmKey].value) : llm[llmKey].value;
      if (!isEmptyValue(value)) {
        put(field, value, "llm", [llm[llmKey].evidence]);
        return;
      }
    }
    if (rule && !isEmptyValue(rule.value)) {
      put(field, normalize ? normalize(rule.value) : rule.value, "rule", rule.evidence || []);
      return;
    }
    if (derived && !isEmptyValue(derived.value)) {
      put(field, normalize ? normalize(derived.value) : derived.value, "derived", derived.evidence || []);
    }
  };

  // language
  if (SUPPORTED_LANGS.includes(lang)) {
    put("site.lang", lang, text(options.lang) ? "option" : "existing");
  } else if (lang) {
    warnings.push(`目标语言 "${lang}" 不支持（只支持 ${SUPPORTED_LANGS.join(" / ")}），请在 client.config.yaml 的 site.lang 里改正`);
  }

  // host / site id / project
  const hostRaw = urls[0] || text(report.brand_hints?.official_website) || text(existingSite.domain);
  let host = "";
  try {
    host = new URL(hostRaw.includes("://") ? hostRaw : `https://${hostRaw}`).hostname.replace(/^www\./i, "");
  } catch {
    host = "";
  }
  const idCandidate = text(options.siteId) || (host ? deriveSiteId(host, SUPPORTED_LANGS.includes(lang) ? lang : "") : "");
  if (idCandidate) pick("site.id", { derived: { value: idCandidate }, normalize: (v) => text(v).toLowerCase() });
  const siteIdValue = text(proposedValue(proposed, "site.id"));
  if (siteIdValue && !SITE_ID_RE.test(siteIdValue)) {
    warnings.push(`站点代号 "${siteIdValue}" 不符合格式（小写字母/数字/连字符，3–40 位），请改成如 acme-mx`);
  }
  const suffix = text(options.randomSuffix) || crypto.randomBytes(2).toString("hex");
  const projectCandidate = siteIdValue ? `${siteIdValue}-site-${suffix}`.slice(0, 53).replace(/-+$/g, "") : "";
  pick("site.project", { derived: projectCandidate ? { value: projectCandidate } : null });

  // name / brand
  pick("site.name", {
    llmKey: "name",
    rule: rules.name || null,
  });
  pick("site.brand", {
    llmKey: "brand",
    rule: (() => {
      const brand = deriveBrand(proposedValue(proposed, "site.name") || "");
      return brand ? { value: brand, evidence: [] } : null;
    })(),
  });

  // products (before product field so product can fall back to first product name)
  const existingProductList = existingProducts(existingConfig.products);
  let productList = [];
  let productSource = "";
  let productEvidence = [];
  if (existingProductList.length) {
    productList = existingProductList;
    productSource = "existing";
  } else if (Array.isArray(llm.products) && llm.products.length) {
    const usedSkus = new Set();
    productList = llm.products.map((item, idx) => {
      let sku = slugifyAscii(item.name_en || item.name, `product-${idx + 1}`);
      let unique = sku;
      let n = 2;
      while (usedSkus.has(unique)) {
        unique = `${sku}-${n}`;
        n += 1;
      }
      usedSkus.add(unique);
      return {
        sku: unique,
        name: item.name,
        name_en: item.name_en || item.name,
        tag: item.tag || "",
        bullets: item.bullets,
        image: "",
        cta: ctaFor(lang),
        status: "active",
      };
    });
    productSource = "llm";
    productEvidence = llm.products.map((item) => item.evidence);
  }
  if (productList.length) {
    proposed.products = { value: productList, source: productSource, evidence: productEvidence.slice(0, 4) };
  }

  const firstProductName = productList[0]?.name || "";
  pick("site.product", { llmKey: "product", derived: firstProductName ? { value: firstProductName } : null });
  pick("site.market", { llmKey: "market" });
  pick("site.origin", {
    llmKey: "origin",
    rule: text(existingCompany.location) ? { value: text(existingCompany.location), evidence: [] } : null,
  });
  pick("site.years", {
    llmKey: "years",
    rule: rules.years || null,
    emptyIf: (value) => isEmptyValue(value) || !(Number(value) > 0),
    normalize: (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : "";
    },
  });
  pick("site.email", { llmKey: "email", rule: rules.email || null });
  pick("site.phone", { llmKey: "phone", rule: rules.phone || null });
  pick("site.sector", {
    llmKey: "sector",
    derived: proposedValue(proposed, "site.product") ? { value: proposedValue(proposed, "site.product") } : null,
  });
  pick("site.primary_color", {
    rule: rules.primary_color || null,
    normalize: (v) => (COLOR_RE.test(text(v)) ? text(v) : ""),
  });

  // facts
  pick("facts.lead_time", { llmKey: "lead_time" });
  pick("facts.capacity", { llmKey: "capacity" });
  pick("facts.certification", { llmKey: "certification", rule: rules.certification || null });
  pick("facts.response", { llmKey: "response" });

  // company
  pick("company.name_en", { llmKey: "name", derived: proposedValue(proposed, "site.name") ? { value: proposedValue(proposed, "site.name") } : null });
  pick("company.location", { derived: proposedValue(proposed, "site.origin") ? { value: proposedValue(proposed, "site.origin") } : null });
  const yearsValue = Number(proposedValue(proposed, "site.years")) || 0;
  const foundedDerived = yearsValue > 0 && now.getFullYear() - yearsValue >= 1800
    ? { value: String(now.getFullYear() - yearsValue) }
    : null;
  pick("company.founded", { rule: rules.founded || null, derived: foundedDerived });
  pick("company.certifications", {
    rule: rules.certifications?.length ? { value: rules.certifications, evidence: [] } : null,
    derived: proposedValue(proposed, "facts.certification") ? { value: [proposedValue(proposed, "facts.certification")] } : null,
  });
  pick("company.strengths", {
    rule: Array.isArray(llm.strengths) && llm.strengths.length ? { value: llm.strengths.map((item) => item.value), evidence: llm.strengths.map((item) => item.evidence) } : null,
  });

  // trust ledger fields the rules can't read (cert numbers / cases / warranty / team …) from grounded LLM output
  const llmTrust = stripTrustEvidence(llm.trust || {});
  if (Object.keys(llmTrust).length) {
    const evidence = [];
    const collect = (value) => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (isPlainObject(value)) {
        if (text(value.evidence)) evidence.push(text(value.evidence));
        for (const [key, item] of Object.entries(value)) if (key !== "evidence") collect(item);
      }
    };
    collect(llm.trust);
    put("trust", llmTrust, "llm", evidence.slice(0, 6));
  }

  // website_url (for apply)
  if (urls.length) {
    put("website_url", text(existingConfig.website_url) || urls[0], text(existingConfig.website_url) ? "existing" : "option");
  }

  // ---- missing checklist ----
  const missing = [];
  const recommended = [];
  const valueOf = (field) => proposed[field]?.value;
  if (!SITE_ID_RE.test(text(valueOf("site.id")))) {
    missing.push({ field: "site.id", label: "站点代号", question: "站点代号（小写字母/数字/连字符，3–40 位，如 acme-mx）", how: HOW_CONFIG });
  }
  if (!SUPPORTED_LANGS.includes(text(valueOf("site.lang")))) {
    missing.push({ field: "site.lang", label: "目标语言", question: `目标语言：${SUPPORTED_LANGS.join(" / ")}`, how: HOW_CONFIG });
  }
  for (const [field, label, question, how] of MISSING_DEFS) {
    const raw = valueOf(field);
    if (field === "site.years") {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) missing.push({ field, label, question, how });
      continue;
    }
    if (!text(raw)) missing.push({ field, label, question, how });
  }
  const productCount = Array.isArray(valueOf("products")) ? valueOf("products").length : 0;
  if (productCount < 2) {
    missing.push({
      field: "products",
      label: "产品（至少 2 个）",
      question: productCount
        ? `目前只识别到 ${productCount} 个产品，至少需要 2 个真实产品（每个配 1–3 条规格/卖点，用目标语言写）`
        : "至少需要 2 个真实产品（每个配 1–3 条规格/卖点，用目标语言写）",
      how: HOW_MATERIALS,
    });
  }
  const hero = report.hero || null;
  if (!hero) {
    missing.push({
      field: "hero_image",
      label: "首屏主视觉大图",
      question: "首屏主视觉大图：横版实拍图（宽 ≥1200px、高 ≥480px、≥16KB，JPG/PNG/WebP）",
      how: "把实拍大图（工厂/产线/产品/场景）传到 content/materials/ 后提交到 main",
    });
  }

  if (!text(valueOf("site.email"))) {
    recommended.push({ field: "site.email", label: "联系邮箱", question: "询盘接收邮箱（网站联系区和询盘通知会用到）", how: HOW_CONFIG });
  }
  if (!report.brand_hints?.logo_file) {
    recommended.push({ field: "brand_assets.logo", label: "公司 Logo", question: "公司 Logo（清晰 PNG/JPG，会用在页头和分享卡）", how: "把 Logo 图片放到 content/materials/ 后提交到 main" });
  }
  if (!Array.isArray(valueOf("company.strengths")) || !valueOf("company.strengths").length) {
    recommended.push({ field: "company.strengths", label: "公司优势", question: "2–4 条真实优势（写稿会引用，如“自有工厂，直供价格”）", how: HOW_MATERIALS });
  }

  // ---- trust ledger preview (trust pages + noindex gate for preview sites) ----
  let trustPlan = null;
  if (report.trust_draft) {
    const trustedConfig = {
      ...existingConfig,
      trust: { ...llmTrust, ...(isPlainObject(existingConfig.trust) ? existingConfig.trust : {}) },
    };
    const preview = trustLedgerFromDraft(report.trust_draft, { config: trustedConfig, existing: null });
    const pending = missingTrustFields(preview.trust).filter((item) => item.key !== "last_verified");
    trustPlan = {
      auto: preview.autoPaths,
      pending,
      note: pending.length
        ? "这些信任资料补齐前，站点可以上线：首页/产品/文章/工具照常被收录，只有 /about/ /quality/ /cases/ /factory/ 四个信任页暂以 noindex 上线（若联系信息仍是占位示例，则全站 noindex 直至替换为真实资料）；把证书扫描件 / 案例资料 / 工厂照片视频放进 content/materials/，或在 client.config.yaml 的 trust: 里填好，重新提交即可自动起草"
        : "信任台账必填项已能从现有资料起草齐全；建站后人工核对并运行 node scripts/trust_intake.mjs --site <站点代号> --confirm 写入核验日期，即可解除 4 个信任页的 noindex（首页/产品/文章照常收录）",
    };
  }

  return {
    version: 1,
    generated_at: now.toISOString(),
    lang: text(valueOf("site.lang")),
    urls,
    ready: missing.length === 0,
    proposed,
    missing,
    recommended,
    trust: trustPlan,
    hero: hero ? { file: hero.file, width: hero.width, height: hero.height, role: hero.role, origin: hero.origin } : null,
    assets: {
      total: report.assets?.total || 0,
      by_role: report.assets?.by_role || {},
      logo: report.brand_hints?.logo_file || null,
    },
    sources: {
      websites: (report.sources?.websites || []).map((item) => ({
        start_url: item.start_url,
        status: item.status,
        pages_found: item.pages_found ?? null,
      })),
      files: (report.sources?.files || []).map((item) => ({
        path: item.path,
        kind: item.kind,
        characters: item.characters ?? 0,
        role: item.role || null,
        supported: item.supported ?? null,
      })),
      text_chars: report.totals?.text_chars || 0,
    },
    localized:
      localized.changes.length || localized.rejected.length
        ? { lang: localized.lang, model: localized.model || null, changes: localized.changes, rejected: localized.rejected }
        : null,
    llm: { used: llmUsed, model: llmModel || null, error: llmError || null },
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Apply plan into client.config.yaml (comment-safe)                   */
/* ------------------------------------------------------------------ */

function docSetPath(doc, dotPath, value) {
  const keys = String(dotPath).split(".");
  let parent = doc.contents;
  if (!isMap(parent)) {
    parent = doc.createNode({});
    doc.contents = parent;
  }
  for (let i = 0; i < keys.length - 1; i += 1) {
    let child = parent.get(keys[i], true);
    if (!isMap(child)) {
      child = doc.createNode({});
      parent.set(keys[i], child);
    }
    parent = child;
  }
  parent.set(keys[keys.length - 1], doc.createNode(value));
}

export async function applyPlan(root, plan) {
  const file = path.join(root, "client.config.yaml");
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    raw = "# 客户站配置 — 由 onboard_intake.mjs 根据官网与上传资料自动拆解生成\nversion: 1\nsite: {}\nfacts: {}\ncompany: {}\nproducts: []\nglossary: []\n";
  }
  const doc = parseDocument(raw);
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }
  let applied = 0;
  const proposed = isPlainObject(plan?.proposed) ? plan.proposed : {};
  for (const [field, entry] of Object.entries(proposed)) {
    if (!entry) continue;
    if (field === "products") {
      if (entry.source === "existing") continue;
      const current = doc.toJS()?.products;
      const valid = existingProducts(current);
      if (valid.length) continue;
      if (!Array.isArray(entry.value) || !entry.value.length) continue;
      docSetPath(doc, "products", entry.value);
      applied += 1;
      continue;
    }
    if (entry.source === "existing") continue;
    if (isEmptyValue(entry.value)) continue;
    const current = getPath(doc.toJS() || {}, field);
    const hasCurrent = field === "site.years" ? Number(current) > 0 : !isEmptyValue(current);
    if (hasCurrent) continue;
    docSetPath(doc, field, entry.value);
    applied += 1;
  }
  // 中文填写的字段已被自动翻译成目标语言：把译文写回（仅当配置里仍是中文原值时才覆盖，幂等）
  const localizedApplied = applyLocalizedChangesToDoc(doc, Array.isArray(plan?.localized?.changes) ? plan.localized.changes : []);
  applied += localizedApplied.length;
  // lineWidth: 0 禁止 yaml 库把长值折叠成多行——下游 Python 管线的 lib_yaml.py 是严格单行
  // 解析器，不认折叠续行（实测长俄语描述触发 "unexpected indent at line N" 建站失败）
  const next = doc.toString({ lineWidth: 0 });
  if (next !== raw) await fs.writeFile(file, next, "utf8");
  return { file: "client.config.yaml", applied, changed: next !== raw };
}

/* ------------------------------------------------------------------ */
/* Output files / formatting                                           */
/* ------------------------------------------------------------------ */

const SOURCE_LABELS = {
  existing: "你已填写",
  llm: "AI 拆解",
  rule: "资料识别",
  derived: "自动生成",
  option: "本次指定",
};

function summarizeValue(field, value) {
  if (field === "products" && Array.isArray(value)) {
    return value.map((p) => `${p.name}`).join(" / ");
  }
  if (field === "trust" && isPlainObject(value)) {
    const keys = Object.keys(value);
    return keys.length ? `信任台账（${keys.join(" / ")}）` : "";
  }
  if (field === "website_url") return String(value);
  return String(value);
}

export function formatPlan(plan, { applied = null } = {}) {
  const lines = [];
  const websites = plan.sources?.websites || [];
  const files = plan.sources?.files || [];
  lines.push(
    `[自动拆解] 官网 ${websites.length} 个 / 资料 ${files.length} 份 / 文本 ${plan.sources?.text_chars || 0} 字 / 素材 ${plan.assets?.total || 0} 张` +
      (plan.hero ? `（主视觉：${plan.hero.file}，${plan.hero.width}×${plan.hero.height}）` : "（未找到合格主视觉）"),
  );
  const entries = Object.entries(plan.proposed || {});
  if (entries.length) {
    lines.push(`已得到 ${entries.length} 项配置：`);
    for (const [field, entry] of entries) {
      lines.push(`  · ${field} = ${summarizeValue(field, entry.value)}（${SOURCE_LABELS[entry.source] || entry.source}）`);
    }
  }
  if (plan.localized?.changes?.length) {
    lines.push(`中文输入已自动翻译成 ${plan.localized.lang}：`);
    for (const item of plan.localized.changes) lines.push(`  · ${item.field}：「${item.from}」→「${item.to}」`);
  }
  if (plan.missing?.length) {
    lines.push(`还缺 ${plan.missing.length} 项（补齐后提交会自动继续建站）：`);
    for (const item of plan.missing) lines.push(`  - [ ] ${item.label}：${item.question}`);
  } else {
    lines.push("必填项已齐全，可以直接建站 ✅");
  }
  if (plan.recommended?.length) {
    lines.push("建议补充（不阻塞）：");
    for (const item of plan.recommended) lines.push(`  - [ ] ${item.label}：${item.question}`);
  }
  if (plan.trust) {
    const pending = plan.trust.pending || [];
    lines.push(`信任台账：自动起草 ${plan.trust.auto?.length || 0} 项，${pending.length ? `还缺 ${pending.length} 项（补齐前仅 4 个信任页 noindex，首页/产品/文章正常收录）` : "必填项已齐（建站后人工核对并 --confirm 解除信任页 noindex）"}`);
    for (const item of pending.slice(0, 6)) lines.push(`  - [ ] ${item.key}：${item.label}`);
  }
  for (const warning of plan.warnings || []) lines.push(`! ${warning}`);
  if (applied) {
    lines.push(`已写回 ${applied.file}：填充 ${applied.applied} 项${applied.changed ? "" : "（无变化）"}`);
  }
  if (!plan.ready) {
    lines.push(`下一步：${plan.missing?.[0]?.how || HOW_CONFIG}`);
  } else {
    lines.push("下一步：node scripts/client_setup.mjs（或交给 GitHub Actions 自动建站）");
  }
  return lines.join("\n");
}

export function renderPlanMarkdown(plan) {
  const lines = [];
  lines.push("# 自动拆解结果（系统自动生成；要改资料请改 `client.config.yaml` 或往 `content/materials/` 补传资料）");
  lines.push("");
  lines.push(`- 生成时间：${plan.generated_at}`);
  lines.push(`- 结果：${plan.ready ? "✅ 配置齐全，可以自动建站" : `⏳ 还缺 ${plan.missing.length} 项，补齐后自动继续`}`);
  const websites = plan.sources?.websites || [];
  if (websites.length) lines.push(`- 官网：${websites.map((w) => `${w.start_url}（${w.status === "ok" ? "抓取成功" : "抓取失败"}）`).join("、")}`);
  const files = plan.sources?.files || [];
  if (files.length) {
    lines.push(`- 资料：${files.length} 份（${files.map((f) => f.path.replace(/^content\/materials\//, "")).slice(0, 8).join("、")}${files.length > 8 ? " 等" : ""}），文本 ${plan.sources?.text_chars || 0} 字，素材 ${plan.assets?.total || 0} 张`);
  }
  if (plan.hero) lines.push(`- 首屏主视觉：\`${plan.hero.file}\`（${plan.hero.width}×${plan.hero.height}）`);
  lines.push(`- AI 拆解：${plan.llm?.used ? `已启用（${plan.llm.model || "LLM"}，只采用有原文依据的条目）` : "未启用（仅规则识别）"}`);
  if (plan.localized?.changes?.length) {
    lines.push(
      `- 中文输入已自动翻译成 \`${plan.localized.lang}\`：` +
        plan.localized.changes.map((item) => `\`${item.field}\`「${item.from}」→「${item.to}」`).join("；"),
    );
  }
  lines.push("");

  const entries = Object.entries(plan.proposed || {});
  if (entries.length) {
    lines.push("## 已填好的配置（请核对，不对就改 `client.config.yaml`）");
    lines.push("");
    lines.push("| 配置项 | 值 | 来源 |");
    lines.push("|---|---|---|");
    for (const [field, entry] of entries) {
      const shown = summarizeValue(field, entry.value).replace(/\|/g, "/").slice(0, 160);
      lines.push(`| \`${field}\` | ${shown || "—"} | ${SOURCE_LABELS[entry.source] || entry.source} |`);
    }
    lines.push("");
  }

  if (plan.missing?.length) {
    lines.push(`## 还需要你补充（${plan.missing.length} 项）`);
    lines.push("");
    for (const item of plan.missing) {
      lines.push(`- [ ] **${item.label}**：${item.question}`);
      lines.push(`  - 补齐方法：${item.how}`);
    }
    lines.push("");
    lines.push("> 补齐方式二选一：① 把包含这些信息的资料（PPTX / Word / Excel / 文本 / 图片）放进 `content/materials/` 后提交到 `main`；② 直接在 `client.config.yaml` 对应位置填好并提交。提交后会自动重新拆解，齐全时自动开始建站。");
    lines.push("");
  }
  if (plan.trust) {
    const pending = plan.trust.pending || [];
    lines.push("## 信任台账（/about/ /quality/ /cases/ /factory/ 的数据源；决定上线后能否被收录）");
    lines.push("");
    if (plan.trust.auto?.length) lines.push(`- 已能从官网 / 上传资料自动起草：${plan.trust.auto.join("、")}`);
    else lines.push("- 官网 / 上传资料里暂时没识别到可核验的信任字段");
    if (pending.length) {
      lines.push(`- 还需要人工补充 / 核验（${pending.length} 项；补齐前仅 /about/ /quality/ /cases/ /factory/ 四个信任页 noindex，其余页面正常收录）：`);
      for (const item of pending) lines.push(`  - [ ] \`${item.key}\`：${item.label}`);
    } else {
      lines.push("- 必填项已齐：建站后人工核对，再运行 `node scripts/trust_intake.mjs --site <站点代号> --confirm` 写入核验日期（解除 4 个信任页的 noindex）");
    }
    if (plan.trust.note) lines.push(`- 说明：${plan.trust.note}`);
    lines.push("");
  }
  if (plan.recommended?.length) {
    lines.push("## 建议补充（不阻塞建站）");
    lines.push("");
    for (const item of plan.recommended) lines.push(`- [ ] **${item.label}**：${item.question}（${item.how}）`);
    lines.push("");
  }
  if (plan.warnings?.length) {
    lines.push("## 提醒");
    lines.push("");
    for (const warning of plan.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }
  return lines.join("\n");
}

export async function savePlan(root, plan) {
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir, { recursive: true });
  const planPath = path.join(stateDir, "onboard_plan.json");
  const mdPath = path.join(stateDir, "onboard_missing.md");
  await fs.writeFile(planPath, JSON.stringify(plan, null, 2) + "\n", "utf8");
  await fs.writeFile(mdPath, renderPlanMarkdown(plan), "utf8");
  return { planPath, mdPath };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseOnboardCli(argv) {
  const urls = [];
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (part === "--url") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("缺少参数值: --url");
      urls.push(value);
      i += 1;
    } else if (part.startsWith("--url=")) {
      urls.push(part.slice("--url=".length));
    } else {
      rest.push(part);
    }
  }
  const args = parseArgs(rest, ["json", "help", "offline", "allow-local", "apply", "build", "no-llm"]);
  return { urls, args };
}

const HELP = [
  "用法: node scripts/onboard_intake.mjs [--url <官网>]... [选项]",
  "  --url <url>            客户官网（可重复；缺省时读 client.config.yaml 的 website_url）",
  "  --lang <语言代码>      目标语言（如 es-MX / vi-VN / en-US …, 支持 " + SUPPORTED_LANGS.join(" / ") + "；缺省读 client.config.yaml 的 site.lang）",
  "  --site <id>            站点代号（缺省读 client.config.yaml 的 site.id，否则按域名自动生成）",
  "  --materials <dir>      资料目录（默认 content/materials）",
  "  --offline              不访问网络（只拆解本地资料；测试用）",
  "  --allow-local          允许抓取本机/内网地址（仅测试用）",
  "  --no-llm               不用 AI 拆解（只做规则识别）",
  "  --apply                把拆解结果填进 client.config.yaml 的空项（保留注释，不覆盖已填内容）",
  "  --build                配置齐全时直接调用 client_setup 建站；缺项时列出清单并以退出码 2 结束",
  "  --root <dir>           仓库根目录（默认脚本所在仓库）",
  "  --json                 输出 state/onboard_plan.json 的 JSON 内容",
  "",
  "输出：state/onboard_plan.json（机器读）、state/onboard_missing.md（缺项清单，给人看）",
].join("\n");

async function main() {
  let parsed;
  try {
    parsed = parseOnboardCli(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${error.message}`);
    process.exit(1);
  }
  const { urls, args } = parsed;
  if (args.help) {
    console.log(HELP);
    return;
  }
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  const plan = await buildOnboardPlan({
    root,
    urls,
    lang: text(args.lang),
    siteId: text(args.site),
    materialsDir: args.materials || MATERIALS_SUBDIR,
    offline: Boolean(args.offline),
    allowLocal: Boolean(args["allow-local"]),
    llmMode: args["no-llm"] ? "off" : "auto",
    log: args.json ? null : (line) => console.log(line),
  });
  await savePlan(root, plan);
  let applied = null;
  if (args.apply) applied = await applyPlan(root, plan);

  if (args.json) {
    console.log(JSON.stringify(applied ? { ...plan, applied } : plan, null, 2));
  } else {
    console.log(formatPlan(plan, { applied }));
  }

  if (args.build) {
    if (!plan.ready) {
      console.error(`\n配置还不完整（缺 ${plan.missing.length} 项），未执行建站。补齐后再运行本命令。`);
      process.exitCode = 2;
      return;
    }
    const { runClientSetup } = await import("./client_setup.mjs");
    const report = await runClientSetup({
      root,
      args: { root, checkOnly: false, skipEnv: false, json: false, force: false },
    });
    if (!args.json) {
      if (report.ok) console.log("✅ 自动建站完成（client_setup 通过）");
      else {
        console.error("❌ 建站未通过：");
        for (const err of report.errors) console.error(`   - ${err}`);
        process.exitCode = 1;
      }
    } else if (!report.ok) {
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[onboard_intake] 失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
