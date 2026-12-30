#!/usr/bin/env node
/**
 * add_language.mjs — 给「单域名 + 语言子目录」站点加一门语言：文案由 Gemini（星核广场）自动生成
 *
 * 两种用法：
 *   1) 初始化时自动（client.config.yaml 的 site.languages 里写了 vi-VN 等，client_setup.mjs 会调用本脚本的逻辑）
 *   2) 单独给已有客户站加语言：node scripts/add_language.mjs --lang vi-VN
 *      不带 --lang 时读取 client.config.yaml 的 site.languages，把里面配置的语言逐个补齐
 *
 * 会做什么（按顺序）：
 *   1. 由主语言资料 + 目标语言，调 Gemini 生成「语言包」（content/languages/<lang>.json）：
 *      术语库（实体译名 + 当地搜索句式）、产品文案（名称/标签/卖点/按钮）、术语表译名、
 *      站点文案（sector/product/market/origin）、事实条文案；有工具页时也一起翻译工具文案。
 *      生成后用本地规则校验（id/sku/anchor 对齐、数量一致、数字与单位不丢、{entity} 占位符），
 *      不通过会自动让模型修一次；仍不通过则报错，不写入任何站点配置（避免半成品）。
 *   2. 把语言包写入 content/terminology.yaml、content/catalog.yaml、content/glossary.yaml（以及 tools.yaml）。
 *   3. 在 sites.config.yaml 里登记子语言站点（同 domain、同 deploy.project、base_path 如 /vi-vn/），
 *      生成 sites/<子站id>/ 模板（本地化行业骨架）与 content/facts/<子站id>.yaml 事实库。
 *
 * 之后整条流水线（构建/SEO/发布/索引/监控/审计）会自动把这个子语言站点当同组站点处理：
 * 产物合并在 dist/<主站id>/<base_path>/，一次部署，同域 hreflang，组根一份 sitemap/robots。
 *
 * 参数：
 *   --lang <code>       只处理这一种语言（可重复）；不写则用 client.config.yaml 的 site.languages
 *   --base-path <path>  子目录（默认 /<lang 小写>/，例如 /vi-vn/）；仅单语言时可用
 *   --id <site-id>      子站站点 id（默认由主站 id 推导，例如 acme-mx + vi-VN → acme-vi-vn）
 *   --refresh           忽略已有语言包/模板，重新调用 Gemini 生成并重画子站模板
 *   --draft             只生成语言包草案（content/languages/<lang>.json），不写入配置/模板
 *   --root <dir>        站点仓库根目录（默认本仓库）
 *   --json              输出机器可读 JSON
 *
 * 环境变量：
 *   XINGHE_API_KEY      星核广场 API Key（必需，客户仓库放 GitHub Secrets）
 *   XINGHE_MODEL        可选，默认 gem-4-neon
 *   XINGHE_API_BASE     可选，默认 https://api.lk888.ai/api
 *   XINGHE_KEY_FILE     可选，本机调试指向数字人工厂 data/workbench.json
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { extractJson, geminiAsk, resolveGeminiConfig } from "./lib/gemini.mjs";
import { auditLanguageGroup, auditSkeletonHtml } from "./audit_skeleton.mjs";
import { listIndustrySkeletons, matchIndustry, scaffoldSite } from "./scaffold_site.mjs";
import { buildFacts } from "./content_facts.mjs";
import { SUPPORTED_LANGS, marketHint, timezoneFor } from "./lib/languages.mjs";

export { SUPPORTED_LANGS };

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

const SITE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BASE_PATH_RE = /^\/(?:[a-z0-9][a-z0-9-]*\/)+$/;
const VALID_INTENTS = ["transactional", "commercial", "informational"];
const VALID_PAGE_TYPES = ["home", "product", "article", "tool", "faq"];
const VALID_FUNNELS = ["top", "middle", "bottom"];

export const LANGUAGE_SYSTEM_PROMPT = `你是一位资深工业 B2B 本地化专家 + 多语言 SEO 关键词研究员。你的任务：把客户现有站点的产品、术语和文案，从主语言本地化到目标语言市场，并且只输出一个严格合法的 JSON 对象。

硬性要求：
1. 用目标市场工程师、采购、运维人员真实会用的表达，不要逐字直译；同一个术语在所有字段里必须用同一个译法（产品名、术语库、术语表、搜索短语要互相一致）。
2. 数字、单位、型号、材质牌号（如 PVDF、PTFE）、认证名称（如 ISO 9001）原样保留：不得改动，也不得新增原文没有的数字、认证或承诺。
3. 标识字段（entities[].id、products[].sku、glossary[].anchor）必须原样回填，不能翻译或改写。
4. 数组长度、顺序与输入一一对应；patterns 按顺序对应 source.patterns_reference，每条 template 必须恰好包含一次 {entity}（半角花括号），其余部分写成当地买家真实会搜索的短句（2–6 个词，不要带品牌名）。
5. site.market 要面向目标语言对应的国家/地区市场（由 target_language.lang 决定）；如果原文写的是主语言市场地名，请换写成目标市场；site.origin 是公司所在地，事实不变，只按目标语言习惯书写地名。
6. 输出只能是 JSON 对象本身：不要 markdown 代码块、不要解释文字、不要输出思考过程。`;

function asText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeBase(value) {
  const raw = asText(value);
  if (!raw) return "/";
  if (raw === "/") return "/";
  const withLead = raw.startsWith("/") ? raw : `/${raw}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

function normalizeDomain(value) {
  return asText(value)
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

async function readYamlFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const headerMatch = raw.match(/^(?:#[^\n]*\n|\s*\n)*/);
    return { doc: parseYaml(raw), header: headerMatch ? headerMatch[0] : "", raw, exists: true };
  } catch (error) {
    if (error?.code === "ENOENT") return { doc: null, header: "", raw: "", exists: false };
    throw error;
  }
}

async function writeYamlFile(filePath, doc, header = "") {
  const body = stringifyYaml(doc, { lineWidth: 0 });
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const prefix = header ? `${header.replace(/\s*$/, "\n")}` : "";
  await fs.writeFile(filePath, prefix + body, "utf8");
}

/**
 * 解析 client.config.yaml 的 site.languages：支持 ["vi-VN"] 或 [{ lang: "vi-VN", base_path: "/vi-vn/", id: "acme-vn" }]。
 * 返回 { entries: [{ lang, id?, base_path? }], errors: [...] }。
 */
export function normalizeLanguageEntries(value) {
  const entries = [];
  const errors = [];
  if (value === undefined || value === null || value === "") return { entries, errors };
  const list = Array.isArray(value) ? value : [value];
  const seen = new Set();
  for (const item of list) {
    let lang = "";
    let id = "";
    let basePath = "";
    if (typeof item === "string") {
      lang = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      lang = asText(item.lang);
      id = asText(item.id);
      basePath = asText(item.base_path || item.basePath);
    } else {
      errors.push("site.languages 每一项应为语言代码（如 vi-VN）或 { lang, base_path, id } 对象");
      continue;
    }
    if (!lang) {
      errors.push("site.languages 有一项缺少 lang（例如 vi-VN）");
      continue;
    }
    if (!SUPPORTED_LANGS.includes(lang)) {
      errors.push(`site.languages 里的语言 "${lang}" 暂不支持：目前支持 ${SUPPORTED_LANGS.join(" / ")}`);
      continue;
    }
    if (basePath && !BASE_PATH_RE.test(basePath.toLowerCase())) {
      errors.push(`site.languages 里 ${lang} 的 base_path "${basePath}" 格式不对：应类似 /vi-vn/（小写字母/数字/连字符，不能直接挂根目录）`);
    }
    if (seen.has(lang)) {
      errors.push(`site.languages 里的语言 ${lang} 重复配置了`);
      continue;
    }
    seen.add(lang);
    if (basePath && !BASE_PATH_RE.test(basePath.toLowerCase())) continue;
    entries.push({ lang, ...(id ? { id } : {}), ...(basePath ? { base_path: basePath } : {}) });
  }
  return { entries, errors };
}

/**
 * 推导子语言站点的 id 与 base_path（并做格式校验）。
 * primary 需要含 id / lang；overrides 可给 id / base_path（或 basePath）。
 */
export function deriveLanguageSite(primary, lang, overrides = {}) {
  const errors = [];
  const primaryLang = asText(primary?.lang);
  const primaryId = asText(primary?.id);
  const targetLang = asText(lang);
  if (!targetLang) errors.push("缺少目标语言代码（例如 vi-VN）");
  else if (!SUPPORTED_LANGS.includes(targetLang)) errors.push(`暂不支持语言 "${targetLang}"（目前支持 ${SUPPORTED_LANGS.join(" / ")}）`);
  if (primaryLang && targetLang === primaryLang) errors.push(`目标语言 ${targetLang} 与默认语言相同，不需要再配置`);

  let siteId = asText(overrides.id);
  if (!siteId) {
    const suffix = primaryLang ? `-${primaryLang.toLowerCase()}` : "";
    const rootBase = primaryId && suffix && primaryId.toLowerCase().endsWith(suffix)
      ? primaryId.slice(0, -suffix.length)
      : primaryId;
    siteId = `${rootBase || "site"}-${targetLang.toLowerCase()}`;
  }
  if (!SITE_ID_RE.test(siteId)) errors.push(`子站 id "${siteId}" 格式不对：只能用小写字母、数字、连字符`);
  if (primaryId && siteId === primaryId) errors.push(`子站 id 不能与主站 id（${primaryId}）相同`);

  let basePath = normalizeBase(overrides.base_path ?? overrides.basePath ?? "").toLowerCase();
  if (!overrides.base_path && !overrides.basePath) basePath = targetLang ? `/${targetLang.toLowerCase()}/` : "/";
  if (basePath === "/" || !BASE_PATH_RE.test(basePath)) {
    errors.push(`子目录 "${basePath}" 格式不对：应类似 /vi-vn/（小写字母/数字/连字符，不能直接挂根目录）`);
  }
  return { ok: errors.length === 0, errors, id: siteId, lang: targetLang, base_path: basePath };
}

/** 从 client.config.yaml 读最小站点信息（独立运行 add_language 时用；初始化流程里直接传 clean）。 */
export async function loadClientSite(root = DEFAULT_ROOT) {
  const file = path.join(root, "client.config.yaml");
  const { doc } = await readYamlFile(file);
  if (!doc || typeof doc !== "object") throw new Error("找不到或无法解析 client.config.yaml");
  const site = doc.site && typeof doc.site === "object" ? doc.site : {};
  const facts = doc.facts && typeof doc.facts === "object" ? doc.facts : {};
  const project = asText(site.project);
  const domain = normalizeDomain(asText(site.domain)) || (project ? `${project}.pages.dev` : "");
  return {
    site: {
      id: asText(site.id),
      name: asText(site.name),
      brand: asText(site.brand),
      lang: asText(site.lang),
      domain,
      customDomain: normalizeDomain(asText(site.domain)),
      project,
      industry: asText(site.industry) || "auto",
      sector: asText(site.sector),
      product: asText(site.product),
      market: asText(site.market),
      origin: asText(site.origin),
      years: Number(site.years) || 0,
      email: asText(site.email),
      phone: asText(site.phone),
      primary: /^#[0-9a-fA-F]{6}$/.test(asText(site.primary_color)) ? asText(site.primary_color) : "#127bbf",
      accent: /^#[0-9a-fA-F]{6}$/.test(asText(site.accent_color)) ? asText(site.accent_color) : "#12b287",
      theme: asText(site.theme),
      languages: Array.isArray(site.languages) ? site.languages : [],
      language_review: site.language_review === true,
    },
    facts: {
      lead_time: asText(facts.lead_time),
      capacity: asText(facts.capacity),
      certification: asText(facts.certification),
      response: asText(facts.response),
    },
  };
}

/** 收集主语言资料，作为 Gemini 生成的输入。 */
export async function buildLanguageSource({ root, primarySite, client, lang }) {
  const primaryLang = asText(primarySite.lang) || asText(client?.site?.lang);
  if (!primaryLang) throw new Error("主站缺少语言配置（lang），请检查 sites.config.yaml");
  const termYaml = await readYamlFile(path.join(root, "content", "terminology.yaml"));
  const locale = termYaml.doc?.locales?.[primaryLang];
  if (!locale || !Array.isArray(locale.entities) || !locale.entities.length || !Array.isArray(locale.patterns) || !locale.patterns.length) {
    throw new Error(`content/terminology.yaml 里缺少主语言 ${primaryLang} 的术语/句式：请先完成一次客户站初始化（client_setup.mjs）`);
  }
  const entities = locale.entities.map((item) => ({
    id: asText(item.id),
    source: asText(item.source) || asText(item.term),
    term: asText(item.term),
    type: asText(item.type) || "product",
    tags: Array.isArray(item.tags) ? item.tags : [],
  }));
  const patterns = locale.patterns.map((item) => ({
    id: asText(item.id),
    template: asText(item.template),
    intent: asText(item.intent),
    page_type: asText(item.page_type),
    funnel: asText(item.funnel),
  }));

  const catalogYaml = await readYamlFile(path.join(root, "content", "catalog.yaml"));
  const products = [];
  for (const item of Array.isArray(catalogYaml.doc?.products) ? catalogYaml.doc.products : []) {
    const copy = item?.i18n?.[primaryLang];
    if (!item || !copy) continue;
    products.push({
      sku: asText(item.sku),
      name: asText(copy.name),
      tag: asText(copy.tag),
      bullets: (Array.isArray(copy.bullets) ? copy.bullets : []).map(asText).filter(Boolean),
      cta: asText(copy.cta),
    });
  }
  if (!products.length) {
    throw new Error(`content/catalog.yaml 里没有 ${primaryLang} 的产品文案：请先完成一次客户站初始化（client_setup.mjs）`);
  }

  const glossaryYaml = await readYamlFile(path.join(root, "content", "glossary.yaml"));
  const glossary = [];
  for (const item of Array.isArray(glossaryYaml.doc?.terms) ? glossaryYaml.doc.terms : []) {
    if (!item || !asText(item.anchor)) continue;
    glossary.push({
      anchor: asText(item.anchor),
      en: asText(item.en) || asText(item.anchor),
      term: asText(item[primaryLang]) || asText(item.anchor),
    });
  }

  const toolsYaml = await readYamlFile(path.join(root, "content", "tools.yaml"));
  let tools = null;
  const toolList = Array.isArray(toolsYaml.doc?.tools) ? toolsYaml.doc.tools : [];
  if (toolList.length) {
    const indexCopy = toolsYaml.doc?.index?.[primaryLang];
    const translatedTools = toolList
      .filter((item) => item && asText(item.id) && item.i18n && item.i18n[primaryLang])
      .map((item) => ({ id: asText(item.id), i18n: item.i18n[primaryLang] }));
    if (translatedTools.length) {
      tools = {
        index: indexCopy && typeof indexCopy === "object" ? indexCopy : null,
        tools: translatedTools,
      };
    }
  }

  const site = client?.site || {};
  return {
    lang,
    primaryLang,
    company: { brand: asText(site.brand), name: asText(site.name) },
    site: {
      sector: asText(site.sector),
      product: asText(site.product),
      market: asText(site.market),
      origin: asText(site.origin),
    },
    facts: {
      lead_time: asText(client?.facts?.lead_time),
      capacity: asText(client?.facts?.capacity),
      certification: asText(client?.facts?.certification),
      response: asText(client?.facts?.response),
    },
    entities,
    patterns,
    products,
    glossary,
    tools,
  };
}

/** 拼出发给 Gemini 的 user 消息（source + 输出结构说明）。 */
export function buildLanguagePrompt(source) {
  const schema = {
    language_name: "目标语言的本地名称，例如 Tiếng Việt (Việt Nam)",
    site: { sector: "string", product: "string", market: "string", origin: "string" },
    facts: { lead_time: "string", capacity: "string", certification: "string", response: "string" },
    entities: [{ id: "原样回填", term: "目标语言译名" }],
    patterns: [{ id: "英文小写字母/数字/连字符", template: "含 {entity} 的当地搜索短语模板" }],
    products: [{ sku: "原样回填", name: "产品名", tag: "短标签", bullets: ["与源逐条对应的卖点，数字和单位不变"], cta: "按钮文案" }],
    glossary: [{ anchor: "原样回填", term: "目标语言译名" }],
    ...(source.tools
      ? {
          tools: {
            index: "与 source.tools.index 相同 key 结构的目标语言文案（若 index 为 null 可省略）",
            tools: [{ id: "原样回填", i18n: "与源工具 i18n 相同 key 与数组长度结构的目标语言文案" }],
          },
        }
      : {}),
  };
  const payload = {
    target_language: { lang: source.lang, market: marketHint(source.lang) || source.lang },
    primary_language: source.primaryLang,
    output_schema: schema,
    source: {
      company: source.company,
      site: source.site,
      facts: source.facts,
      entities: source.entities,
      patterns_reference: source.patterns,
      products: source.products,
      glossary: source.glossary,
      tools: source.tools || null,
    },
  };
  return `请按 output_schema 的结构，把 source 本地化到 target_language，只输出一个 JSON 对象：\n${JSON.stringify(payload, null, 2)}`;
}

function numbersIn(value) {
  return String(value ?? "").match(/\d+(?:[.,]\d+)?/g) || [];
}

function cloneTranslated(src, got, at, errors) {
  if (typeof src === "string") {
    const value = typeof got === "string" ? got.trim() : "";
    if (src.trim() && !value) errors.push(`${at} 缺译文（应为非空字符串）`);
    return value || src;
  }
  if (Array.isArray(src)) {
    if (!Array.isArray(got)) {
      errors.push(`${at} 应为数组`);
      return src.map((item, i) => cloneTranslated(item, undefined, `${at}[${i}]`, []));
    }
    if (got.length !== src.length) errors.push(`${at} 数组长度应与源一致（${src.length} 条，实际 ${got.length} 条）`);
    return src.map((item, i) => cloneTranslated(item, got[i], `${at}[${i}]`, errors));
  }
  if (src && typeof src === "object") {
    const usable = got && typeof got === "object" && !Array.isArray(got);
    if (!usable) errors.push(`${at} 应为对象`);
    const out = {};
    for (const key of Object.keys(src)) out[key] = cloneTranslated(src[key], usable ? got[key] : undefined, `${at}.${key}`, errors);
    return out;
  }
  return src;
}

function validateToolsPack(sourceTools, got, errors) {
  const usable = got && typeof got === "object" && !Array.isArray(got);
  if (!usable) errors.push("tools 应为对象（包含 index 与 tools）");
  const safe = usable ? got : {};
  const indexCopy = sourceTools.index ? cloneTranslated(sourceTools.index, safe.index, "tools.index", errors) : null;
  const gotById = new Map(
    (Array.isArray(safe.tools) ? safe.tools : [])
      .filter((item) => item && typeof item === "object")
      .map((item) => [asText(item.id), item]),
  );
  const tools = sourceTools.tools.map((srcTool) => {
    const gotTool = gotById.get(srcTool.id);
    if (!gotTool) {
      errors.push(`tools.tools 缺少 id=${srcTool.id} 的译文`);
      return { id: srcTool.id, i18n: srcTool.i18n };
    }
    return { id: srcTool.id, i18n: cloneTranslated(srcTool.i18n, gotTool.i18n, `tools.tools[${srcTool.id}].i18n`, errors) };
  });
  return { index: indexCopy, tools };
}

/**
 * 校验并规整 Gemini 返回的语言包。
 * 返回 { errors, pack }：errors 为空时 pack 为可直接写入文件的规整结果。
 */
export function validateLanguagePack(raw, source) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["输出必须是一个 JSON 对象"], pack: null };
  }
  const str = (value) => (typeof value === "string" ? value.trim() : "");

  const languageName = str(raw.language_name);
  if (!languageName) errors.push("language_name 不能为空");

  const site = {};
  for (const key of ["sector", "product", "market", "origin"]) {
    const srcValue = asText(source.site?.[key]);
    const value = str(raw.site?.[key]);
    if (srcValue && !value) errors.push(`site.${key} 不能为空`);
    site[key] = value || srcValue;
  }

  const facts = {};
  for (const key of ["lead_time", "capacity", "certification", "response"]) {
    const srcValue = asText(source.facts?.[key]);
    const value = str(raw.facts?.[key]);
    if (srcValue && !value) errors.push(`facts.${key} 不能为空`);
    facts[key] = value || srcValue;
  }

  const entityMap = new Map(
    (Array.isArray(raw.entities) ? raw.entities : [])
      .filter((item) => item && typeof item === "object")
      .map((item) => [str(item.id), str(item.term)]),
  );
  const entities = [];
  for (const item of source.entities) {
    const term = entityMap.get(item.id) || "";
    if (!term) errors.push(`entities 缺少 id=${item.id} 的译名`);
    entities.push({ ...item, term: term || item.term });
  }

  const rawPatterns = Array.isArray(raw.patterns) ? raw.patterns : [];
  if (rawPatterns.length !== source.patterns.length) {
    errors.push(`patterns 条数应为 ${source.patterns.length}，实际 ${rawPatterns.length}`);
  }
  const patterns = [];
  const seenPatternIds = new Set();
  source.patterns.forEach((ref, index) => {
    const got = rawPatterns[index] && typeof rawPatterns[index] === "object" ? rawPatterns[index] : {};
    const id = str(got.id) || ref.id;
    const template = str(got.template) || ref.template;
    if (!SITE_ID_RE.test(id)) errors.push(`patterns[${index}].id 只能用英文小写字母/数字/连字符（收到 "${id}"）`);
    else if (seenPatternIds.has(id)) errors.push(`patterns[${index}].id 重复（"${id}"）`);
    seenPatternIds.add(id);
    const placeholderCount = (template.match(/\{entity\}/g) || []).length;
    if (placeholderCount !== 1) errors.push(`patterns[${index}].template 必须恰好包含一次 {entity}（当前 ${placeholderCount} 次）`);
    if (template.length > 90) errors.push(`patterns[${index}].template 过长（${template.length} 字符）`);
    const intent = VALID_INTENTS.includes(asText(ref.intent)) ? ref.intent : "informational";
    const pageType = VALID_PAGE_TYPES.includes(asText(ref.page_type)) ? ref.page_type : "article";
    const funnel = VALID_FUNNELS.includes(asText(ref.funnel)) ? ref.funnel : "middle";
    patterns.push({ id, template, intent, page_type: pageType, funnel });
  });

  const rawProducts = new Map(
    (Array.isArray(raw.products) ? raw.products : [])
      .filter((item) => item && typeof item === "object")
      .map((item) => [str(item.sku), item]),
  );
  const products = [];
  for (const src of source.products) {
    const got = rawProducts.get(src.sku);
    if (!got) {
      errors.push(`products 缺少 sku=${src.sku}`);
      continue;
    }
    const name = str(got.name);
    const tag = str(got.tag) || src.tag;
    const cta = str(got.cta) || src.cta;
    const bullets = (Array.isArray(got.bullets) ? got.bullets : []).map(str);
    if (!name) errors.push(`products[${src.sku}].name 不能为空`);
    if (src.tag && !str(got.tag)) errors.push(`products[${src.sku}].tag 不能为空`);
    if (src.cta && !str(got.cta)) errors.push(`products[${src.sku}].cta 不能为空`);
    if (bullets.length !== src.bullets.length) {
      errors.push(`products[${src.sku}].bullets 条数应与源一致（${src.bullets.length} 条，实际 ${bullets.length} 条）`);
    } else {
      src.bullets.forEach((srcBullet, index) => {
        const want = numbersIn(srcBullet);
        const gotNumbers = numbersIn(bullets[index]);
        const missing = want.filter((token) => !gotNumbers.includes(token));
        if (missing.length) {
          errors.push(`products[${src.sku}].bullets[${index}] 丢了数字/规格：${missing.join(", ")}（数字和单位必须原样保留）`);
        }
      });
    }
    products.push({ sku: src.sku, name: name || src.name, tag, bullets: bullets.length ? bullets : src.bullets, cta });
  }

  const glossMap = new Map(
    (Array.isArray(raw.glossary) ? raw.glossary : [])
      .filter((item) => item && typeof item === "object")
      .map((item) => [str(item.anchor), str(item.term)]),
  );
  const glossary = [];
  for (const item of source.glossary) {
    const term = glossMap.get(item.anchor) || "";
    if (!term) errors.push(`glossary 缺少 anchor="${item.anchor}" 的译名`);
    glossary.push({ anchor: item.anchor, term: term || item.term });
  }

  let tools = null;
  if (source.tools) tools = validateToolsPack(source.tools, raw.tools, errors);

  if (errors.length) return { errors, pack: null };
  return {
    errors: [],
    pack: {
      language_name: languageName,
      site,
      facts,
      entities,
      patterns,
      products,
      glossary,
      ...(tools ? { tools } : {}),
    },
  };
}

/**
 * 调 Gemini 生成语言包：输出不合法/缺字段/丢数字时，把问题回传给模型让它修（最多 attempts 次）。
 * ask(messages) → Promise<string | { content }>
 */
export async function generateLanguagePack({ source, ask, attempts = 3 } = {}) {
  if (typeof ask !== "function") throw new Error("generateLanguagePack 需要 ask(messages) 函数");
  const messages = [
    { role: "system", content: LANGUAGE_SYSTEM_PROMPT },
    { role: "user", content: buildLanguagePrompt(source) },
  ];
  let lastErrors = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const reply = await ask(messages);
    const content = typeof reply === "string" ? reply : reply?.content;
    let parsed = null;
    let parseError = null;
    try {
      parsed = extractJson(content);
    } catch (error) {
      parseError = error.message;
    }
    if (!parseError) {
      const checked = validateLanguagePack(parsed, source);
      if (!checked.errors.length) return { pack: checked.pack, attempts: attempt };
      lastErrors = checked.errors;
    } else {
      lastErrors = [parseError];
    }
    messages.push({ role: "assistant", content: String(content || "").slice(-6000) });
    messages.push({
      role: "user",
      content: `上一次输出不符合要求，请逐条修正后重新输出完整 JSON（只输出 JSON 对象，不要解释、不要 markdown 代码块）：\n${lastErrors
        .slice(0, 20)
        .map((item) => `- ${item}`)
        .join("\n")}`,
    });
  }
  throw new Error(`Gemini 生成的语言包未通过校验（重试 ${attempts} 次）：${lastErrors.slice(0, 5).join("；")}`);
}

/** 把语言包写入 terminology / catalog / glossary / tools / sites.config.yaml。 */
export async function applyLanguagePack({ root, primarySite, client, target, pack, report }) {
  const lang = target.lang;
  report.files = report.files || [];

  // 1) terminology.yaml
  const termFile = path.join(root, "content", "terminology.yaml");
  const termYaml = await readYamlFile(termFile);
  if (!termYaml.doc || typeof termYaml.doc !== "object") throw new Error("content/terminology.yaml 不存在或格式不对");
  termYaml.doc.locales = termYaml.doc.locales && typeof termYaml.doc.locales === "object" ? termYaml.doc.locales : {};
  termYaml.doc.locales[lang] = {
    language_name: pack.language_name,
    entities: pack.entities,
    patterns: pack.patterns,
  };
  termYaml.doc.updated = todayIso();
  await writeYamlFile(termFile, termYaml.doc, termYaml.header);
  report.files.push("content/terminology.yaml");

  // 2) catalog.yaml
  const catalogFile = path.join(root, "content", "catalog.yaml");
  const catalogYaml = await readYamlFile(catalogFile);
  if (!catalogYaml.doc || !Array.isArray(catalogYaml.doc.products)) throw new Error("content/catalog.yaml 不存在或格式不对");
  const copyBySku = new Map(pack.products.map((item) => [item.sku, item]));
  for (const product of catalogYaml.doc.products) {
    if (!product) continue;
    const sku = asText(product.sku);
    const copy = copyBySku.get(sku);
    if (!copy) {
      report.warnings.push(`catalog.yaml 的产品 ${sku} 没有主语言基准文案，跳过 ${lang} 译文`);
      continue;
    }
    product.i18n = product.i18n && typeof product.i18n === "object" ? product.i18n : {};
    product.i18n[lang] = { name: copy.name, tag: copy.tag, bullets: copy.bullets, cta: copy.cta };
  }
  await writeYamlFile(catalogFile, catalogYaml.doc, catalogYaml.header);
  report.files.push("content/catalog.yaml");

  // 3) glossary.yaml
  const glossaryFile = path.join(root, "content", "glossary.yaml");
  const glossaryYaml = await readYamlFile(glossaryFile);
  if (glossaryYaml.doc && Array.isArray(glossaryYaml.doc.terms)) {
    const termByAnchor = new Map(pack.glossary.map((item) => [item.anchor, item.term]));
    for (const term of glossaryYaml.doc.terms) {
      if (!term || !asText(term.anchor)) continue;
      const native = termByAnchor.get(asText(term.anchor));
      if (native) term[lang] = native;
    }
    await writeYamlFile(glossaryFile, glossaryYaml.doc, glossaryYaml.header);
    report.files.push("content/glossary.yaml");
  }

  // 4) tools.yaml（客户站默认没有工具页，有才写）
  if (pack.tools) {
    const toolsFile = path.join(root, "content", "tools.yaml");
    const toolsYaml = await readYamlFile(toolsFile);
    if (toolsYaml.doc && typeof toolsYaml.doc === "object") {
      const doc = toolsYaml.doc;
      if (pack.tools.index) {
        doc.index = doc.index && typeof doc.index === "object" ? doc.index : {};
        doc.index[lang] = pack.tools.index;
      }
      const byId = new Map(pack.tools.tools.map((item) => [item.id, item.i18n]));
      for (const item of Array.isArray(doc.tools) ? doc.tools : []) {
        const copy = byId.get(asText(item?.id));
        if (!copy) continue;
        item.i18n = item.i18n && typeof item.i18n === "object" ? item.i18n : {};
        item.i18n[lang] = copy;
      }
      doc.defaults = doc.defaults && typeof doc.defaults === "object" ? doc.defaults : {};
      doc.defaults.locale = doc.defaults.locale && typeof doc.defaults.locale === "object" ? doc.defaults.locale : {};
      doc.defaults.locale[lang] = lang;
      await writeYamlFile(toolsFile, doc, toolsYaml.header);
      report.files.push("content/tools.yaml");
    }
  }

  // 5) sites.config.yaml（登记子语言站点）
  const sitesFile = path.join(root, "sites.config.yaml");
  const sitesYaml = await readYamlFile(sitesFile);
  if (!sitesYaml.doc || !Array.isArray(sitesYaml.doc.sites)) throw new Error("sites.config.yaml 不存在或格式不对");
  const primaryDeploy = primarySite.deploy && typeof primarySite.deploy === "object" ? primarySite.deploy : {};
  const entry = {
    id: target.id,
    name: asText(primarySite.name) || asText(client?.site?.name) || target.id,
    lang,
    domain: asText(primarySite.domain) || asText(client?.site?.domain),
    base_path: target.base_path,
    template: asText(primarySite.template) || "template-auto",
    timezone: timezoneFor(lang),
    publish_window: asText(primarySite.publish_window) || "09:00-11:00",
    topic_clusters: Array.isArray(primarySite.topic_clusters) && primarySite.topic_clusters.length
      ? primarySite.topic_clusters
      : [pack.site.product, pack.site.sector].filter(Boolean),
    active: true,
    deploy: {
      provider: asText(primaryDeploy.provider) || "cloudflare-pages",
      project: asText(primaryDeploy.project) || asText(client?.site?.project),
      region: asText(primaryDeploy.region) || "auto",
    },
  };
  const list = sitesYaml.doc.sites;
  const index = list.findIndex((item) => item && asText(item.id) === target.id);
  if (index >= 0) {
    const prev = list[index];
    const prevDeploy = prev.deploy && typeof prev.deploy === "object" ? prev.deploy : {};
    list[index] = {
      ...entry,
      ...prev,
      id: target.id,
      lang,
      domain: entry.domain,
      base_path: target.base_path,
      deploy: { ...entry.deploy, ...prevDeploy, provider: entry.deploy.provider, project: entry.deploy.project },
    };
  } else {
    list.push(entry);
  }
  await writeYamlFile(sitesFile, sitesYaml.doc, sitesYaml.header);
  report.files.push("sites.config.yaml");
  return entry;
}

async function pickHeroImage(root, primaryId) {
  try {
    const intake = JSON.parse(await fs.readFile(path.join(root, "state", "intake_report.json"), "utf8"));
    if (intake?.hero?.file) return "auto";
  } catch {
    // fall through to the asset ledger
  }
  try {
    const ledger = JSON.parse(await fs.readFile(path.join(root, "state", "site_assets.json"), "utf8"));
    const file = ledger?.sites?.[primaryId]?.hero?.file;
    if (file) return `img/${path.basename(file)}`;
  } catch {
    // let scaffoldSite produce its own actionable error
  }
  return "auto";
}

async function resolveSkeletonId(root, client, pack) {
  const declared = asText(client?.site?.industry);
  if (declared && declared !== "auto") return declared;
  const skeletons = await listIndustrySkeletons(root);
  const primaryQuery = [client?.site?.sector, client?.site?.product, client?.site?.market, client?.site?.name]
    .map(asText)
    .filter(Boolean)
    .join(" ");
  let match = matchIndustry(skeletons, primaryQuery);
  if (!match) match = matchIndustry(skeletons, [pack.site.sector, pack.site.product, pack.site.market].filter(Boolean).join(" "));
  if (!match) {
    throw new Error(`无法为子站匹配行业骨架（可用: ${skeletons.map((item) => item.id).join("、") || "无"}）`);
  }
  return match.industry;
}

/**
 * 给一个站点仓库加一种语言（核心入口）。不抛异常，所有问题放进 report.errors。
 * options: { root, lang, id?, base_path?, client?, refresh?, draftOnly?, ask? }
 */
export async function ensureLanguage(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const report = {
    ok: true,
    lang: asText(options.lang),
    site_id: "",
    base_path: "",
    draft_only: Boolean(options.draftOnly),
    generated: false,
    reused_pack: false,
    applied: false,
    files: [],
    warnings: [],
    errors: [],
    steps: [],
  };
  try {
    const client = options.client || (await loadClientSite(root));
    const sitesFile = path.join(root, "sites.config.yaml");
    const sitesYaml = await readYamlFile(sitesFile);
    if (!sitesYaml.doc || !Array.isArray(sitesYaml.doc.sites) || !sitesYaml.doc.sites.length) {
      throw new Error("sites.config.yaml 不存在或还没有站点：请先跑一遍客户站一键初始化（client_setup.mjs）");
    }
    const sites = sitesYaml.doc.sites;
    const primarySite = sites.find((item) => item && asText(item.id) === asText(client?.site?.id))
      || sites.find((item) => item && normalizeBase(item.base_path) === "/");
    if (!primarySite) throw new Error("sites.config.yaml 里找不到主站点（base_path: /）");

    const target = deriveLanguageSite(primarySite, options.lang, { id: options.id, base_path: options.base_path });
    if (!target.ok) throw new Error(target.errors.join("；"));
    report.lang = target.lang;
    report.site_id = target.id;
    report.base_path = target.base_path;

    // 与组内已有站点做冲突检查（同语言重复 / 子目录占用 / 目录嵌套）
    for (const item of sites) {
      if (!item || asText(item.id) === target.id) continue;
      const otherId = asText(item.id);
      const otherBase = normalizeBase(item.base_path);
      if (asText(item.lang) === target.lang) {
        throw new Error(`sites.config.yaml 里已经有 ${target.lang} 的站点 ${otherId}；如需重建请直接改那个站点或删掉后重试`);
      }
      if (otherBase === target.base_path) throw new Error(`子目录 ${target.base_path} 已被站点 ${otherId} 占用`);
      if (otherBase !== "/" && target.base_path !== "/" && (otherBase.startsWith(target.base_path) || target.base_path.startsWith(otherBase))) {
        throw new Error(`子目录 ${target.base_path} 与站点 ${otherId} 的 ${otherBase} 互相嵌套，请换一个子目录（如 /${target.lang.toLowerCase()}-v2/）`);
      }
    }

    const source = await buildLanguageSource({ root, primarySite, client, lang: target.lang });
    const packRel = `content/languages/${target.lang}.json`;
    const packFile = path.join(root, packRel);

    let pack = null;
    let rawPack = null;
    try {
      rawPack = await fs.readFile(packFile, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (rawPack && !options.refresh) {
      let parsed;
      try {
        parsed = JSON.parse(rawPack);
      } catch {
        throw new Error(`${packRel} 不是合法 JSON；请加 --refresh 重新生成语言包`);
      }
      const checked = validateLanguagePack(parsed, source);
      if (checked.errors.length) {
        throw new Error(`${packRel} 校验没通过（${checked.errors.slice(0, 3).join("；")}）；请加 --refresh 重新生成语言包`);
      }
      pack = checked.pack;
      report.reused_pack = true;
      report.steps.push(`复用已有语言包 ${packRel}（不重复调用 Gemini；要重新生成加 --refresh）`);
    } else {
      let ask = options.ask;
      let modelLabel = process.env.XINGHE_MODEL || "gem-4-neon";
      if (!ask) {
        const gemini = await resolveGeminiConfig(process.env);
        if (!gemini.ok) {
          const hint = gemini.keyFileError ? `（${gemini.keyFileError}）` : "";
          throw new Error(
            `缺少星核广场 API Key（XINGHE_API_KEY）${hint}：客户仓库请在 GitHub Secrets 里加 XINGHE_API_KEY；本机可设置环境变量或 XINGHE_KEY_FILE 指向数字人工厂的 data/workbench.json`,
          );
        }
        modelLabel = gemini.model;
        ask = (messages) => geminiAsk({ messages, config: gemini });
      }
      report.steps.push(`调用 Gemini（${modelLabel}）生成 ${target.lang} 语言包…`);
      const generated = await generateLanguagePack({ source, ask, attempts: 3 });
      pack = generated.pack;
      report.generated = true;
      await fs.mkdir(path.dirname(packFile), { recursive: true });
      await fs.writeFile(packFile, `${JSON.stringify(pack, null, 2)}\n`, "utf8");
      report.files.push(packRel);
      report.steps.push(`语言包已生成：${packRel}（第 ${generated.attempts} 次通过校验）`);
    }

    if (report.draft_only) {
      report.steps.push("draft 模式：只保存语言包草案，未写入站点与内容；确认后去掉 draft 开关（site.language_review）重跑即可应用");
      return report;
    }

    const entry = await applyLanguagePack({ root, primarySite, client, target, pack, report });
    report.applied = true;
    report.steps.push(`已写入 terminology / catalog / glossary / sites.config.yaml（子站 ${target.id}，子目录 ${target.base_path}）`);

    // 子站模板（本地化行业骨架）
    const siteHtml = path.join(root, "sites", target.id, "index.html");
    if (options.refresh || !existsSync(siteHtml)) {
      const industry = await resolveSkeletonId(root, client, pack);
      const heroImage = await pickHeroImage(root, asText(primarySite.id));
      let result;
      try {
        result = await scaffoldSite({
          root,
          site: target.id,
          name: entry.name,
          domain: entry.domain,
          lang: target.lang,
          industry,
          sector: pack.site.sector,
          brand: asText(client?.site?.brand) || asText(client?.site?.name),
          product: pack.site.product,
          market: pack.site.market,
          origin: pack.site.origin,
          years: client?.site?.years,
          facts: {
            lead_time: pack.facts.lead_time,
            capacity: pack.facts.capacity,
            certification: pack.facts.certification,
            response: pack.facts.response,
          },
          primary: asText(client?.site?.primary) || "#127bbf",
          accent: asText(client?.site?.accent) || "#12b287",
          theme: asText(client?.site?.theme) || undefined,
          email: asText(client?.site?.email),
          phone: asText(client?.site?.phone),
          assetsFrom: "content/materials/assets",
          heroImage,
          force: true,
          registerConfig: false,
          writeOnboarding: false,
        });
      } catch (error) {
        throw new Error(`生成子站模板 sites/${target.id}/ 失败：${error?.message || error}`);
      }
      const html = await fs.readFile(siteHtml, "utf8");
      const audit = auditSkeletonHtml(html, { site: target.id, baseDir: path.join(root, "sites", target.id) });
      if (!audit.ok) {
        throw new Error(`子站骨架自检未通过：${audit.failures.map((item) => item.detail).join("；")}`);
      }
      // 多语言一致性门禁：子站正文必须是目标语言，且不能与主站首页正文几乎相同（防假翻译/判重）
      const primaryHtmlPath = path.join(root, "sites", asText(primarySite.id), "index.html");
      if (existsSync(primaryHtmlPath)) {
        const groupAudit = auditLanguageGroup([
          { site: asText(primarySite.id), lang: asText(primarySite.lang), basePath: "/", html: await fs.readFile(primaryHtmlPath, "utf8") },
          { site: target.id, lang: target.lang, basePath: target.base_path, html },
        ]);
        if (!groupAudit.ok) {
          throw new Error(`子站语言质量门禁未通过：${groupAudit.failures.map((item) => `${item.id} — ${item.detail}`).join("；")}`);
        }
        if (groupAudit.checks.length) report.steps.push(`语言一致性门禁通过（${target.lang} 目标文字占比与正文相似度均达标）`);
      }
      for (const warning of result.warnings || []) {
        if (!String(warning).includes("img 已存在")) report.warnings.push(String(warning));
      }
      report.files.push(`sites/${target.id}/index.html`);
      report.steps.push(`已生成 ${target.lang} 子站模板 sites/${target.id}/（骨架 ${result.industry}）`);
    } else {
      report.steps.push(`子站模板 sites/${target.id}/ 已存在（要按新语言包重画加 --refresh）`);
    }

    // 子站事实库（写稿只能引用这里的事实）
    const factsFile = path.join(root, "content", "facts", `${target.id}.yaml`);
    if (options.refresh || report.generated || !existsSync(factsFile)) {
      const factsResult = await buildFacts({ root, site: target.id, includeWeb: false });
      report.files.push(`content/facts/${target.id}.yaml`);
      for (const warning of factsResult.warnings || []) {
        if (!String(warning).includes("未提供官网 URL")) report.warnings.push(String(warning));
      }
      report.steps.push(`已生成事实库 content/facts/${target.id}.yaml（${factsResult.counts?.total ?? 0} 条）`);
    }
  } catch (error) {
    report.ok = false;
    report.errors.push(String(error?.message || error));
  }
  return report;
}

function parseCli(argv) {
  const args = { root: DEFAULT_ROOT, langs: [], json: false, refresh: false, draft: false, help: false, basePath: "", id: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (part === "--json") args.json = true;
    else if (part === "--refresh") args.refresh = true;
    else if (part === "--draft") args.draft = true;
    else if (part === "--help" || part === "-h") args.help = true;
    else if (part === "--lang") args.langs.push(String(argv[++i] || ""));
    else if (part.startsWith("--lang=")) args.langs.push(part.slice(7));
    else if (part === "--base-path") args.basePath = String(argv[++i] || "");
    else if (part.startsWith("--base-path=")) args.basePath = part.slice(12);
    else if (part === "--id") args.id = String(argv[++i] || "");
    else if (part.startsWith("--id=")) args.id = part.slice(5);
    else if (part === "--root") args.root = path.resolve(String(argv[++i] || "."));
    else if (part.startsWith("--root=")) args.root = path.resolve(part.slice(7));
    else throw new Error(`不认识的参数：${part}`);
  }
  return args;
}

async function resolveTargets(args) {
  if (args.langs.length) {
    const langs = [...new Set(args.langs.map((item) => item.trim()).filter(Boolean))];
    if (langs.length > 1 && (args.basePath || args.id)) {
      throw new Error("一次处理多个语言时不要指定 --base-path / --id（子目录与子站 id 会自动推导）");
    }
    return langs.map((lang) => ({ lang, id: args.id, base_path: args.basePath }));
  }
  const client = await loadClientSite(args.root);
  const { entries, errors } = normalizeLanguageEntries(client.site.languages);
  if (errors.length) throw new Error(errors.join("；"));
  if (!entries.length) {
    throw new Error("没有指定要加的语言：请加 --lang vi-VN，或在 client.config.yaml 的 site.languages 里配置（例如 languages: [vi-VN]）");
  }
  return entries.map((entry) => ({ lang: entry.lang, id: entry.id || "", base_path: entry.base_path || "" }));
}

function printHuman(reports, args) {
  let ok = true;
  for (const report of reports) {
    if (!report.ok) {
      ok = false;
      console.log(`✗ 语言 ${report.lang || "?"} 未完成：`);
      for (const error of report.errors) console.log(`   - ${error}`);
      continue;
    }
    const tag = report.draft_only ? "草案已生成" : report.reused_pack && !report.generated ? "已就绪（复用已有语言包）" : "已就绪";
    console.log(`✓ 语言 ${report.lang} ${tag}：子站 ${report.site_id}（${report.base_path}）`);
    for (const step of report.steps) console.log(`   · ${step}`);
    for (const warning of report.warnings) console.log(`   ! ${warning}`);
  }
  if (ok && reports.some((item) => !item.draft_only)) {
    console.log("\n下一步：python run_pipeline.py 构建并校验（或重跑客户站一键初始化），子目录会合并在主站产物里一起部署。");
  }
  if (!ok) process.exitCode = 1;
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "用法: node scripts/add_language.mjs --lang vi-VN [--base-path /vi-vn/] [--id acme-vi-vn] [--refresh] [--draft] [--root <dir>] [--json]",
        "      node scripts/add_language.mjs            # 读取 client.config.yaml 的 site.languages 逐个补齐",
        "",
        "环境变量: XINGHE_API_KEY（星核广场 Key） / XINGHE_MODEL（默认 gem-4-neon） / XINGHE_API_BASE / XINGHE_KEY_FILE（本机调试）",
        "说明: 不带 --refresh 时会复用 content/languages/<lang>.json，不重复调用 Gemini；--draft 只生成草案不写入站点。",
      ].join("\n"),
    );
    return;
  }
  const targets = await resolveTargets(args);
  const reports = [];
  for (const item of targets) {
    const report = await ensureLanguage({
      root: args.root,
      lang: item.lang,
      id: item.id,
      base_path: item.base_path,
      refresh: args.refresh,
      draftOnly: args.draft,
    });
    reports.push(report);
  }
  if (args.json) console.log(JSON.stringify({ ok: reports.every((item) => item.ok), languages: reports }, null, 2));
  else printHuman(reports, args);
  if (!reports.every((item) => item.ok)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`✗ 加语言失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
