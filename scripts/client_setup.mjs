#!/usr/bin/env node
/**
 * client_setup.mjs — 客户站一键初始化（读取 client.config.yaml → 生成内容/站点/事实库）
 *
 * 用法：
 *   node scripts/client_setup.mjs --check-only [--skip-env] [--json]   # 只体检，不写任何文件
 *   node scripts/client_setup.mjs [--root <dir>] [--json]             # 体检 + 生成站点/内容/事实库
 *
 * 设计目标：
 *   - 客户只改一个文件（client.config.yaml）+ 上传图片到 content/materials/ + 配好 GitHub Secrets；
 *   - 缺什么直接用大白话说清楚（不出现堆栈/英文报错），第一次点按钮就能跑通；
 *   - 不编造事实：profile / site-facts / catalog 全部来自客户填写；官网抓取只补充素材；
 *   - 每一步可重复执行（幂等）：改完配置再点一次即可重新生成。
 */
import fs from "node:fs/promises";
import { readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { normalizeLanguageEntries } from "./add_language.mjs";
import { resolveGeminiConfig } from "./lib/gemini.mjs";
import { THEMES } from "./lib/site_design.mjs";
import { extractTrustBlock, upsertTrustBlock } from "./lib/trust_intake.mjs";
import { persistTranslatedConfig, translateCjkConfig } from "./lib/translate_config.mjs";
import {
  SUPPORTED_LANGS,
  languageName,
  marketFallback,
  patternsFor,
  timezoneFor,
  uiFor,
} from "./lib/languages.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"]);
const SITE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{1,52}$/;
const SKU_RE = /^[a-z0-9][a-z0-9-]*$/;
const PRODUCT_STATUSES = new Set(["active", "hidden", "discontinued"]);
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 内置行业骨架 id 从 content/industry-skeletons/*.yaml 动态读取（新增骨架无需再改校验代码）。 */
const FALLBACK_INDUSTRIES = ["industrial-equipment", "logistics-manufacturing"];
export function listIndustryOptions(root = DEFAULT_ROOT) {
  for (const base of [root, DEFAULT_ROOT]) {
    if (!base) continue;
    try {
      const ids = readdirSync(path.join(base, "content", "industry-skeletons"))
        .filter((name) => /\.ya?ml$/i.test(name))
        .map((name) => name.replace(/\.ya?ml$/i, ""))
        .sort();
      if (ids.length) return ids;
    } catch {
      // try next candidate (e.g. tests pass a temp root without content/)
    }
  }
  return FALLBACK_INDUSTRIES;
}

function parseCli(argv) {
  const args = { root: DEFAULT_ROOT, checkOnly: false, skipEnv: false, json: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--check-only") args.checkOnly = true;
    else if (a === "--skip-env") args.skipEnv = true;
    else if (a === "--json") args.json = true;
    else if (a === "--force") args.force = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--root") args.root = path.resolve(argv[++i] || ".");
    else if (a.startsWith("--root=")) args.root = path.resolve(a.slice(7));
  }
  return args;
}

export async function walkMaterialFiles(dir, base = dir) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    // 注意：content/materials/assets/ 是 intake_profile 存放官网抓取图/主视觉候选的目录，
    // 图片体检必须把它算进去；只跳过 node_modules 与点开头的目录。
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkMaterialFiles(abs, base));
    else if (entry.isFile()) out.push(path.relative(base, abs).replaceAll("\\", "/"));
  }
  return out;
}

function text(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function asList(value) {
  if (Array.isArray(value)) return value.map((v) => text(v)).filter(Boolean);
  const s = text(value);
  return s ? [s] : [];
}

async function readConfigFile(root) {
  const configPath = path.join(root, "client.config.yaml");
  let raw;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch {
    return { error: "找不到 client.config.yaml（请确认仓库根目录有这个文件）" };
  }
  let doc;
  try {
    doc = parseYaml(raw);
  } catch (error) {
    return { error: `client.config.yaml 格式写错了（YAML 解析失败）：${String(error?.message || error).slice(0, 200)}` };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { error: "client.config.yaml 内容为空或格式不对（需要是一个 YAML 对象）" };
  }
  return { config: doc, raw };
}

/** 事实值清洗：把 "Годовая мощность: 3 млн комплектов" 这类「标签: 数值」拆成纯数值，
 *  标签交给骨架的 facts_labels / 审计兜底；ISO 9001:2015 这类标准号保持原样。 */
export function normalizeFactValue(raw) {
  const value = String(raw ?? "").replace(/\s+/g, " ").trim();
  const m = /^([^:：]{3,42})[:：]\s*(.{2,42})$/.exec(value);
  if (!m) return value;
  const left = m[1].trim();
  const right = m[2].trim();
  if (/^(iso|ce|gb|iec|en|astm|din|api|ul|rohs|reach|fda)\b/i.test(left)) return value;
  if (!/[A-Za-zА-Яа-яЁё\u4e00-\u9fff]{3}/.test(left)) return value;
  if (!/[0-9A-Za-zА-Яа-яЁё]/.test(right)) return value;
  return right;
}

/** 对外的公司英文名必须是纯拉丁公司名：抓到中文站标题（如 "产品与技术-浙江开创环保科技股份有限公司"）时退回品牌名。 */
export function cleanLatinCompanyName(value, fallback) {
  const v = String(value ?? "").trim();
  if (!v) return fallback;
  if (/[\u4e00-\u9fff]/.test(v)) return fallback;
  if (/产品|技术|首页|官网|公司简介|contact|home/i.test(v) && v.length > 40) return fallback;
  if (v.length > 90) return fallback;
  return v;
}

export function validateConfig(cfg, { root, images = [] } = {}) {
  const errors = [];
  const warnings = [];
  const add = (msg) => errors.push(msg);

  const site = (cfg && typeof cfg.site === "object" && cfg.site) || {};
  const facts = (cfg && typeof cfg.facts === "object" && cfg.facts) || {};
  const company = (cfg && typeof cfg.company === "object" && cfg.company) || {};
  const ga4 = (cfg && typeof cfg.ga4 === "object" && cfg.ga4) || {};
  const google = (cfg && typeof cfg.google === "object" && cfg.google) || {};

  const id = text(site.id);
  if (!id) add("site.id 还没填：站点代号（小写字母/数字/连字符，例如 acme-mx）");
  else if (!SITE_ID_RE.test(id)) add(`site.id 格式不对（"${id}"）：只能用小写字母、数字、连字符，例如 acme-mx`);

  const brand = text(site.brand);
  if (!brand) add("site.brand 还没填：品牌短名（如 ACME），会加在网页标题后面");

  const name = text(site.name);
  if (!name) add("site.name 还没填：站点/公司展示名（当地语言或英文）");

  const lang = text(site.lang);
  if (!lang) add(`site.lang 还没填：选一个目标语言代码（如 es-MX、vi-VN、en-US、pt-BR 等，支持 ${SUPPORTED_LANGS.length} 种）`);
  else if (!SUPPORTED_LANGS.includes(lang)) add(`site.lang 目前只支持以下 ${SUPPORTED_LANGS.length} 种语言：${SUPPORTED_LANGS.join(" / ")}，收到 "${lang}"`);

  // 可选：site.languages —— 单域名多语言子目录（Gemini 自动生成文案）
  const languageCheck = normalizeLanguageEntries(site.languages);
  for (const message of languageCheck.errors) add(message);
  for (const entry of languageCheck.entries) {
    if (lang && entry.lang === lang) add(`site.languages 里的 ${entry.lang} 与默认语言 site.lang 相同，不需要再配置`);
  }

  const project = text(site.project);
  if (!project) add("site.project 还没填：Cloudflare Pages 项目名（小写字母/数字/连字符，例如 acme-site，需全球唯一）");
  else if (!PROJECT_RE.test(project)) add(`site.project 格式不对（"${project}"）：3–53 位小写字母/数字/连字符，不能以连字符开头或结尾`);

  let domain = text(site.domain).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (domain && !DOMAIN_RE.test(domain)) add(`site.domain 格式不对（"${domain}"）：应类似 www.yourbrand.com；暂时没有域名就留空 ""`);
  if (!domain) warnings.push("site.domain 留空：会先用 <project>.pages.dev 作为测试域名，绑定正式域名后改这里再重跑初始化即可");

  const product = text(site.product);
  if (!product) add("site.product 还没填：主打产品/品类（当地语言，例如 bombas industriales）");
  const market = text(site.market);
  if (!market) add("site.market 还没填：目标客户/市场（当地语言，例如 plantas de agua en México）");
  const origin = text(site.origin);
  if (!origin) add("site.origin 还没填：工厂/公司所在地（当地语言）");
  const years = Number(site.years);
  if (!site.years && site.years !== 0) add("site.years 还没填：行业年限（数字，例如 12）");
  else if (!Number.isFinite(years) || years <= 0) add(`site.years 必须是大于 0 的数字，收到 "${site.years}"`);
  const email = text(site.email);
  if (email && !EMAIL_RE.test(email)) add(`site.email 邮箱格式不对（"${email}"）`);
  if (!email) warnings.push("site.email 留空：网站联系区不会显示邮箱（建议填上）");

  const industry = text(site.industry) || "auto";
  const industryOptions = listIndustryOptions(root);
  if (!["auto", ...industryOptions].includes(industry)) {
    add(`site.industry 只能填 auto / ${industryOptions.join(" / ")}，收到 "${industry}"`);
  }
  if (industry === "auto" && !text(site.sector) && !product && !market) {
    add("site.industry 是 auto 时，请填 site.sector（行业描述，例如 bombas y filtración industrial）帮助自动匹配行业骨架");
  }
  // 设计模板（可选）：留空按行业骨架的默认主题；填了就必须是已登记模板名，避免静默回落工业风
  const themeKey = text(site.theme).toLowerCase();
  if (themeKey && !THEMES[themeKey]) {
    add(`site.theme 填的模板不存在（"${text(site.theme)}"）：可选 ${Object.keys(THEMES).join(" / ")}，或不填（按行业自动选）`);
  }

  for (const [key, label] of [
    ["lead_time", "交期（如 15–30 días）"],
    ["capacity", "业绩/产能（如 300+ plantas / 200+ proyectos）"],
    ["certification", "认证（如 ISO 9001；没有请按真实情况填写，不要编造）"],
    ["response", "技术响应时间（如 24 h）"],
  ]) {
    const factValue = normalizeFactValue(text(facts[key]));
    if (!factValue) add(`facts.${key} 还没填：${label}（必须真实，会显示在网站首页第二屏）`);
    else if (factValue.length > 24) warnings.push(`facts.${key} 的值偏长（${factValue.length} 字符）：首页事实条会缩小字号显示；建议改成短数值（如 "3 млн комплектов"）`);
  }

  const websiteUrl = text(cfg.website_url);
  if (websiteUrl) {
    try {
      const u = new URL(websiteUrl);
      if (!/^https?:$/.test(u.protocol)) throw new Error("bad protocol");
    } catch {
      add(`website_url 不是合法网址（"${websiteUrl}"）：应类似 https://www.yourbrand.com；没有就留空`);
    }
  }

  // products
  const products = Array.isArray(cfg.products) ? cfg.products : [];
  if (products.length < 2) add("products 至少填 2 个产品（复制示例再填几个，3–8 个最好）");
  const seenSku = new Set();
  products.forEach((p, idx) => {
    const n = idx + 1;
    if (!p || typeof p !== "object") {
      add(`products 第 ${n} 项格式不对（应是一个产品对象）`);
      return;
    }
    const sku = text(p.sku);
    if (!sku) add(`products 第 ${n} 项缺 sku（产品短代号，小写英文/数字/连字符）`);
    else if (!SKU_RE.test(sku)) add(`products 第 ${n} 项 sku 格式不对（"${sku}"）：只用小写字母/数字/连字符`);
    else if (seenSku.has(sku)) add(`products 第 ${n} 项 sku 重复（"${sku}"）`);
    else seenSku.add(sku);
    if (!text(p.name)) add(`products 第 ${n} 项缺 name（产品名，用 ${lang || "当地语言"} 写）`);
    const bullets = asList(p.bullets);
    if (bullets.length < 1) add(`products 第 ${n} 项（${text(p.name) || sku || "未命名"}）缺 bullets：至少写 1 条真实规格/卖点`);
    if (text(p.status) && !PRODUCT_STATUSES.has(text(p.status))) {
      add(`products 第 ${n} 项（${text(p.name) || sku || "未命名"}）status 只能是 active / hidden / discontinued（hidden=下架）`);
    }
  });

  const imagesFromDisk = Array.isArray(images) ? images : [];
  if (root && !imagesFromDisk.length) {
    add("没找到任何图片：请先往 content/materials/ 文件夹上传至少 1 张横版实拍图（工厂/产品/场景，宽 ≥1200px、高 ≥480px、JPG/PNG/WebP、≥16KB）；再加 1 张 logo 更好");
  }

  // glossary (optional)
  const glossary = Array.isArray(cfg.glossary) ? cfg.glossary : [];
  glossary.forEach((g, idx) => {
    if (!g || typeof g !== "object") return;
    if (!text(g.anchor)) warnings.push(`glossary 第 ${idx + 1} 条缺少 anchor（术语原文），已忽略`);
  });

  // google 站点验证 token（由开通页一键授权自动填写；手工配置可留空）
  const siteVerification = text(google.site_verification);
  if (siteVerification && !/^[A-Za-z0-9_-]{10,100}$/.test(siteVerification)) {
    add(`google.site_verification 格式不对（"${siteVerification}"）：只能包含字母、数字、下划线和连字符；可留空由开通页自动填写`);
  }

  const clean = {
    site: {
      id,
      brand,
      name,
      lang,
      domain: domain || `${project}.pages.dev`,
      customDomain: domain || "",
      project,
      industry,
      sector: text(site.sector),
      product,
      market,
      origin,
      years: Number.isFinite(years) ? years : 0,
      email,
      phone: text(site.phone),
      primary: /^#[0-9a-fA-F]{6}$/.test(text(site.primary_color)) ? text(site.primary_color) : "#127bbf",
      accent: /^#[0-9a-fA-F]{6}$/.test(text(site.accent_color)) ? text(site.accent_color) : "#12b287",
      theme: THEMES[themeKey] ? themeKey : "",
      languages: languageCheck.entries,
      language_review: site.language_review === true,
    },
    facts: {
      lead_time: normalizeFactValue(text(facts.lead_time)),
      capacity: normalizeFactValue(text(facts.capacity)),
      certification: normalizeFactValue(text(facts.certification)),
      response: normalizeFactValue(text(facts.response)),
    },
    company: {
      name_zh: text(company.name_zh),
      name_en: cleanLatinCompanyName(text(company.name_en) || name, brand || name),
      location: text(company.location) || origin,
      founded: text(company.founded),
      employees: text(company.employees),
      certifications: asList(company.certifications).length ? asList(company.certifications) : (text(facts.certification) ? [text(facts.certification)] : []),
      strengths: asList(company.strengths),
    },
    website_url: websiteUrl,
    ga4: {
      measurement_id: text(ga4.measurement_id),
      property_id: text(ga4.property_id),
    },
    google: {
      site_verification: /^[A-Za-z0-9_-]{10,100}$/.test(siteVerification) ? siteVerification : "",
    },
    products: products.map((p) => ({
      sku: text(p.sku),
      name: text(p.name),
      name_en: text(p.name_en) || text(p.name),
      tag: text(p.tag),
      bullets: asList(p.bullets),
      image: text(p.image),
      cta: text(p.cta),
      status: PRODUCT_STATUSES.has(text(p.status)) ? text(p.status) : "active",
    })),
    glossary: glossary
      .filter((g) => g && typeof g === "object" && text(g.anchor))
      .map((g) => {
        const row = { anchor: text(g.anchor), en: text(g.en) || text(g.anchor) };
        for (const key of Object.keys(g)) {
          if (key === "anchor" || key === "en") continue;
          if (text(g[key])) row[key] = text(g[key]);
        }
        return row;
      }),
  };
  return { errors, warnings, clean };
}

export function checkEnv(env = process.env) {
  const errors = [];
  const warnings = [];
  const req = [
    ["CLOUDFLARE_API_TOKEN", "Cloudflare API Token（部署网站 + 后台用）"],
    ["CLOUDFLARE_ACCOUNT_ID", "Cloudflare Account ID"],
    ["OPS_ADMIN_KEY", "后台管理密钥（自己生成的一串 ≥16 位随机字符）"],
  ];
  for (const [name, label] of req) {
    if (!text(env[name])) errors.push(`GitHub Secret 缺少 ${name}：${label}`);
  }
  const admin = text(env.OPS_ADMIN_KEY);
  if (admin && admin.length < 16) errors.push("OPS_ADMIN_KEY 太短：请设置一串至少 16 位的随机字符（建议 24 位以上，字母数字混排）");
  if (!text(env.XINGHE_API_KEY) && !text(env.DEEPSEEK_API_KEY)) {
    warnings.push("未配置 XINGHE_API_KEY（星核广场 Key）：网站仍可建站发布，但每周自动写稿会跳过（开通页会自动填入，或手动补这个 Secret）");
  }
  const googleOAuth = text(env.GOOGLE_CREDENTIALS_JSON);
  const gsc = text(env.GSC_SERVICE_ACCOUNT_JSON);
  if (!googleOAuth && !gsc) {
    warnings.push("未连接 Google（未配置 GOOGLE_CREDENTIALS_JSON / GSC_SERVICE_ACCOUNT_JSON）：访问量、搜索报表与周度体检会跳过（不影响建站、发布、写稿；以后在开通页连接 Google 或补这个 Secret 即可）");
  } else if (googleOAuth) {
    try {
      const parsed = JSON.parse(googleOAuth);
      if (parsed?.type === "authorized_user") {
        if (!parsed.client_id || !parsed.client_secret || !parsed.refresh_token) throw new Error("missing fields");
      } else if (!parsed?.client_email || !parsed?.private_key) {
        throw new Error("missing fields");
      }
    } catch {
      errors.push("GOOGLE_CREDENTIALS_JSON 不是有效的 Google 授权凭据（由开通页连接 Google 授权时自动生成；authorized_user 需含 client_id、client_secret、refresh_token）；不想现在接就先删掉这个 Secret");
    }
  } else {
    try {
      const parsed = JSON.parse(gsc);
      if (!parsed.client_email || !parsed.private_key) throw new Error("missing fields");
    } catch {
      errors.push("GSC_SERVICE_ACCOUNT_JSON 不是有效的服务账号 JSON（应包含 client_email 和 private_key）；不想现在接就先删掉这个 Secret");
    }
  }
  if (!text(env.DINGTALK_WEBHOOK_URL)) {
    warnings.push("未配置 DINGTALK_WEBHOOK_URL：不会收到钉钉提醒/确认链接（可选；以后补上即可）");
  }
  return { errors, warnings };
}

function labelForLang(lang) {
  return { cta: uiFor(lang).cta || "Solicitar cotización →", timezone: timezoneFor(lang) };
}

function buildGlossaryTerms(clean) {
  const lang = clean.site.lang;
  const terms = [];
  for (const g of clean.glossary) {
    const localized = text(g[lang]) || g.anchor;
    terms.push({ anchor: g.anchor, en: g.en || g.anchor, [lang]: localized });
  }
  const seen = new Set(terms.map((t) => t[lang].toLowerCase()));
  for (const p of clean.products) {
    const localized = p.name;
    if (!localized || seen.has(localized.toLowerCase())) continue;
    seen.add(localized.toLowerCase());
    terms.push({ anchor: p.name_en || localized, en: p.name_en || localized, [lang]: localized });
  }
  return terms;
}

// lineWidth: 0 禁止 yaml 库把 >80 字符的长值折叠成多行——下游 Python 管线的 lib_yaml.py 是
// 严格单行解析器，不认折叠续行（长俄语产品描述实测触发 "unexpected indent at line N" 建站失败）
function writeYaml(objOrHeader, data) {
  if (typeof objOrHeader === "string") {
    return `${objOrHeader}\n${stringifyYaml(data, { lineWidth: 0 })}`;
  }
  return `${stringifyYaml(objOrHeader, { lineWidth: 0 })}`;
}

async function buildProfile(clean) {
  const today = new Date().toISOString().slice(0, 10);
  const company = clean.company;
  const site = clean.site;
  return {
    version: 1,
    updated: today,
    company: {
      name_zh: company.name_zh || company.name_en,
      name_en: company.name_en,
      brand: site.brand,
      location: company.location,
      founded: company.founded || "",
      employees: company.employees || "",
      certifications: company.certifications,
    },
    positioning: {
      industry: site.sector || site.product,
      category: site.product,
      key_products: clean.products.map((p) => p.name_en || p.name),
      core_strengths: company.strengths,
    },
    export_facts: {
      experience_years: site.years,
      plants_reference: clean.facts.capacity,
      export_markets: [site.market],
      languages_supported: [site.lang, ...(site.languages || []).map((item) => item.lang)],
    },
    ops_notes: [],
    data_sources: [
      "客户填写 client.config.yaml",
      ...(clean.website_url ? ["客户官网公开页面（intake_profile 采集）"] : ["客户上传资料 content/materials"]),
    ],
  };
}

export function buildTerminology(clean, terms) {
  const lang = clean.site.lang;
  const base = (t, idx) => {
    const source = t.en || t.anchor || t.term || "";
    const slug = String(source).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return `${slug || "term"}-${idx + 1}`;
  };
  const entities = terms.map((t, idx) => ({
    id: base(t, idx),
    source: t.en || t.anchor,
    term: t[lang] || t.anchor,
    type: "product",
    tags: idx === 0 ? ["core", "product"] : ["product"],
  }));
  const market = clean.site.market || marketFallback(lang);
  return {
    version: 1,
    updated: new Date().toISOString().slice(0, 10),
    locales: {
      [lang]: {
        language_name: languageName(lang),
        entities,
        patterns: patternsFor(lang).map((p) => ({
          id: p.id,
          template: p.template.replace(/\{market\}/g, market),
          intent: p.intent,
          page_type: p.page_type,
          funnel: p.funnel,
        })),
      },
    },
  };
}

/** Keep manually added single-domain language sub-sites when regenerating sites.config.yaml. */
export function pickSubdirectorySites(existingSites, primarySite) {
  const normDomain = (value) => text(value).toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const primaryDomain = normDomain(primarySite?.domain);
  const project = text(primarySite?.deploy?.project);
  if (!primaryDomain || !project || !Array.isArray(existingSites)) return [];
  return existingSites.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const id = text(item.id);
    if (!id || id === text(primarySite.id) || !SITE_ID_RE.test(id)) return false;
    if (normDomain(item.domain) !== primaryDomain) return false;
    if (text(item.deploy?.project) !== project) return false;
    const basePath = text(item.base_path);
    return Boolean(basePath) && basePath !== "/";
  });
}

async function preserveSubdirectorySites(root, primarySite) {
  try {
    const doc = parseYaml(await fs.readFile(path.join(root, "sites.config.yaml"), "utf8")) || {};
    return pickSubdirectorySites(doc.sites, primarySite);
  } catch {
    return [];
  }
}

function runNode(root, script, args = [], { allowFail = false } = {}) {  const result = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 && !allowFail) {
    const detail = ((result.stderr || "") + "\n" + (result.stdout || "")).trim().split(/\r?\n/).filter(Boolean).slice(-6).join("\n");
    throw new Error(`${script} 执行失败：\n${detail}`);
  }
  return result;
}

function friendlyScaffoldError(message, industryOptions = FALLBACK_INDUSTRIES) {
  const raw = String(message || "");
  if (raw.includes("无法根据描述自动判断行业")) {
    return `行业自动匹配失败：请把 client.config.yaml 里的 site.sector 写得更具体（例如 bombas y filtración industrial / packaging machine），或把 site.industry 改成具体骨架名（${industryOptions.join(" / ")}）`;
  }
  if (raw.includes("首屏主视觉")) return `主视觉图片不合格：${raw}`;
  return `建站失败：${raw}`;
}

export async function runClientSetup(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const args = options.args || parseCli([]);
  const report = { ok: true, errors: [], warnings: [], steps: [], files: [], site: null, trust: null };

  const loaded = await readConfigFile(root);
  if (loaded.error) {
    report.ok = false;
    report.errors.push(loaded.error);
    return report;
  }
  // 中文填写 → 自动翻译成目标语言（极简/详细模式里客户直接填中文也能建站；check-only 不调用 LLM、不写文件）
  if (!args.checkOnly) {
    const cfgLang = text(loaded.config?.site?.lang);
    if (cfgLang) {
      const localized = await translateCjkConfig({
        config: loaded.config,
        lang: cfgLang,
        env: options.env || process.env,
        fetchImpl: options.fetchImpl,
        translate: typeof options.translate === "function" ? options.translate : null,
      });
      if (localized.changes.length) {
        const saved = await persistTranslatedConfig(root, localized.changes);
        report.steps.push(
          `中文填写自动翻译成 ${cfgLang}：${localized.changes.map((item) => item.field).join("、")}${saved.changed ? "" : "（未写回 client.config.yaml）"}`,
        );
      }
      if (localized.skipped === "no-key") {
        report.warnings.push("检测到用中文填写的字段，但未配置 AI 翻译密钥（XINGHE_API_KEY / DEEPSEEK_API_KEY），已按原文保留；请直接改成目标语言");
      } else if (localized.skipped === "empty") {
        report.warnings.push("中文自动翻译没有返回结果，已按原文保留；请直接改成目标语言或重跑");
      }
      if (localized.error) report.warnings.push(`中文自动翻译失败（已按原文保留）：${localized.error}`);
      if (localized.rejected.length) {
        report.warnings.push(
          `中文自动翻译有 ${localized.rejected.length} 项未采用：` + localized.rejected.map((item) => `${item.field}（${item.reason}）`).join("、"),
        );
      }
    }
  }
  const images = (await walkMaterialFiles(path.join(root, "content", "materials")))
    .filter((rel) => IMAGE_EXTS.has(path.extname(rel).toLowerCase()));
  const validated = validateConfig(loaded.config, { root, images });
  report.errors.push(...validated.errors);
  report.warnings.push(...validated.warnings);

  // if config is not valid enough to derive a clean object, stop early
  if (validated.errors.length && (args.checkOnly || !validated.clean.site.id || !validated.clean.site.project)) {
    report.ok = false;
    return report;
  }
  const clean = validated.clean;

  if (!args.skipEnv) {
    const envCheck = checkEnv(process.env);
    report.errors.push(...envCheck.errors);
    report.warnings.push(...envCheck.warnings);
  }

  if (report.errors.length) {
    report.ok = false;
    return report;
  }

  report.site = {
    id: clean.site.id,
    brand: clean.site.brand,
    lang: clean.site.lang,
    domain: clean.site.domain,
    pages_url: `https://${clean.site.project}.pages.dev`,
    project: clean.site.project,
  };

  if (args.checkOnly) {
    report.steps.push("体检通过：配置、图片、密钥都齐了");
    return report;
  }

  // ------------------------------------------------------------------
  // 1) profile.yaml + intake (materials / website) -> hero + brand_assets
  // ------------------------------------------------------------------
  const contentDir = path.join(root, "content");
  await fs.mkdir(path.join(contentDir, "materials"), { recursive: true });
  await fs.mkdir(path.join(contentDir, "drafts"), { recursive: true });
  await fs.mkdir(path.join(contentDir, "topics"), { recursive: true });
  await fs.mkdir(path.join(root, "state"), { recursive: true });

  const profile = await buildProfile(clean);
  await fs.writeFile(
    path.join(contentDir, "profile.yaml"),
    "# 企业画像 — 由 scripts/client_setup.mjs 根据 client.config.yaml 生成；改资料请改 client.config.yaml 后重新初始化\n" + stringifyYaml(profile, { lineWidth: 0 }),
    "utf8",
  );
  report.files.push("content/profile.yaml");

  // 给视觉审片用：真实 SKU + 产品名/标签/规格（intake_profile 在审片时读取，用于把产品图匹配到具体 SKU）
  try {
    await fs.writeFile(
      path.join(root, "state", "vision_products.json"),
      JSON.stringify(clean.products.map((p) => ({ sku: p.sku, name: p.name, tag: p.tag, bullets: p.bullets })), null, 2) + "\n",
      "utf8",
    );
  } catch { /* 非致命 */ }
  const intakeArgs = ["--site", clean.site.id, "--materials", "content/materials", "--json", "--apply"];
  if (clean.website_url) intakeArgs.push("--url", clean.website_url);
  if (process.env.CLIENT_SETUP_OFFLINE === "1") intakeArgs.push("--offline");
  report.steps.push("采集官网/上传资料，挑选主视觉与品牌素材");
  const intakeRun = runNode(root, "intake_profile.mjs", intakeArgs, { allowFail: true });
  let intakeReport = null;
  try {
    intakeReport = JSON.parse((await fs.readFile(path.join(root, "state", "intake_report.json"), "utf8")).trim());
  } catch {
    intakeReport = null;
  }
  if (!intakeReport) {
    const detail = ((intakeRun.stderr || "") + (intakeRun.stdout || "")).trim().slice(-400);
    report.ok = false;
    report.errors.push(`资料采集失败：${detail || "没有生成 state/intake_report.json"}`);
    return report;
  }
  const hero = intakeReport.hero;
  if (!hero || !hero.file) {
    report.ok = false;
    report.errors.push(
      "还没找到可用的首屏主视觉图：请上传至少一张横版实拍图到 content/materials/（宽度 ≥1200px、高度 ≥480px、JPG/PNG/WebP、文件 ≥16KB，建议 ≥1600px 宽），然后重新运行「客户站一键初始化」",
    );
    return report;
  }
  report.steps.push(`主视觉选用：${hero.file}（${hero.width || "?"}×${hero.height || "?"}）`);

  // map uploaded files -> stored asset names (for optional per-product images)
  // intake_report.assets is a summary {total, by_role, manifest}; the real list lives in the manifest file.
  const assetBySource = new Map();
  let manifestAssets = [];
  try {
    const manifestRel = text(intakeReport.assets?.manifest) || "content/materials/assets/manifest.json";
    const manifest = JSON.parse(await fs.readFile(path.join(root, manifestRel), "utf8"));
    manifestAssets = Array.isArray(manifest.assets) ? manifest.assets : [];
  } catch {
    manifestAssets = [];
  }
  for (const asset of manifestAssets) {
    if (asset.source_file) assetBySource.set(path.basename(asset.source_file), asset.file);
    if (asset.file) assetBySource.set(asset.file, asset.file);
  }

  // 素材智能分配：优先用大模型审片结果（state/asset_curation.json / manifest.curation），
  // 其次按角色挑「非主视觉」的独立图片轮换，绝不把主视觉图复制给所有产品卡。
  let curation = null;
  try {
    curation = JSON.parse(await fs.readFile(path.join(root, "state", "asset_curation.json"), "utf8"));
  } catch {
    curation = null;
  }
  const visionFilesBySku = new Map();
  if (curation && curation.status === "ok") {
    for (const item of curation.products || []) {
      if (item && item.sku && item.file) visionFilesBySku.set(item.sku, item.file);
    }
    report.steps.push(`大模型素材审片：主视觉 ${curation.best_hero?.file || hero.file}（${curation.best_hero?.score ?? "-"} 分），产品图匹配 ${[...visionFilesBySku.values()].length}/${clean.products.length}`);
  } else if (curation && curation.status && curation.status !== "ok") {
    report.warnings.push(`大模型素材审片未生效（${curation.reason || curation.status}），产品图按启发式规则分配`);
  }
  const assetByFile = new Map(manifestAssets.filter((a) => a.file).map((a) => [a.file, a]));
  const roleOfFile = (file) => String(assetByFile.get(file)?.vision?.role || assetByFile.get(file)?.role || "");
  const fitForFile = (file) => {
    const role = roleOfFile(file);
    const visualRole = assetByFile.get(file)?.vision?.role || "";
    return (visualRole === "product_cutout" || role === "product") ? "contain" : "cover";
  };
  const heroFile = path.basename(hero.file);
  const usage = new Map();
  const takeUnused = (predicate) => {
    const pool = manifestAssets
      .filter((a) => a.file && a.file !== heroFile && predicate(a))
      .filter((a) => !(a.vision && a.vision.usable === false))
      .map((a) => a.file)
      .filter((file, idx, arr) => arr.indexOf(file) === idx);
    if (!pool.length) return null;
    pool.sort((a, b) => (usage.get(a) || 0) - (usage.get(b) || 0) || a.localeCompare(b));
    const chosen = pool[0];
    usage.set(chosen, (usage.get(chosen) || 0) + 1);
    return chosen;
  };
  const pickProductImage = (product) => {
    const wanted = text(product.image);
    if (wanted) {
      const hit = assetBySource.get(path.basename(wanted)) || assetBySource.get(wanted);
      if (!hit) {
        report.warnings.push(`产品 ${product.sku} 指定的图片 ${wanted} 没在 content/materials/ 找到，改为自动分配`);
      } else {
        usage.set(hit, (usage.get(hit) || 0) + 1);
        return hit;
      }
    }
    const visionPick = visionFilesBySku.get(product.sku);
    if (visionPick && assetByFile.has(visionPick) && visionPick !== heroFile) {
      usage.set(visionPick, (usage.get(visionPick) || 0) + 1);
      return visionPick;
    }
    // 启发式：先挑产品/白底图，再挑厂区/场景图，按使用次数轮换（保证每张卡有独立图）
    return takeUnused((a) => ["product", "product_cutout", "product_scene"].includes(a.vision?.role) || a.role === "product")
      || takeUnused((a) => ["factory", "factory_scene", "scene", "hero"].includes(a.vision?.role) || a.role === "factory" || a.role === "scene")
      || null;
  };

  // ------------------------------------------------------------------
  // 2) glossary / terminology / catalog / topics / tools / overrides
  // ------------------------------------------------------------------
  const terms = buildGlossaryTerms(clean);
  const glossary = { version: 1, terms };
  await fs.writeFile(
    path.join(contentDir, "glossary.yaml"),
    "# 术语表 — 由 client_setup.mjs 根据 client.config.yaml 生成（可手工补充，重跑初始化会覆盖）\n" + stringifyYaml(glossary, { lineWidth: 0 }),
    "utf8",
  );
  await fs.writeFile(
    path.join(contentDir, "terminology.yaml"),
    "# 本地语言术语库 — 由 client_setup.mjs 生成（供关键词研究与写稿）\n" + stringifyYaml(buildTerminology(clean, terms), { lineWidth: 0 }),
    "utf8",
  );
  report.files.push("content/glossary.yaml", "content/terminology.yaml");

  const defaults = labelForLang(clean.site.lang);
  const catalog = {
    version: 1,
    products: clean.products.map((p) => {
      const img = pickProductImage(p) || hero.file;
      return {
        sku: p.sku,
        status: p.status === "hidden" || p.status === "discontinued" ? p.status : "active",
        sites: ["*"],
        image: `img/${img}`,
        image_fit: fitForFile(img),
        i18n: {
          [clean.site.lang]: {
            name: p.name,
            tag: p.tag || "",
            bullets: p.bullets,
            cta: p.cta || defaults.cta,
          },
        },
      };
    }),
  };
  await fs.writeFile(
    path.join(contentDir, "catalog.yaml"),
    "# 产品目录 — 由 client_setup.mjs 根据 client.config.yaml 生成\n" + stringifyYaml(catalog, { lineWidth: 0 }),
    "utf8",
  );
  report.files.push("content/catalog.yaml");

  await fs.writeFile(path.join(contentDir, "tools.yaml"), "version: 1\ntools: []\n", "utf8");
  await fs.writeFile(path.join(contentDir, "topics", "pool.yaml"), "version: 1\ntopics: []\n", "utf8");
  await fs.writeFile(path.join(contentDir, "seo-overrides.yaml"), "# 路由级 title/description 覆盖（AI 低风险优化或钉钉确认后写入）\nsites: {}\n", "utf8");
  await fs.writeFile(path.join(contentDir, "drafts", ".gitkeep"), "", "utf8");

  // ------------------------------------------------------------------
  // 3) sites.config.yaml (primary site + preserved single-domain language sub-sites)
  // ------------------------------------------------------------------
  const minTerms = Math.min(5, Math.max(1, terms.length - 1));
  const primarySite = {
    id: clean.site.id,
    name: clean.site.name,
    lang: clean.site.lang,
    domain: clean.site.domain,
    template: "template-auto",
    timezone: defaults.timezone,
    publish_window: "09:00-11:00",
    trust_mode: "preview",
    topic_clusters: [clean.site.product, clean.site.sector].filter(Boolean),
    active: true,
    deploy: { provider: "cloudflare-pages", project: clean.site.project, region: "auto" },
    ...(clean.ga4.measurement_id || clean.ga4.property_id
      ? {
          ga4: {
            ...(clean.ga4.measurement_id ? { measurementId: clean.ga4.measurement_id } : {}),
            ...(clean.ga4.property_id ? { propertyId: clean.ga4.property_id } : {}),
          },
        }
      : {}),
    ...(clean.google.site_verification ? { google: { site_verification: clean.google.site_verification } } : {}),
  };
  const sitesConfig = {
    version: 1,
    defaults: {
      posts_per_week: 1,
      qa_chain: { term_glossary: true, min_terms: minTerms, structure_check: true, human_spotcheck: false },
      seo_assets: { sitemap: true, hreflang_pairs: true, llms_txt: true, robots: true },
    },
    sites: [primarySite],
  };
  // Manual single-domain multi-language additions (same domain + same Pages project)
  // survive re-running setup; they are deployed together with the primary root site.
  const preserved = await preserveSubdirectorySites(root, primarySite);
  if (preserved.length) {
    sitesConfig.sites.push(...preserved);
    report.warnings.push(
      `已保留同域多语言子目录站点：${preserved.map((s) => `${s.id}（${s.base_path}）`).join("、")}；它们随主站点一起部署，需要各自的语言内容与 sites/<id>/ 模板`
    );
  }
  await fs.writeFile(
    path.join(root, "sites.config.yaml"),
    "# 站点配置 — 由 client_setup.mjs 根据 client.config.yaml 生成\n"
      + "# 单域名多语言：同 domain + 同 deploy.project 的其它语言站点写在这里（一个 base_path: /，其余如 /vi-vn/）\n"
      + stringifyYaml(sitesConfig, { lineWidth: 0 }),
    "utf8",
  );
  report.files.push("sites.config.yaml");

  // 保留上一轮的人工信任台账：重跑初始化时自动写入的字段可刷新，人工核对过的值（含 last_verified）保留
  let savedTrust = null;
  try {
    const oldFacts = await fs.readFile(path.join(contentDir, "site-facts.yaml"), "utf8");
    const block = extractTrustBlock(oldFacts, clean.site.id);
    if (block) {
      const parsedBlock = parseYaml(block.replace(/^    /gm, "  "));
      if (parsedBlock && parsedBlock.trust && typeof parsedBlock.trust === "object") savedTrust = parsedBlock.trust;
    }
  } catch { /* 首次初始化：还没有 site-facts */ }

  // fresh site-facts + site dir so edited config takes effect on re-run
  await fs.rm(path.join(contentDir, "site-facts.yaml"), { force: true });
  await fs.rm(path.join(root, "sites", clean.site.id), { recursive: true, force: true });

  // ------------------------------------------------------------------
  // 4) scaffold + audit + facts
  // ------------------------------------------------------------------
  report.steps.push("生成行业骨架首页");
  const scaffoldArgs = [
    "--site", clean.site.id,
    "--name", clean.site.name,
    "--domain", clean.site.domain,
    "--lang", clean.site.lang,
    "--industry", clean.site.industry,
    "--sector", clean.site.sector || clean.site.product,
    "--brand", clean.site.brand,
    "--product", clean.site.product,
    "--market", clean.site.market,
    "--origin", clean.site.origin,
    "--years", String(clean.site.years),
    "--lead-time", clean.facts.lead_time,
    "--capacity", clean.facts.capacity,
    "--certification", clean.facts.certification,
    "--response", clean.facts.response,
    "--primary", clean.site.primary,
    "--accent", clean.site.accent,
    "--hero-image", "auto",
    "--assets-from", "content/materials/assets",
    "--force",
    "--json",
  ];
  if (clean.site.email) scaffoldArgs.push("--email", clean.site.email);
  if (clean.site.phone) scaffoldArgs.push("--phone", clean.site.phone);
  if (clean.site.theme) scaffoldArgs.push("--theme", clean.site.theme);
  const scaffoldRun = runNode(root, "scaffold_site.mjs", scaffoldArgs, { allowFail: true });
  if (scaffoldRun.status !== 0) {
    let message = (scaffoldRun.stderr || scaffoldRun.stdout || "").trim();
    try {
      const parsed = JSON.parse(scaffoldRun.stdout.trim());
      if (parsed?.error) message = parsed.error;
    } catch { /* keep raw */ }
    report.ok = false;
    report.errors.push(friendlyScaffoldError(message, listIndustryOptions(root)));
    return report;
  }
  report.files.push(`sites/${clean.site.id}/index.html`, "content/site-facts.yaml");

  const auditRun = runNode(root, "audit_skeleton.mjs", ["--site", clean.site.id, "--json"], { allowFail: true });
  if (auditRun.status !== 0) {
    report.ok = false;
    report.errors.push(`骨架自检未通过：${(auditRun.stderr || auditRun.stdout || "").trim().slice(-500)}`);
    return report;
  }
  report.steps.push("骨架审计通过");

  report.steps.push("生成事实库（写稿只允许引用事实库里的数字/认证）");
  const factsRun = runNode(root, "content_facts.mjs", ["--site", clean.site.id], { allowFail: true });
  if (factsRun.status !== 0) {
    report.ok = false;
    report.errors.push(`事实库生成失败：${(factsRun.stderr || factsRun.stdout || "").trim().slice(-500)}`);
    return report;
  }
  report.files.push(`content/facts/${clean.site.id}.yaml`);

  // ------------------------------------------------------------------
  // 4.5) 信任台账：从官网/上传资料自动起草（信任四页 / noindex 闸门 / Organization schema 的数据源）
  //      只填有出处的字段；缺的进清单；last_verified 永远等人工 --confirm
  // ------------------------------------------------------------------
  report.steps.push("从官网/上传资料起草信任台账（信任页数据源）");
  if (savedTrust) {
    try {
      const factsPath = path.join(contentDir, "site-facts.yaml");
      const factsText = await fs.readFile(factsPath, "utf8");
      await fs.writeFile(factsPath, upsertTrustBlock(factsText, clean.site.id, savedTrust), "utf8");
    } catch { /* 台账无法恢复时继续用自动起草 */ }
  }
  const trustRun = runNode(root, "trust_intake.mjs", ["--site", clean.site.id, "--config", "client.config.yaml", "--write", "--json"], { allowFail: true });
  let trustReport = null;
  try {
    const rawOut = (trustRun.stdout || "").trim();
    if (rawOut.startsWith("{")) trustReport = JSON.parse(rawOut);
  } catch { /* ignore */ }
  if (!trustReport) {
    const detail = ((trustRun.stderr || "") + (trustRun.stdout || "")).trim().slice(-300);
    report.warnings.push(`信任台账自动起草失败（不影响建站；信任页会显示“待验证”）：${detail || "未知原因"}`);
  } else {
    const pendingKeys = (trustReport.missing || []).map((item) => item.key);
    report.trust = {
      source: trustReport.source,
      auto_filled: (trustReport.auto_paths || []).length,
      copied: (trustReport.copied || []).length,
      missing: pendingKeys,
      last_verified: trustReport.last_verified || "",
    };
    report.steps.push(`信任台账：自动填入 ${report.trust.auto_filled} 项，还缺 ${pendingKeys.length} 项`);
    if (pendingKeys.length) {
      const shown = pendingKeys.slice(0, 6).join("、");
      report.warnings.push(
        `信任台账还缺 ${pendingKeys.length} 项（${shown}${pendingKeys.length > 6 ? " 等" : ""}）：补齐并人工核对后运行 node scripts/trust_intake.mjs --site ${clean.site.id} --confirm；在这之前只有 /about/ /quality/ /cases/ /factory/ 四个信任页以 noindex 上线（首页/产品/文章正常收录；若联系信息仍是占位示例则全站 noindex 直至替换为真实资料）`,
      );
    } else {
      report.warnings.push(
        `信任台账必填项已齐，但还没写核验日期：核对后运行 node scripts/trust_intake.mjs --site ${clean.site.id} --confirm（之后 4 个信任页自动解除 noindex，首页/产品/文章不受影响）`,
      );
    }
  }

  // ------------------------------------------------------------------
  // 5) 配置了 site.languages：调用 Gemini 自动补语言（子站配置/文案/模板/事实库）
  //    主站点不受影响：缺 Key 或生成失败只提醒，不阻塞初始化。
  // ------------------------------------------------------------------
  if (clean.site.languages.length) {
    const wanted = clean.site.languages.map((item) => item.lang).join("、");
    const gemini = await resolveGeminiConfig(process.env);
    if (!gemini.ok) {
      report.warnings.push(
        `site.languages 配置了 ${wanted}，但没有设置 XINGHE_API_KEY（星核广场 Key）：本次跳过自动生成；`
          + `在 GitHub Secrets 配好后运行 node scripts/add_language.mjs 即可补齐`,
      );
    } else {
      report.steps.push(`为 ${wanted} 调用 Gemini 生成本地化语言包/子站/事实库`);
      const addRun = runNode(root, "add_language.mjs", ["--json"], { allowFail: true });
      let addReport = null;
      try {
        const parsed = JSON.parse((addRun.stdout || "").trim());
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.languages)) addReport = parsed;
      } catch { /* keep null */ }
      const failed = (addReport?.languages || []).filter((item) => !item.ok);
      if (addRun.status !== 0 || !addReport?.ok) {
        const detail = failed.length
          ? failed.map((item) => `${item.lang || "?"}: ${(item.errors || []).join("；")}`).join(" | ")
          : ((addRun.stderr || addRun.stdout || "").trim().slice(-300) || "没有输出");
        report.warnings.push(
          `自动加语言（${wanted}）没有完成，主站点不受影响：${detail}；之后运行 node scripts/add_language.mjs 重试即可`,
        );
      } else {
        for (const item of addReport.languages) {
          report.steps.push(`语言 ${item.lang} 已就绪：子站 ${item.site_id}（${item.base_path}）`);
        }
      }
    }
  }

  const setupState = {
    version: 1,
    site: clean.site.id,
    brand: clean.site.brand,
    lang: clean.site.lang,
    domain: clean.site.domain,
    custom_domain: clean.site.customDomain || null,
    pages_project: clean.site.project,
    pages_url: `https://${clean.site.project}.pages.dev`,
    completed_at: new Date().toISOString(),
  };
  await fs.writeFile(path.join(root, "state", "setup_complete.json"), JSON.stringify(setupState, null, 2) + "\n", "utf8");
  report.files.push("state/setup_complete.json");
  report.steps.push("初始化完成");
  return report;
}

function printHuman(report) {
  if (report.ok) {
    console.log("✅ 客户站初始化检查通过");
    if (report.site) {
      console.log(`   站点：${report.site.id}（${report.site.brand} / ${report.site.lang}）`);
      console.log(`   域名：${report.site.domain}`);
      console.log(`   部署项目：${report.site.project}（${report.site.pages_url}）`);
    }
  } else {
    console.log("❌ 还不能开始，请按下面清单补齐：");
    for (const err of report.errors) console.log(`   - ${err}`);
  }
  if (report.warnings.length) {
    console.log("\n提醒（不阻塞，可后补）：");
    for (const w of report.warnings) console.log(`   - ${w}`);
  }
  if (report.steps.length && report.ok) {
    console.log("\n已完成：");
    for (const s of report.steps) console.log(`   ✓ ${s}`);
  }
  if (!report.ok) console.log("\n补齐后：在 GitHub 仓库点 Actions →「客户站一键初始化」→ Run workflow 重新运行即可。");
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.help) {
    console.log("用法: node scripts/client_setup.mjs [--root <dir>] [--check-only] [--skip-env] [--json]");
    return;
  }
  const report = await runClientSetup({ root: args.root, args });
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`✗ 初始化脚本异常：${error?.message || error}`);
    process.exitCode = 1;
  });
}
