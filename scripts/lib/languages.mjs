/**
 * languages.mjs — 多语言注册表（读取 content/languages.json）
 *
 * 所有脚本（初始化 / 骨架 / 资料拆解 / 写稿 / SEO / 加语言）都从这里取语言信息，
 * 新增语种只改 content/languages.json + 行业骨架 locale，不在代码里硬编码 es/vi。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REGISTRY_FILE = path.resolve(HERE, "..", "..", "content", "languages.json");

let cached = null;

export function registry() {
  if (cached) return cached;
  const raw = fs.readFileSync(REGISTRY_FILE, "utf8");
  const doc = JSON.parse(raw);
  const byCode = new Map();
  const byPrefix = new Map();
  for (const item of doc.languages || []) {
    byCode.set(String(item.code).toLowerCase(), item);
    byPrefix.set(String(item.prefix).toLowerCase(), item);
  }
  cached = { doc, byCode, byPrefix, default: doc.default || "en-US" };
  return cached;
}

export const SUPPORTED_LANGS = registry().doc.languages.map((item) => item.code);

/** 精确匹配语言代码（大小写不敏感，兼容 es_mx 形式）；找不到返回 null。 */
export function getLanguage(code) {
  const key = String(code || "").trim().replace(/_/g, "-").toLowerCase();
  if (!key) return null;
  const reg = registry();
  return reg.byCode.get(key) || null;
}

export function requireLanguage(code, label = "目标语言") {
  const info = getLanguage(code);
  if (!info) throw new Error(`${label} "${code}" 不支持（可选：${SUPPORTED_LANGS.join(" / ")}）`);
  return info;
}

/** 按语言前缀查（如 "zh" / "es"）；找不到回退英文，保证调用方永远有可用文案。 */
export function languageByPrefix(prefix) {
  const reg = registry();
  return reg.byPrefix.get(String(prefix || "").trim().toLowerCase()) || reg.byCode.get(reg.default.toLowerCase());
}

/** 某语言的 UI 文案；未知语言回退英文（避免构建中断）。 */
export function uiFor(code) {
  const info = getLanguage(code);
  if (info) return info.ui;
  return languageByPrefix(String(code || "").split("-")[0]).ui;
}

export function langPrefix(code) {
  const info = getLanguage(code);
  if (info) return info.prefix;
  return String(code || "").split(/[-_]/)[0].toLowerCase();
}

export function isRtl(code) {
  const info = getLanguage(code);
  return Boolean(info && info.dir === "rtl");
}

export function htmlDirAttr(code) {
  return isRtl(code) ? ' dir="rtl"' : "";
}

export function timezoneFor(code) {
  return (getLanguage(code) || {}).timezone || "UTC";
}

export function suffixFor(code) {
  return (getLanguage(code) || {}).suffix || "";
}

export function languageName(code) {
  return (getLanguage(code) || {}).locale_name || String(code || "");
}

export function marketHint(code) {
  return (getLanguage(code) || {}).market_hint || String(code || "");
}

export function nameZh(code) {
  return (getLanguage(code) || {}).name_zh || String(code || "");
}

export function marketFallback(code) {
  const info = getLanguage(code);
  if (info && info.market_fallback) return info.market_fallback;
  return languageByPrefix(String(code || "").split("-")[0]).market_fallback || "industrial applications";
}

export function anchorsFor(code) {
  const info = getLanguage(code);
  if (info && info.anchors) return info.anchors;
  return { products: "products", contact: "contact" };
}

/**
 * 关键词句式模板（6 条：供应商 / 制造商 / 应用 / 怎么选 / 价格 / 维护）。
 * intent / page_type / funnel 与旧版 es/vi 保持一致，便于下游沿用。
 */
const PATTERN_META = [
  { intent: "transactional", page_type: "product", funnel: "bottom" },
  { intent: "transactional", page_type: "product", funnel: "bottom" },
  { intent: "commercial", page_type: "article", funnel: "middle" },
  { intent: "informational", page_type: "article", funnel: "top" },
  { intent: "transactional", page_type: "article", funnel: "middle" },
  { intent: "informational", page_type: "article", funnel: "top" },
];

export function patternsFor(code) {
  const info = getLanguage(code) || languageByPrefix(String(code || "").split("-")[0]);
  const list = Array.isArray(info.patterns) ? info.patterns : [];
  return list.map((item, index) => ({
    id: item.id,
    template: item.template,
    ...(PATTERN_META[index] || PATTERN_META[PATTERN_META.length - 1]),
  }));
}

/**
 * 语言感知的字数统计：
 *  - 有空格分词的语言（英/西/葡/法/德/俄/阿/土/印尼/越）：按词计数；
 *  - 不用空格分词的语言（泰/日/韩）：按字符数 ÷ chars_per_word 折算成等效词数，
 *    让同一套字数门槛（800–1600 词）在这些语言上同样合理。
 */
export function wordCount(input, code) {
  const s = String(input || "")
    .replace(/[#>*`|\[\]()]/g, " ")
    .trim();
  if (!s) return 0;
  const info = getLanguage(code);
  if (info && info.word_segmented === false) {
    const chars = (s.match(/[\p{L}\p{N}]/gu) || []).length;
    const cpw = Number(info.chars_per_word) || 2.5;
    return Math.round(chars / cpw);
  }
  return s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/**
 * FAQ 小节标题候选词（用于校验稿件的 FAQ 结构）：
 * 固定基础词 + 注册表里每种语言的 ui.faq_heading（自动小写），新增语种不会漏。
 */
const FAQ_HEADING_BASE = [
  "preguntas frecuentes", "preguntas", "faq", "câu hỏi thường gặp",
  "frequently asked questions", "questions fréquentes", "häufige fragen",
  "perguntas frequentes", "domande frequenti", "частые вопросы", "вопросы и ответы",
  "الأسئلة الشائعة", "الأسئلة المتكررة", "sıkça sorulan sorular", "sık sorulan sorular",
  "pertanyaan umum", "pertanyaan yang sering diajukan", "คำถามที่พบบ่อย",
  "よくある質問", "자주 묻는 질문",
];
export const FAQ_HEADING_WORDS = [...new Set([
  ...FAQ_HEADING_BASE,
  ...registry().doc.languages
    .map((item) => String(item.ui?.faq_heading || "").trim().toLowerCase())
    .filter(Boolean),
])];
