/**
 * translate_config.mjs — 客户直接填中文，也能自动变成站点目标语言
 *
 * 背景：极简模式缺项清单里的「主打产品 / 市场 / 所在地 / 交期 / 产能 / 认证 / 响应时间」等，
 *   首次建站会原样写进页面与结构化数据；之前要求客户按目标语言填。
 *   现在改为：检测到这些字段里是中文时，用 LLM 自动翻译成 site.lang 对应的语言并写回
 *   client.config.yaml（保留注释、只改中文原值、幂等）。
 *
 * 红线（不编造）：
 *   - 只翻译用户自己填的内容，不添加原文没有的事实、参数、承诺；
 *   - 数字不能被丢掉（原文有数字，译文必须仍有数字）；
 *   - 译文里仍有中文、超长、缺译的，一律不采用，保留原文并写进 warnings 提示用户；
 *   - 没有可用 LLM 密钥时跳过（不阻塞建站），同样给出提示。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parseDocument, isMap, isScalar } from "yaml";
import { languageName } from "./languages.mjs";

/** 中日韩统一表意文字（含假名）——出现即认为需要翻译 */
export const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 可自动翻译的配置字段：与 client_setup / onboard 的标量校验长度保持一致 */
export const LOCALIZE_FIELDS = [
  { field: "site.name", maxLen: 120, hint: "站点/公司展示名" },
  { field: "site.brand", maxLen: 24, hint: "品牌短名（≤20 字符，可用拉丁字母音译）" },
  { field: "site.product", maxLen: 120, hint: "主打产品/品类" },
  { field: "site.market", maxLen: 160, hint: "目标客户/市场" },
  { field: "site.origin", maxLen: 120, hint: "公司/工厂所在地（城市、省、国家按目标语言习惯书写）" },
  { field: "facts.lead_time", maxLen: 60, hint: "交期（保留数字）" },
  { field: "facts.capacity", maxLen: 120, hint: "产能/业绩（保留数字含义）" },
  { field: "facts.certification", maxLen: 120, hint: "认证（ISO 9001 等标准编号保持原样）" },
  { field: "facts.response", maxLen: 60, hint: "技术响应时间（保留数字）" },
];

const text = (value) => (value === undefined || value === null ? "" : String(value).trim());

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function getPath(obj, dotPath) {
  let cur = obj;
  for (const part of String(dotPath).split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function setPath(obj, dotPath, value) {
  const keys = String(dotPath).split(".");
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!isPlainObject(cur[keys[i]])) cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

/** 找出配置里「是中文」的可翻译字段 */
export function cjkLocalizeCandidates(config = {}) {
  const out = [];
  for (const def of LOCALIZE_FIELDS) {
    const value = text(getPath(config, def.field));
    if (value && CJK_RE.test(value)) {
      out.push({ field: def.field, value, max_len: def.maxLen, hint: def.hint });
    }
  }
  return out;
}

export function buildTranslatePrompt({ candidates = [], lang = "" } = {}) {
  const targetName = languageName(lang) || lang;
  const fields = {};
  for (const item of candidates) {
    fields[item.field] = { value: item.value, max_chars: item.max_len, hint: item.hint };
  }
  const system =
    "你是专业的 B2B 工业网站本地化译者。把用户填写的中文内容翻译成目标语言，用于独立站页面与结构化数据。" +
    "只做翻译，不添加原文没有的事实、参数或承诺。只输出 JSON。";
  const user = JSON.stringify(
    {
      target_lang: lang,
      target_language_name: targetName,
      rules: [
        "把 fields 里每条 value 翻译成 target_lang 对应的语言，语气专业、自然、简洁，适合工业 B2B 官网",
        "数字要准确，不能漏掉或编造（可做必要的单位/数量级换算，例如 300 万 m² 可写成 3 млн m²）；单位、型号、标准/认证编号（ISO 9001、GB 18918-2002、CE、m³ 等）必须准确",
        "不要添加原文没有的事实、承诺、客户名或认证；原文简洁就保持简洁",
        "译文不能残留中文；品牌短名尽量简短，可用拉丁字母音译（如 KAICHUANG）",
        "长度不超过 max_chars（品牌短名不超过 20 字符），但不能漏掉关键信息",
        "输出格式严格为 {\"translations\":{\"<field>\":\"<译文>\"}}，key 使用 fields 里的完整字段名，不要输出其他文字",
      ],
      fields,
    },
    null,
    2,
  );
  return { system, user, lang };
}

function pickTranslation(map, field) {
  if (!isPlainObject(map)) return "";
  if (typeof map[field] === "string") return map[field];
  if (isPlainObject(map[field]) && typeof map[field].value === "string") return map[field].value;
  let cur = map;
  for (const part of String(field).split(".")) {
    if (isPlainObject(cur) && part in cur) cur = cur[part];
    else return "";
  }
  if (typeof cur === "string") return cur;
  if (isPlainObject(cur) && typeof cur.value === "string") return cur.value;
  return "";
}

/** 校验翻译结果：不残留中文、长度合规、原文有数字时译文必须仍有数字 */
export function validateTranslations(candidates = [], raw = null) {
  const map = isPlainObject(raw?.translations) ? raw.translations : isPlainObject(raw) ? raw : {};
  const accepted = [];
  const rejected = [];
  for (const item of candidates) {
    const to = text(pickTranslation(map, item.field)).replace(/\s+/g, " ");
    if (!to) {
      rejected.push({ field: item.field, reason: "没有返回译文" });
      continue;
    }
    if (CJK_RE.test(to)) {
      rejected.push({ field: item.field, reason: "译文里仍有中文" });
      continue;
    }
    if (to.length > item.max_len) {
      rejected.push({ field: item.field, reason: `译文超过 ${item.max_len} 字符` });
      continue;
    }
    if (/\d/.test(item.value) && !/\d/.test(to)) {
      rejected.push({ field: item.field, reason: "原文有数字但译文丢了数字" });
      continue;
    }
    accepted.push({ field: item.field, from: item.value, to });
  }
  return { accepted, rejected };
}

async function callLlmJson({ system, user, env = process.env, fetchImpl = globalThis.fetch }) {
  const key = text(env.DEEPSEEK_API_KEY) || text(env.XINGHE_API_KEY);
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
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: controller.signal,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`翻译接口 HTTP ${res.status}${payload?.error?.message ? `：${String(payload.error.message).slice(0, 120)}` : ""}`);
    }
    const content = payload?.choices?.[0]?.message?.content || "";
    const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
    return JSON.parse(cleaned);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把 config 里中文填写的可翻译字段换成目标语言（原地修改 config）。
 * 返回 { candidates, changes:[{field,from,to}], rejected:[{field,reason}], skipped:"", error:"", model:"", lang }
 * skipped: "" | "zh"（中文站不需要翻译）| "no-key"（没有可用 LLM 密钥）| "empty"（未返回结果）
 */
export async function translateCjkConfig({
  config = {},
  lang = "",
  env = process.env,
  fetchImpl = globalThis.fetch,
  translate = null,
} = {}) {
  const result = { candidates: [], changes: [], rejected: [], skipped: "", error: "", model: "", lang: text(lang) };
  const candidates = cjkLocalizeCandidates(config);
  result.candidates = candidates;
  if (!candidates.length) return result;
  const language = text(lang);
  if (!language || /^zh(?:-|_|$)/i.test(language)) {
    result.skipped = /^zh(?:-|_|$)/i.test(language) ? "zh" : "no-lang";
    return result;
  }
  let raw = null;
  try {
    if (typeof translate === "function") {
      raw = await translate({ candidates, lang: language });
      result.model = "injected";
    } else {
      const key = text(env?.DEEPSEEK_API_KEY) || text(env?.XINGHE_API_KEY);
      if (!key) {
        result.skipped = "no-key";
        return result;
      }
      result.model = String(env?.RADAR_LLM_MODEL || "deepseek-v4.1-flash");
      raw = await callLlmJson({ ...buildTranslatePrompt({ candidates, lang: language }), env, fetchImpl });
    }
  } catch (error) {
    result.error = String(error?.message || error).slice(0, 200);
    return result;
  }
  if (!raw) {
    result.skipped = "empty";
    return result;
  }
  const checked = validateTranslations(candidates, raw);
  result.changes = checked.accepted;
  result.rejected = checked.rejected;
  for (const item of checked.accepted) setPath(config, item.field, item.to);
  return result;
}

/* ------------------------------------------------------------------ */
/* 写回 client.config.yaml（保留注释、幂等、只改与原文一致的字段）        */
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
  const lastKey = keys[keys.length - 1];
  const node = doc.createNode(value);
  const prev = parent.get(lastKey, true);
  if (isScalar(prev) && node && typeof node === "object") {
    // 保留原来写在行尾的注释（如 `product: "膜组件" # 行尾注释`）
    if (prev.comment) node.comment = prev.comment;
    if (prev.commentBefore) node.commentBefore = prev.commentBefore;
  }
  parent.set(lastKey, node);
}

/**
 * 把译文写进已经 parseDocument 的 YAML doc；仅当配置里当前值仍等于翻译时的原文才写
 * （用户后来又改过的字段不覆盖）。返回写入的字段名数组。
 */
export function applyLocalizedChangesToDoc(doc, changes = []) {
  const applied = [];
  if (!doc || !Array.isArray(changes) || !changes.length) return applied;
  const snapshot = (() => {
    try {
      return doc.toJS() || {};
    } catch {
      return {};
    }
  })();
  for (const item of changes) {
    if (!item || !item.field || !text(item.to)) continue;
    const current = text(getPath(snapshot, item.field));
    if (current !== text(item.from)) continue;
    docSetPath(doc, item.field, item.to);
    applied.push(item.field);
  }
  return applied;
}

/** 读取 root/client.config.yaml，写回译文（保留注释）。返回 { changed, applied } */
export async function persistTranslatedConfig(root, changes = []) {
  if (!Array.isArray(changes) || !changes.length) return { changed: false, applied: [] };
  const file = path.join(root, "client.config.yaml");
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { changed: false, applied: [] };
  }
  const doc = parseDocument(raw);
  if (!isMap(doc.contents)) return { changed: false, applied: [] };
  const applied = applyLocalizedChangesToDoc(doc, changes);
  const next = String(doc);
  if (!applied.length || next === raw) return { changed: false, applied: [] };
  await fs.writeFile(file, next, "utf8");
  return { changed: true, applied };
}
