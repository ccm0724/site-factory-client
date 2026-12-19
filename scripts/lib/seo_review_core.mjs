/**
 * Pure helpers for the layer-2 SEO review loop:
 *   AI proposal validation → risk classification → content/seo-overrides.yaml serialization.
 * Kept dependency-free (except the `yaml` parser used by callers) so it is easy to unit test.
 */

export const TITLE_MIN = 20;
export const TITLE_MAX = 68;
export const DESC_MIN = 70;
export const DESC_MAX = 165;

const RISK_RULES = [
  { code: "digits", label: "含数字/年份/百分比", re: /\d/ },
  {
    code: "price",
    label: "含价格/货币信息",
    re: /[$€£¥₫]|\b(?:usd|mxn|eur|cop|pen|clp|vnd|precio|precios|price|pricing|costo|cotizaci[oó]n desde|desde\s+\$|giá|báo giá)\b/i,
  },
  {
    code: "certification",
    label: "含认证/质保声明",
    re: /\b(?:iso\s?\d*|nsf|fda|ce|ul|reach|rohs|tuv|sgs|certificad[oa]s?|certificaci[oó]n|certified|certification|chứng nhận|garant[ií]a|warranty|guarantee|bảo hành)\b/i,
  },
  {
    code: "customer",
    label: "含客户名/案例/评价",
    re: /\b(?:clientes?|customers?|caso de [ée]xito|case study|testimonio|testimonial|khách hàng)\b/i,
  },
  {
    code: "superlative",
    label: "含最高级/绝对化用语",
    re: /\b(?:el mejor|la mejor|los mejores|las mejores|mejor del|best|n[°º]\s?1|n[uú]mero\s?1|number one|top\s?\d+|#1|l[ií]der|leading|premier|hàng đầu|tốt nhất|số 1)\b/i,
  },
  {
    code: "contact",
    label: "含联系方式/网址",
    re: /https?:\/\/|www\.|@|whatsapp|tel[ée]fono|\+\d/i,
  },
];

const FORBIDDEN_CHARS = /[<>"\\\u0000-\u001f\u007f]/;
const CJK_RE = /[\u4e00-\u9fff]/;

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Classify a proposed title/description pair.
 * Low risk = purely editorial wording change with no factual claims added → safe to auto-apply.
 * Anything with numbers, prices, certifications, customers, superlatives or contacts → needs human confirm.
 */
export function detectRisk({ title = "", description = "" } = {}) {
  const text = `${title || ""} ${description || ""}`;
  const reasons = [];
  for (const rule of RISK_RULES) {
    if (rule.re.test(text)) reasons.push({ code: rule.code, label: rule.label });
  }
  return { risk: reasons.length ? "confirm" : "low", reasons };
}

/**
 * Validate and normalize a single AI proposal against the allowed routes/current values.
 * Returns { ok, errors, value } where value = { route, title?, description?, reason }.
 */
export function validateProposal(proposal, { routes = [], current = {}, lang = "" } = {}) {
  const errors = [];
  const route = cleanText(proposal?.route);
  const allowed = new Set(routes);
  if (!route) errors.push("缺少 route");
  else if (allowed.size && !allowed.has(route)) errors.push(`route 不在允许范围: ${route}`);

  const out = { route, reason: cleanText(proposal?.reason).slice(0, 400) };
  const cur = current?.[route] || {};
  const hasCjk = /^zh/i.test(String(lang || ""));

  for (const field of ["title", "description"]) {
    const raw = proposal?.[field];
    if (raw === undefined || raw === null || cleanText(raw) === "") continue;
    const value = cleanText(raw);
    if (FORBIDDEN_CHARS.test(value)) {
      errors.push(`${field} 含不允许的字符（< > " \\ 或控制字符）`);
      continue;
    }
    if (!hasCjk && CJK_RE.test(value)) {
      errors.push(`${field} 出现中文，与页面语言 ${lang || "?"} 不一致`);
      continue;
    }
    if (field === "title") {
      if (value.length < TITLE_MIN || value.length > TITLE_MAX) {
        errors.push(`title 长度 ${value.length} 不在 ${TITLE_MIN}–${TITLE_MAX}`);
      }
    } else if (value.length < DESC_MIN || value.length > DESC_MAX) {
      errors.push(`description 长度 ${value.length} 不在 ${DESC_MIN}–${DESC_MAX}`);
    }
    if (cur[field] && cleanText(cur[field]) === value) {
      errors.push(`${field} 与当前值相同，无需修改`);
    }
    out[field] = value;
  }

  if (!out.title && !out.description) errors.push("title 与 description 都为空");
  return { ok: errors.length === 0, errors, value: out };
}

/**
 * Merge an accepted override into a plain sites map:
 *   { "<site-id>": [ { route, title, description, updated_at, source } ] }
 */
export function mergeOverride(sitesMap, { site, route, title, description, source = "", date = "" }) {
  const map = { ...(sitesMap || {}) };
  const list = Array.isArray(map[site]) ? map[site].map((item) => ({ ...item })) : [];
  const index = list.findIndex((item) => item.route === route);
  const prev = index >= 0 ? list[index] : {};
  const next = {
    route,
    title: title || prev.title || "",
    description: description || prev.description || "",
    updated_at: date || prev.updated_at || "",
    source: source || prev.source || "",
  };
  if (index >= 0) list[index] = next;
  else list.push(next);
  map[site] = list;
  return map;
}

function q(value) {
  const text = cleanText(value);
  if (FORBIDDEN_CHARS.test(text)) throw new Error(`value contains forbidden characters: ${text.slice(0, 40)}`);
  return `"${text}"`;
}

/**
 * Serialize the overrides map into the strict YAML subset understood by pipelines/lib_yaml.py
 * (no quotes/backslashes/newlines inside values; comments stripped safely).
 */
export function serializeOverridesYaml(sitesMap = {}) {
  const lines = [
    "# content/seo-overrides.yaml — 路由级 SEO 覆盖（标题/描述）",
    "# 由 scripts/seo_apply_reviews.mjs 在「自动低风险」或「钉钉确认同意」后写入；也可手工编辑。",
    "# 构建时 pipelines/04_build.py 会把它套用到 dist/<site>/ 对应页面的 <title> 与 meta description。",
    "# 注意：只允许 title / description；不要放数字、认证、价格、客户名等未核实事实。",
    "sites:",
  ];
  const siteIds = Object.keys(sitesMap || {}).sort();
  if (!siteIds.length) {
    lines.push("  {}");
    return lines.join("\n") + "\n";
  }
  for (const site of siteIds) {
    const list = Array.isArray(sitesMap[site]) ? sitesMap[site] : [];
    if (!list.length) {
      lines.push(`  ${site}: []`);
      continue;
    }
    lines.push(`  ${site}:`);
    for (const item of list) {
      const route = cleanText(item.route);
      if (!route.startsWith("/") || FORBIDDEN_CHARS.test(route)) throw new Error(`invalid route: ${route}`);
      lines.push(`    - route: ${route.endsWith("/") ? route : `${route}/`}`);
      if (item.title) lines.push(`      title: ${q(item.title)}`);
      if (item.description) lines.push(`      description: ${q(item.description)}`);
      if (item.updated_at) lines.push(`      updated_at: ${q(item.updated_at)}`);
      if (item.source) lines.push(`      source: ${q(item.source)}`);
    }
  }
  return lines.join("\n") + "\n";
}

/** Human-readable risk badge for messages/pages. */
export function riskLabel(risk) {
  return risk === "low" ? "低风险（自动应用）" : "需你确认";
}
