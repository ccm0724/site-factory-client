#!/usr/bin/env node
/**
 * post_build_review.mjs — 建站完成后用 Gemini 4（星核广场，默认 gem-4-neon）对成品页面做一次复检
 *
 * 做什么：
 *   1. 读取构建产物 dist/<site>/ 的首页、产品页、工具页、文章页（按上限抽样）
 *   2. 先跑零成本规则检查（模板占位符残留、空标题等）
 *   3. 把页面可见文字交给 Gemini 4 复检：错别字/语法、翻译腔、术语不一致、非目标语言残留、重复段落、前后矛盾等
 *   4. 结果写入 state/post_build_review.json 与 state/post_build_review.md（人看的版本）
 *
 * 说明：
 *   - 只复检、不改稿；不阻塞上线（缺 Key 会写 skipped，接口失败写 ok:false，均退出 0；加 --strict 才非零退出）
 *   - 模型只报「页面上能直接看出的问题」，不得编造事实、不得要求新增数字/认证/客户名
 *
 * 环境变量：
 *   XINGHE_API_KEY / XINGHE_API_BASE / XINGHE_KEY_FILE   星核广场配置（见 scripts/lib/gemini.mjs）
 *   POST_BUILD_REVIEW_MODEL   复检模型，默认 gem-4-neon
 *   POST_BUILD_REVIEW_PAGES   最多检查页数，默认 6
 *   POST_BUILD_REVIEW_CHARS   每页最多截取字符数，默认 6000
 *
 * 用法：
 *   node scripts/post_build_review.mjs [--site <id>] [--model gem-4-neon] [--max-pages 6]
 *                                       [--max-chars 6000] [--json] [--strict] [--help]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { extractJson, geminiAsk, resolveGeminiConfig } from "./lib/gemini.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MODEL = "gem-4-neon";
const DEFAULT_MAX_PAGES = 6;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_MAX_ISSUES = 15;

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

function clean(value) {
  return value === null || value === undefined ? "" : String(value).replace(/\s+/g, " ").trim();
}

function decodeEntities(input) {
  return String(input || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

/** 去掉脚本/样式/注释，压缩标签，得到页面可见文字。 */
export function stripHtml(html) {
  const body = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/section|\/li|\/h[1-6]|\/tr|\/article|\/header|\/footer|\/nav)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(body)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function pageTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "");
  return clean(decodeEntities(m ? m[1] : ""));
}

function pageDescription(html) {
  const s = String(html || "");
  const m = /<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i.exec(s)
    || /<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["'][^>]*>/i.exec(s);
  return clean(decodeEntities(m ? m[1] : ""));
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** 从站点配置/状态里找站点代号；找不到再退回 dist 下唯一目录。 */
export async function resolveSiteId(root = ROOT, requested = "") {
  if (clean(requested)) return clean(requested);
  try {
    const state = JSON.parse(await fs.readFile(path.join(root, "state", "setup_complete.json"), "utf8"));
    if (state?.site) return String(state.site);
  } catch { /* ignore */ }
  try {
    const doc = parseYaml(await fs.readFile(path.join(root, "sites.config.yaml"), "utf8"));
    const first = Array.isArray(doc?.sites) ? doc.sites.find((s) => s && s.id) : null;
    if (first?.id) return String(first.id);
  } catch { /* ignore */ }
  try {
    const entries = await fs.readdir(path.join(root, "dist"), { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    if (dirs.length) return dirs[0];
  } catch { /* ignore */ }
  return "";
}

/** 抽样要复检的页面：首页 + 产品页（最多 2）+ 工具页（1）+ 文章页（补齐到上限）。 */
export function pickPageFiles(distDir, { maxPages = DEFAULT_MAX_PAGES } = {}) {
  return listCandidatePages(distDir).slice(0, Math.max(1, maxPages));
}

async function listCandidatePages(distDir) {
  const out = [];
  const has = async (rel) => exists(path.join(distDir, rel));
  if (await has("index.html")) out.push({ path: "/", file: "index.html", type: "home" });

  const productsDir = path.join(distDir, "products");
  if (await exists(productsDir)) {
    const entries = (await fs.readdir(productsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const name of entries) {
      const rel = `products/${name}/index.html`;
      if (await has(rel)) out.push({ path: `/products/${name}/`, file: rel, type: "product" });
      if (out.filter((p) => p.type === "product").length >= 2) break;
    }
  }
  if (await has("tools/index.html")) out.push({ path: "/tools/", file: "tools/index.html", type: "tools" });

  const entries = await fs.readdir(distDir, { withFileTypes: true });
  const reserved = new Set(["products", "tools", "assets", "img", "video", "images", "static", "fonts", "css", "js"]);
  const articleDirs = entries
    .filter((e) => e.isDirectory() && !reserved.has(e.name) && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
  for (const name of articleDirs) {
    const rel = `${name}/index.html`;
    if (await has(rel)) out.push({ path: `/${name}/`, file: rel, type: "article" });
  }
  return out;
}

/** 读取页面并抽取标题/描述/正文文字。 */
export async function collectPages(distDir, { maxPages = DEFAULT_MAX_PAGES, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const files = await listCandidatePages(distDir);
  // 首页 + 产品页优先，其次工具/文章，最多 maxPages 个
  const chosen = [];
  for (const pick of files) {
    if (pick.type === "home" || pick.type === "product") chosen.push(pick);
  }
  for (const pick of files) {
    if (!chosen.includes(pick)) chosen.push(pick);
  }
  const pages = [];
  for (const pick of chosen.slice(0, Math.max(1, maxPages))) {
    const html = await fs.readFile(path.join(distDir, pick.file), "utf8");
    const fullText = stripHtml(html);
    pages.push({
      path: pick.path,
      type: pick.type,
      title: pageTitle(html),
      description: pageDescription(html),
      text: fullText.slice(0, Math.max(500, maxChars)),
      chars: fullText.length,
      truncated: fullText.length > maxChars,
    });
  }
  return pages;
}

/** 规则层：占位符残留、空标题等确定性检查（不花算力）。 */
export function ruleChecks(pages) {
  const issues = [];
  const placeholderRe = /\{[a-z_][a-z0-9_]{1,24}\}|lorem ipsum|\bTODO\b|\bTBD\b|\bundefined\b|\bNaN\b/i;
  for (const page of pages) {
    if (!page.title) {
      issues.push({
        page: page.path, severity: "high", type: "seo", source: "rule",
        excerpt: "(空)", problem: "页面缺少 <title> 标题。", suggestion: "在模板或内容里补上页面标题。",
      });
    }
    const m = placeholderRe.exec(page.text || "");
    if (m) {
      const idx = Math.max(0, m.index - 30);
      issues.push({
        page: page.path, severity: "high", type: "placeholder", source: "rule",
        excerpt: clean(page.text.slice(idx, idx + 90)),
        problem: `页面出现疑似模板占位符或未替换内容「${m[0]}」。`,
        suggestion: "检查对应文案是否漏填/漏替换。",
      });
    }
  }
  return issues;
}

export function buildReviewMessages({ site, lang, pages }) {
  const system = [
    "你是严格的多语种 B2B 网站上线复检编辑，负责检查刚建好的站点成品文字。",
    "只报告能从给定页面文字中直接看出的问题；不要臆测页面之外的事实，不要要求添加数字、认证、客户名或夸大宣传，不要给营销/设计建议。",
    "重点检查：",
    "1) 错别字、语法错误、读不通或明显机器翻译腔的句子；",
    "2) 同一术语/产品名/品牌名在不同页面写法不一致；",
    "3) 非目标语言残留（例如目标语言是越南语但段落里混入整句英文/中文；品牌名、型号、单位例外）；",
    "4) 模板占位符或未替换内容（如 {entity}、TODO、lorem、undefined）；",
    "5) 重复段落、前后矛盾的品牌/联系方式/事实表述；",
    "6) 标题/描述与页面正文明显不符。",
    "要求：",
    "- 每条问题必须给出 excerpt（≤60 字，必须逐字摘自给定页面文字，不要改写）；",
    "- problem 用中文说明问题，suggestion 给出可直接替换的改法（目标语言）；",
    "- 没有值得报告的问题就返回 verdict=\"pass\" 且 issues 为空数组；不要为了凑数硬挑毛病；",
    "- 只输出一个 JSON 对象，不要 markdown 代码围栏、不要解释文字。",
    "JSON 结构：",
    '{"verdict":"pass|issues","summary":"一句中文总评","issues":[{"page":"/ 或 /products/xx/","severity":"high|medium|low","type":"grammar|translation|consistency|language_mix|placeholder|fact|seo|other","excerpt":"原文片段","problem":"中文说明","suggestion":"建议改法"}]}',
  ].join("\n");
  const payload = {
    site,
    target_lang: lang || "",
    pages: pages.map((p) => ({
      path: p.path,
      type: p.type,
      title: p.title,
      description: p.description,
      text: p.text,
      truncated: p.truncated,
    })),
  };
  const user = "请复检下面这个站点的页面文字，按约定 JSON 输出：\n" + JSON.stringify(payload);
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** 把模型返回的 JSON 规整成固定结构，并做基本校验（不信任模型输出）。 */
export function normalizeReview(raw, { maxIssues = DEFAULT_MAX_ISSUES } = {}) {
  const doc = raw && typeof raw === "object" ? raw : {};
  const issuesRaw = Array.isArray(doc.issues) ? doc.issues : [];
  const issues = [];
  for (const item of issuesRaw) {
    if (!item || typeof item !== "object") continue;
    const problem = clean(item.problem);
    if (!problem) continue;
    const severity = ["high", "medium", "low"].includes(String(item.severity).toLowerCase())
      ? String(item.severity).toLowerCase()
      : "medium";
    const page = clean(item.page) || "/";
    issues.push({
      page: page.startsWith("/") ? page : `/${page}`,
      severity,
      type: clean(item.type) || "other",
      source: "gemini",
      excerpt: clean(item.excerpt).slice(0, 120),
      problem: problem.slice(0, 400),
      suggestion: clean(item.suggestion).slice(0, 400),
    });
  }
  issues.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
  const limited = issues.slice(0, maxIssues);
  let verdict = String(doc.verdict || "").toLowerCase() === "pass" ? "pass" : "issues";
  if (limited.length) verdict = "issues";
  const summary = clean(doc.summary).slice(0, 300) || (verdict === "pass" ? "复检通过，未发现需要修改的问题。" : `发现 ${limited.length} 处需要留意的问题。`);
  return {
    verdict,
    summary,
    issues: limited,
    issues_total: limited.length,
    high: limited.filter((i) => i.severity === "high").length,
  };
}

export function renderReviewMarkdown(report) {
  const lines = ["## Gemini 4 建站复检", ""];
  if (report.skipped) {
    lines.push(`- 状态：已跳过（不影响上线）`, `- 原因：${report.reason || "未配置 XINGHE_API_KEY"}`, "");
    return lines.join("\n");
  }
  if (report.ok === false) {
    lines.push(`- 状态：复检调用失败（不影响上线）`, `- 原因：${report.error || "未知错误"}`, "");
    return lines.join("\n");
  }
  const verdictText = report.verdict === "pass"
    ? "✅ 通过（未发现需要修改的问题）"
    : `⚠ 发现 ${report.issues_total} 处需要留意（高优先级 ${report.high} 处）`;
  lines.push(`- 复检模型：${report.model || DEFAULT_MODEL}`);
  lines.push(`- 检查页面：${(report.pages || []).map((p) => p.path).join("、") || "-"}（共 ${(report.pages || []).length} 页）`);
  lines.push(`- 结论：${verdictText}`);
  lines.push(`- 总评：${report.summary || "-"}`);
  lines.push("");
  if (report.issues && report.issues.length) {
    lines.push("| 页面 | 级别 | 类型 | 原文摘录 | 问题 | 建议 |", "| --- | --- | --- | --- | --- | --- |");
    for (const i of report.issues) {
      const cell = (v) => String(v || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      lines.push(`| \`${cell(i.page)}\` | ${cell(i.severity)} | ${cell(i.type)} | ${cell(i.excerpt)} | ${cell(i.problem)} | ${cell(i.suggestion)} |`);
    }
    lines.push("");
  }
  lines.push("> AI 复检仅供参考：请人工确认后再修改文案；复检未通过也不阻塞上线。详细结果见 `state/post_build_review.json`。", "");
  return lines.join("\n");
}

/**
 * 主流程（可注入 ask，便于测试）。
 * 返回 report 对象；写 state/post_build_review.json 与 .md。
 */
export async function runPostBuildReview({
  root = ROOT,
  site = "",
  distDir = "",
  model = "",
  maxPages = DEFAULT_MAX_PAGES,
  maxChars = DEFAULT_MAX_CHARS,
  env = process.env,
  ask = null,
  now = new Date(),
  write = true,
} = {}) {
  const siteId = await resolveSiteId(root, site);
  const dist = distDir ? path.resolve(root, distDir) : path.join(root, "dist", siteId || "");
  const base = {
    version: 1,
    site: siteId || "",
    checked_at: now.toISOString(),
    model: clean(model) || clean(env.POST_BUILD_REVIEW_MODEL) || clean(env.XINGHE_MODEL) || DEFAULT_MODEL,
  };
  const writeReport = async (report) => {
    if (!write) return report;
    const stateDir = path.join(root, "state");
    await fs.mkdir(stateDir, { recursive: true });
    const md = renderReviewMarkdown(report);
    report.markdown = md;
    await fs.writeFile(path.join(stateDir, "post_build_review.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    await fs.writeFile(path.join(stateDir, "post_build_review.md"), md, "utf8");
    return report;
  };

  if (!siteId && !distDir) {
    return writeReport({ ...base, ok: false, skipped: false, error: "找不到站点：state/setup_complete.json、sites.config.yaml 与 dist/ 都没有可用站点" });
  }
  if (!(await exists(dist))) {
    return writeReport({ ...base, ok: false, skipped: false, error: `构建产物目录不存在：${path.relative(root, dist) || dist}（请先完成构建）` });
  }
  const pages = await collectPages(dist, { maxPages, maxChars });
  if (!pages.length) {
    return writeReport({ ...base, ok: false, skipped: false, error: `构建产物里没有可复检的页面：${path.relative(root, dist) || dist}` });
  }
  let lang = "";
  try {
    const setup = JSON.parse(await fs.readFile(path.join(root, "state", "setup_complete.json"), "utf8"));
    if (setup?.lang) lang = String(setup.lang);
  } catch { /* ignore */ }

  const rules = ruleChecks(pages);
  const ruleSummary = (note) => (rules.length
    ? `规则检查发现 ${rules.length} 处占位符/空标题问题${note}。`
    : `规则检查通过${note}。`);
  const pageMeta = pages.map((p) => ({ path: p.path, type: p.type, chars: p.chars, truncated: p.truncated }));

  const gemini = await resolveGeminiConfig(env);
  if (!gemini.ok) {
    const hint = gemini.keyFileError ? `（${gemini.keyFileError}）` : "";
    const report = {
      ...base,
      ok: true,
      skipped: true,
      reason: `未配置 XINGHE_API_KEY（星核广场 Key），跳过 Gemini 4 复检${hint}；在仓库 Secrets 或开通 Worker 里配置后会自动运行`,
      ...normalizeReview({ verdict: rules.length ? "issues" : "pass", summary: ruleSummary("（未运行 AI 复检）"), issues: rules }),
      pages: pageMeta,
      rule_issues: rules.length,
    };
    return writeReport(report);
  }

  const config = { ...gemini, model: base.model };
  const messages = buildReviewMessages({ site: siteId, lang, pages });
  let content = "";
  try {
    const call = ask || ((opts) => geminiAsk(opts));
    const res = await call({ messages, config, maxTokens: 8192, temperature: 0.1 });
    content = typeof res === "string" ? res : res?.content || "";
  } catch (error) {
    const report = {
      ...base,
      ok: false,
      skipped: false,
      error: `Gemini 4 复检调用失败：${String(error?.message || error).slice(0, 300)}`,
      ...normalizeReview({ verdict: rules.length ? "issues" : "pass", summary: ruleSummary("（AI 复检调用失败）"), issues: rules }),
      pages: pageMeta,
      rule_issues: rules.length,
    };
    return writeReport(report);
  }

  let normalized;
  try {
    normalized = normalizeReview(extractJson(content));
  } catch (error) {
    const report = {
      ...base,
      ok: false,
      skipped: false,
      error: `Gemini 4 复检返回内容不是合法 JSON：${String(error?.message || error).slice(0, 200)}`,
      ...normalizeReview({ verdict: rules.length ? "issues" : "pass", summary: ruleSummary("（AI 复检调用失败）"), issues: rules }),
      pages: pageMeta,
      rule_issues: rules.length,
    };
    return writeReport(report);
  }

  // 规则层发现的问题与模型问题合并（按 excerpt+page 去重）
  const seen = new Set();
  const merged = [];
  for (const issue of [...rules, ...normalized.issues]) {
    const key = `${issue.page}|${issue.excerpt}|${issue.problem}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(issue);
  }
  merged.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));
  const report = {
    ...base,
    ok: true,
    skipped: false,
    verdict: merged.length ? "issues" : "pass",
    summary: normalized.summary,
    issues: merged,
    issues_total: merged.length,
    high: merged.filter((i) => i.severity === "high").length,
    rule_issues: rules.length,
    pages: pageMeta,
  };
  return writeReport(report);
}

function parseArgs(argv) {
  const args = { site: "", model: "", maxPages: DEFAULT_MAX_PAGES, maxChars: DEFAULT_MAX_CHARS, json: false, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--site") args.site = argv[++i] || "";
    else if (a === "--model") args.model = argv[++i] || "";
    else if (a === "--max-pages") args.maxPages = Math.max(1, Number(argv[++i]) || DEFAULT_MAX_PAGES);
    else if (a === "--max-chars") args.maxChars = Math.max(500, Number(argv[++i]) || DEFAULT_MAX_CHARS);
    else if (a === "--json") args.json = true;
    else if (a === "--strict") args.strict = true;
    else if (a === "--help" || a === "-h") args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("用法: node scripts/post_build_review.mjs [--site <id>] [--model gem-4-neon] [--max-pages 6] [--max-chars 6000] [--json] [--strict]");
    console.log("环境变量: XINGHE_API_KEY / XINGHE_API_BASE / XINGHE_KEY_FILE / POST_BUILD_REVIEW_MODEL");
    return;
  }
  const report = await runPostBuildReview({ site: args.site, model: args.model, maxPages: args.maxPages, maxChars: args.maxChars });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.skipped) {
    console.log(`⏭ Gemini 4 复检已跳过：${report.reason}`);
  } else if (report.ok === false) {
    console.error(`⚠ ${report.error}`);
  } else if (report.verdict === "pass") {
    console.log(`✅ Gemini 4 复检通过（${report.model}，检查 ${report.pages.length} 页）：${report.summary}`);
  } else {
    console.log(`⚠ Gemini 4 复检发现 ${report.issues_total} 处（高优先级 ${report.high} 处，模型 ${report.model}）：${report.summary}`);
    for (const i of report.issues) console.log(`  - [${i.severity}] ${i.page}：${i.problem}${i.excerpt ? `（原文：${i.excerpt}）` : ""}`);
  }
  if (args.strict && (report.ok === false || report.high > 0)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`✗ 建站复检脚本异常：${error?.message || error}`);
    process.exitCode = 1;
  });
}
