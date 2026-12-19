#!/usr/bin/env node
/**
 * content_facts.mjs — 内容工厂第 1 步：把「已确认资料 + 客户官网」沉淀成写稿可引用的事实库
 *
 * 输入：
 *   content/profile.yaml        → 公司/定位/出口事实/运营说明（已确认）
 *   content/site-facts.yaml     → 站点级 trust_strip / facts（已确认）
 *   content/catalog.yaml        → 产品目录本地化卖点（已确认）
 *   --url <官网>（可选）         → 同站抓取 ≤6 页，抽取含数字/规格的句子（basis: website，带来源 URL）
 *                                  不传时若 state/intake_report.json 有 official_website 会自动用它
 * 输出：
 *   content/facts/<site>.yaml   → 事实列表（F001…，每条带 kind / text / source / basis）
 *   说明：状态目录会写 state/intake_report.json 等缓存，不强制。
 *
 * 规则：
 *   - 事实只增不改：所有条目保留来源路径或 URL；抓不到官网就只用已确认资料，不编造。
 *   - 写稿脚本（scripts/content_write.mjs）只允许引用这个文件里的数字/认证/业绩。
 *
 * 用法：
 *   node scripts/content_facts.mjs --site <site-id> [--url https://www.example.com] [--max-pages 6] [--no-web] [--json]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseArgs } from "./lib/site_factory_core.mjs";
import { crawlWebsite } from "./intake_profile.mjs";
import { isSubstantiveSentence, sentencesFromText } from "./lib/content_evidence.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const FACTS_SUBDIR = "content/facts";

async function readYaml(filePath, fallback = null) {
  try {
    const text = await fs.readFile(filePath, "utf8");
    const doc = parseYaml(text);
    return doc === null || doc === undefined ? fallback : doc;
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

export function factsPath(root, site) {
  return path.join(root, FACTS_SUBDIR, `${site}.yaml`);
}

/** Load the facts library for a site, or null if missing/invalid. */
export async function loadFacts(root, site) {
  const file = factsPath(root, site);
  const doc = await readYaml(file, null);
  if (!doc || !Array.isArray(doc.facts)) return null;
  return { ...doc, path: file };
}

function asText(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((v) => asText(v)).filter(Boolean).join("；");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).trim();
}

const EXPORT_LABELS = {
  experience_years: (v) => `行业经验：${v} 年`,
  plants_reference: (v) => `业绩/投运工厂数：${v}`,
  membrane_installed: (v) => `膜累计安装量：${v}`,
  export_markets: (v) => `出口市场：${asText(v)}`,
  languages_supported: (v) => `支持语言：${asText(v)}`,
};

const SKIP_EXPORT_KEYS = new Set(["experience_years", "plants_reference", "membrane_installed", "export_markets", "languages_supported"]);

/**
 * Deterministic facts from confirmed content files. No network.
 */
export function collectStructuredFacts({ site, lang, profile = {}, siteFacts = {}, catalog = {} } = {}) {
  const facts = [];
  const seen = new Set();
  const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const add = (kind, text, source) => {
    const value = asText(text);
    if (!value) return;
    const key = norm(value);
    if (!key || seen.has(key)) return;
    seen.add(key);
    facts.push({ kind, text: value, source, basis: "confirmed" });
  };

  const addEntry = (value, source) => {
    if (Array.isArray(value)) {
      for (const item of value) addEntry(item, source);
    } else {
      const text = asText(value);
      if (text) add("profile", text, source);
    }
  };

  // ---- profile.yaml ----
  const company = profile?.company || {};
  add("company", company.name_zh && `公司名称（中文）：${company.name_zh}`, "content/profile.yaml#company.name_zh");
  add("company", company.name_en && `公司英文名：${company.name_en}`, "content/profile.yaml#company.name_en");
  add("company", company.location && `所在地：${company.location}`, "content/profile.yaml#company.location");
  add("company", company.founded && `成立时间/历史：${company.founded}`, "content/profile.yaml#company.founded");
  add("company", company.employees && `员工规模：${company.employees}`, "content/profile.yaml#company.employees");
  addEntry(company.certifications || [], "content/profile.yaml#company.certifications");

  const positioning = profile?.positioning || {};
  add("company", positioning.industry && `所属行业：${positioning.industry}`, "content/profile.yaml#positioning.industry");
  add("company", positioning.category && `公司定位/品类：${positioning.category}`, "content/profile.yaml#positioning.category");
  addEntry(positioning.key_products || [], "content/profile.yaml#positioning.key_products");
  addEntry(positioning.core_strengths || [], "content/profile.yaml#positioning.core_strengths");

  const exportFacts = profile?.export_facts || {};
  for (const [key, value] of Object.entries(exportFacts)) {
    const text = asText(value);
    if (!text) continue;
    const label = EXPORT_LABELS[key] ? EXPORT_LABELS[key](text) : `${key}: ${text}`;
    add("export", label, `content/profile.yaml#export_facts.${key}`);
  }
  for (const key of Object.keys(exportFacts)) if (SKIP_EXPORT_KEYS.has(key)) continue;

  if (Array.isArray(profile?.ops_notes)) {
    for (const note of profile.ops_notes) add("ops", asText(note), "content/profile.yaml#ops_notes");
  }

  // ---- site-facts.yaml → sites.<site> ----
  const sf = siteFacts?.sites?.[site] || {};
  for (const item of sf.trust_strip || []) {
    const value = asText(item?.value);
    const label = asText(item?.label);
    if (value) add("trust", label ? `${value} — ${label}` : value, "content/site-facts.yaml#trust_strip");
  }
  for (const [key, value] of Object.entries(sf.facts || {})) {
    const text = asText(value);
    if (text) add("site_fact", `${key}: ${text}`, `content/site-facts.yaml#facts.${key}`);
  }

  // ---- catalog.yaml → active products visible on this site, localized ----
  for (const product of catalog?.products || []) {
    if (!product || product.status !== "active") continue;
    const sites = product.sites;
    const visible = sites === "*" || (Array.isArray(sites) && (sites.includes("*") || sites.includes(site)));
    if (!visible) continue;
    const loc = product.i18n?.[lang] || product.i18n?.[String(lang).split("-")[0]] || null;
    if (!loc) continue;
    const bullets = (loc.bullets || []).map((b) => asText(b)).filter(Boolean);
    const name = asText(loc.name);
    const tag = asText(loc.tag);
    const parts = [name, tag && !name.toLowerCase().includes(tag.toLowerCase()) ? `(${tag})` : "", bullets.length ? `: ${bullets.join("; ")}` : ""];
    add("product", parts.filter(Boolean).join(" "), `content/catalog.yaml#products.${product.sku}.i18n.${lang}`);
  }

  return facts;
}

/**
 * Convert crawled website pages into evidence-backed fact sentences.
 * Only keeps substantive sentences; dedupes against already known facts and itself.
 */
export function websiteFactSentences(pages = [], { existing = [], limit = 40 } = {}) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const known = existing.map((f) => norm(f.text)).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const page of pages || []) {
    for (const sentence of sentencesFromText(page?.text || "")) {
      if (!isSubstantiveSentence(sentence)) continue;
      const key = norm(sentence);
      if (!key || seen.has(key)) continue;
      if (known.some((k) => k.includes(key) || key.includes(k))) continue;
      seen.add(key);
      out.push({ text: sentence, source: String(page?.url || "") });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Build the facts library file for a site. Crawls the optional company website.
 */
export async function buildFacts({
  root = DEFAULT_ROOT,
  site,
  url = null,
  maxPages = 6,
  includeWeb = true,
  fetchImpl = globalThis.fetch,
  log = null,
} = {}) {
  if (!site) throw new Error("缺少 --site <站点id>");
  const config = await readYaml(path.join(root, "sites.config.yaml"), {});
  const siteCfg = (config.sites || []).find((s) => s.id === site);
  if (!siteCfg) throw new Error(`sites.config.yaml 里没有站点: ${site}`);
  const lang = siteCfg.lang || "";

  const profile = await readYaml(path.join(root, "content", "profile.yaml"), {});
  const siteFacts = await readYaml(path.join(root, "content", "site-facts.yaml"), {});
  const catalog = await readYaml(path.join(root, "content", "catalog.yaml"), {});
  const facts = collectStructuredFacts({ site, lang, profile, siteFacts, catalog });
  const warnings = [];
  const sources = ["content/profile.yaml", "content/site-facts.yaml", "content/catalog.yaml"];
  let crawled = null;

  let targetUrl = String(url || "").trim();
  if (!targetUrl && includeWeb) {
    try {
      const report = JSON.parse(await fs.readFile(path.join(root, "state", "intake_report.json"), "utf8"));
      const fromReport = report?.brand_hints?.official_website || "";
      if (/^https?:\/\//i.test(fromReport)) targetUrl = fromReport;
    } catch {
      // no intake report → skip website crawl
    }
  }

  if (includeWeb && targetUrl) {
    try {
      if (log) log(`抓取官网事实：${targetUrl}`);
      const crawl = await crawlWebsite(targetUrl, { fetchImpl, maxPages, timeoutMs: 15000 });
      sources.push(targetUrl);
      const webFacts = websiteFactSentences(crawl.pages, { existing: facts, limit: 40 });
      for (const item of webFacts) facts.push({ kind: "web", text: item.text, source: item.source || targetUrl, basis: "website" });
      crawled = { url: targetUrl, pages: crawl.pages.length, facts: webFacts.length, errors: crawl.errors?.slice(0, 5) || [] };
      if (!crawl.pages.length) warnings.push(`官网 ${targetUrl} 未抓到页面：${crawl.errors?.[0]?.error || "无响应"}`);
    } catch (error) {
      warnings.push(`官网抓取失败（${targetUrl}）：${error?.message || error}`);
    }
  } else if (!targetUrl) {
    warnings.push("未提供官网 URL（也没有 state/intake_report.json 记录），仅使用已确认资料生成事实库");
  }

  const brand = String(profile?.company?.brand || "").trim() || "Brand";
  const stamped = facts.map((item, index) => ({
    id: `F${String(index + 1).padStart(3, "0")}`,
    kind: item.kind,
    text: item.text,
    source: item.source,
    basis: item.basis,
  }));
  const byKind = {};
  for (const f of stamped) byKind[f.kind] = (byKind[f.kind] || 0) + 1;

  const doc = {
    version: 1,
    site,
    lang,
    brand,
    generated_at: new Date().toISOString(),
    sources,
    counts: { total: stamped.length, confirmed: stamped.filter((f) => f.basis === "confirmed").length, website: stamped.filter((f) => f.basis === "website").length, by_kind: byKind },
    warnings,
    facts: stamped,
  };
  const outFile = factsPath(root, site);
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  const header = [
    "# 内容事实库 — 由 scripts/content_facts.mjs 生成（已确认资料 + 可选官网抓取）",
    "# 写稿脚本只允许引用这里的事实：数字/认证/业绩/规格没有出处的会被校验拦下。",
    "# 要新增事实：更新 content/profile.yaml、content/site-facts.yaml、content/catalog.yaml 或 --url 重抓官网。",
    "",
  ].join("\n");
  await fs.writeFile(outFile, header + stringifyYaml(doc, { lineWidth: 0 }), "utf8");
  return { path: outFile, counts: doc.counts, warnings, crawled, sources };
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ["json", "help", "no-web"]);
  if (args.help) {
    console.log("用法: node scripts/content_facts.mjs --site <id> [--url <官网>] [--max-pages 6] [--no-web] [--json]");
    return;
  }
  const site = args.site;
  if (!site) throw new Error("缺少 --site <站点id>");
  const result = await buildFacts({
    root: DEFAULT_ROOT,
    site,
    url: args.url || null,
    maxPages: Number(args["max-pages"]) > 0 ? Number(args["max-pages"]) : 6,
    includeWeb: !args["no-web"],
    log: args.json ? null : (msg) => console.log(`  · ${msg}`),
  });
  if (args.json) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }
  console.log(`[content_facts] 站点 ${site} 事实库已生成：${path.relative(DEFAULT_ROOT, result.path)}`);
  console.log(`  共 ${result.counts.total} 条（已确认 ${result.counts.confirmed} + 官网 ${result.counts.website}）  ${JSON.stringify(result.counts.by_kind)}`);
  for (const warning of result.warnings) console.log(`  ! ${warning}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[content_facts] 失败：${error?.message || error}`);
    process.exit(1);
  });
}
