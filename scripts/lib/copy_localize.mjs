/**
 * copy_localize.mjs — 建站标题/首屏文案的目标语言本地化（大模型，可选）
 *
 * 背景：行业骨架用占位符直插（如俄语 "{product} для {market}"），产品/市场是多词名词短语时
 * 会出现变格错误（"Мембранные модули MBR для Крупномасштабная очистка..."）。
 * 做法：把品牌/产品/市场/产地/年限等结构化事实 + 骨架草稿交给大模型，按目标语言重写
 * title / meta_description / hero_title / hero_text / kicker；严格校验后采用，失败则回退骨架原文。
 *
 * 硬约束（校验兜底，模型不得越界）：
 *   - 只允许出现输入事实里已有的数字（不得新增产能/年限/认证/客户数）
 *   - 非中文站点不得出现中文
 *   - 必须使用目标语言脚本；长度在区间内；不得残留占位符
 */
import { extractJson, geminiChat, resolveGeminiConfig } from "./gemini.mjs";

const LANG_NAMES = {
  en: "English",
  es: "Spanish (Latin American)",
  vi: "Vietnamese",
  ru: "Russian",
  ar: "Arabic",
  pt: "Portuguese (Brazilian)",
  fr: "French",
  de: "German",
  tr: "Turkish",
  id: "Indonesian",
  th: "Thai",
  ja: "Japanese",
  ko: "Korean",
};

const SCRIPT_RULES = {
  ru: { name: "Cyrillic", re: /[\u0400-\u04FF]/ },
  ar: { name: "Arabic", re: /[\u0600-\u06FF]/ },
  th: { name: "Thai", re: /[\u0E00-\u0E7F]/ },
  ja: { name: "Japanese kana", re: /[\u3040-\u30FF]/ },
  ko: { name: "Hangul", re: /[\uAC00-\uD7AF]/ },
  default: { name: "Latin", re: /[A-Za-z\u00C0-\u024F]/ },
};

const LIMITS = {
  title: [10, 85],
  meta_description: [60, 185],
  hero_title: [18, 120],
  hero_text: [50, 280],
  kicker: [4, 80],
};

function clean(value) {
  return value === null || value === undefined ? "" : String(value).replace(/\s+/g, " ").trim();
}

function scriptFor(langPrefix) {
  return SCRIPT_RULES[langPrefix] || SCRIPT_RULES.default;
}

function digitsIn(text) {
  return new Set(String(text || "").match(/\d+/g) || []);
}

function fill(template, params) {
  return String(template || "").replace(/\{(\w+)\}/g, (_, key) => String(params?.[key] ?? ""));
}

export function buildCopyMessages({ locale, lang, params, theme }) {
  const prefix = String(lang || "").split("-")[0].toLowerCase();
  const languageName = LANG_NAMES[prefix] || lang;
  const script = scriptFor(prefix);
  const draft = {
    title: fill(locale.title, params),
    meta_description: fill(locale.meta_description, params),
    hero_title: fill(locale.hero_title, params),
    hero_text: fill(locale.hero_text, params),
    kicker: fill(locale.kicker, params),
  };
  const system = [
    "You are a senior B2B industrial copywriter and native-level localizer.",
    "You write concise, credible copy for manufacturer landing pages.",
    "Return ONLY a JSON object. No markdown fences, no commentary.",
  ].join(" ");
  const user = `Rewrite the landing-page copy below into natural ${languageName} (${lang}) for a B2B manufacturer audience.

Facts you MAY use (do not invent anything else):
- brand: ${params.brand}
- product: ${params.product}
- market: ${params.market}
- origin: ${params.origin}
- years in business: ${params.years}

Draft from an industry template (may contain awkward grammar from placeholder insertion — rewrite it):
${JSON.stringify(draft, null, 2)}

Rules:
1. Output the same five keys: title, meta_description, hero_title, hero_text, kicker. Every value must be in ${languageName} using ${script.name} script (the brand name and a widely used international product acronym may stay as-is).
2. Fix grammar/case agreement. The product phrase and market phrase must read naturally in the sentence (do not just paste them after prepositions that require a different case).
3. hero_title: the main H1, 25-95 characters, states product + application/market, no slogan or superlative like "leading/best/world-class".
4. meta_description: 70-160 characters, factual, mentions product + market + quote/technical response.
5. hero_text: 1-2 sentences, 80-220 characters, concrete capability/market fit; no invented numbers, certifications, customers or guarantees. You may reuse numbers that already appear in the draft/facts only.
6. kicker: short uppercase-style eyebrow (manufacturer identity + years + origin).
7. Do NOT mention stock photos, templates, "AI", or placeholder text. No new digits that are not in the facts or draft.
Return JSON: {"title":"...","meta_description":"...","hero_title":"...","hero_text":"...","kicker":"..."}`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function validateCopy(raw, { locale, lang, params } = {}) {
  const prefix = String(lang || "").split("-")[0].toLowerCase();
  const errors = [];
  if (!raw || typeof raw !== "object") return { ok: false, errors: ["模型输出不是对象"] };
  const copy = {};
  for (const key of Object.keys(LIMITS)) {
    const value = clean(raw[key]);
    if (!value) { errors.push(`${key} 为空`); continue; }
    const [min, max] = LIMITS[key];
    if (value.length < min || value.length > max) errors.push(`${key} 长度 ${value.length} 不在 ${min}-${max}`);
    if (/[{}]/.test(value)) errors.push(`${key} 残留占位符`);
    copy[key] = value;
  }
  const allText = Object.values(copy).join(" ");
  if (prefix !== "zh" && /[\u4e00-\u9fff]/.test(allText)) {
    errors.push("非中文站点出现中文字符");
  }
  const script = scriptFor(prefix);
  if (!script.re.test(allText)) errors.push(`输出不是目标语言脚本（需 ${script.name}）`);
  for (const key of Object.keys(copy)) {
    if (copy[key] && !script.re.test(copy[key])) errors.push(`${key} 不是目标语言脚本（需 ${script.name}）`);
  }

  const allowed = new Set([...digitsIn(JSON.stringify(params || {})), ...digitsIn(JSON.stringify(locale || {}))]);
  const found = digitsIn(allText);
  const extra = [...found].filter((d) => !allowed.has(d));
  if (extra.length) errors.push(`出现未授权的新数字: ${extra.join(", ")}`);

  if (errors.length) return { ok: false, errors };
  return { ok: true, copy };
}

export async function localizeSiteCopy({
  skeleton,
  locale,
  lang,
  params,
  theme = "",
  env = process.env,
  ask = null,
  model = "",
} = {}) {
  if (!locale || typeof locale !== "object") return { ok: false, status: "skipped", reason: "缺少 locale 文案" };
  if (!ask && String(env.SITE_COPY_LLM || "").trim().toLowerCase() === "0") {
    return { ok: false, status: "skipped", reason: "SITE_COPY_LLM=0（已关闭文案本地化）" };
  }
  let config = null;
  if (!ask) {
    config = await resolveGeminiConfig(env);
    if (!config.ok) return { ok: false, status: "skipped", reason: "未配置 XINGHE_API_KEY（跳过文案本地化，使用骨架文案）" };
  }
  const messages = buildCopyMessages({ locale, lang, params, theme });
  let response;
  try {
    if (ask) {
      response = await ask(messages);
    } else {
      response = await geminiChat({
        messages,
        config: { ...config, model: clean(model) || clean(env.XINGHE_COPY_MODEL) || config.model },
        maxTokens: 1600,
        temperature: 0.35,
      });
    }
  } catch (error) {
    return { ok: false, status: "failed", reason: `文案本地化调用失败：${String(error?.message || error).slice(0, 160)}` };
  }
  const rawText = typeof response === "string" ? response : response?.content;
  let parsed;
  try {
    parsed = typeof rawText === "object" && rawText !== null ? rawText : extractJson(rawText);
  } catch (error) {
    return { ok: false, status: "rejected", reason: `模型输出无法解析为 JSON：${String(error?.message || error).slice(0, 120)}` };
  }
  const checked = validateCopy(parsed, { locale, lang, params });
  if (!checked.ok) {
    return { ok: false, status: "rejected", reason: `文案校验未通过（已回退骨架文案）：${checked.errors.join("；")}` };
  }
  return {
    ok: true,
    status: "ok",
    copy: checked.copy,
    model: ask ? "injected" : (config?.model || ""),
  };
}
