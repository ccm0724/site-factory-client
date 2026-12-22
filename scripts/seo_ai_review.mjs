#!/usr/bin/env node
/**
 * 第二层：AI 自动查原因、写修改建议（只改标题 / meta 描述，不动正文）。
 *
 * 流程：
 *   1. 读 state/seo_weekly_digest.json，找出「需关注」的站与掉点击页面（--force 时取首页 + 前几篇文章）
 *   2. 只读调用 google-seo-mcp 的 page_audit / gsc_inspect_url 取证（可选，不可用则降级）
 *   3. 调 DeepSeek 生成「新标题 / 新描述 + 原因」，逐条严格校验（长度、语言、不得含未核实事实）
 *   4. 低风险（纯措辞优化，无数字/认证/价格/客户名等）→ 直接写入 content/seo-overrides.yaml（自动应用）
 *      其余 → POST 到运营后台 /api/reviews，并发钉钉消息（带确认页链接）
 *
 *   node scripts/seo_ai_review.mjs [--site <id>] [--force] [--max-items 3] [--dry-run] [--json]
 *                                   [--print-url] [--mcp-dir <dir>]
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY         实际传 XINGHE_API_KEY（星核广场 Key，统一走星核；必需，--dry-run 也调用；缺则跳过）
 *   RADAR_LLM_BASE / RADAR_LLM_MODEL  默认 https://api.lk888.ai/api/v1 / deepseek-v4.1-flash
 *   SEO_MCP_DIR              google-seo-mcp 目录（默认 ../google-seo-mcp；不可用则跳过取证）
 *   OPS_BASE_URL             运营后台地址（缺省读取 state/infra.json 的 ops_base_url），OPS_ADMIN_KEY 管理员密钥
 *   钉钉等 Webhook 变量   见 scripts/notify.mjs（DINGTALK_WEBHOOK_URL 等）
 *   SEO_REVIEW_AUTO_APPLY   设为 "0" 可关闭低风险自动应用（默认开启）
 *   ALERT_SKIP_SITES        跳过站点（逗号分隔，可选）
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { parseArgs, readJsonSafe, writeJson } from "./lib/site_factory_core.mjs";
import {
  detectRisk,
  validateProposal,
  mergeOverride,
  serializeOverridesYaml,
  TITLE_MAX,
  DESC_MIN,
  DESC_MAX,
} from "./lib/seo_review_core.mjs";
import { parseAlertTargets, sendToTarget } from "./notify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(ROOT, "state");
const DIGEST_JSON = path.join(STATE, "seo_weekly_digest.json");
const REVIEW_JSON = path.join(STATE, "seo_review.json");
const OVERRIDES_PATH = path.join(ROOT, "content", "seo-overrides.yaml");
const DEFAULT_MCP_DIR = path.resolve(ROOT, "..", "google-seo-mcp");
const DEFAULT_SKIP_SITES = [];

function resolveOpsBase() {
  const envBase = String(process.env.OPS_BASE_URL || "").trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  try {
    const infra = JSON.parse(readFileSync(path.join(ROOT, "state", "infra.json"), "utf8"));
    return String(infra?.ops_base_url || "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function isoDate(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function stripTags(html) {
  return clean(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"'),
  );
}

function excerpt(body, n) {
  const t = clean(String(body || "").replace(/[#*>\-|]/g, " ").replace(/[\[\]\(\)]/g, " "));
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function within(value, limit) {
  const v = clean(value);
  return v.length <= limit ? v : `${v.slice(0, limit - 1).trim()}…`;
}

function titleTag(value, brand) {
  const v = clean(value);
  const suffix = ` | ${brand}`;
  return v.length + suffix.length <= 70 ? `${v}${suffix}` : within(v, 70);
}

function parseFrontmatter(md) {
  const text = String(md || "");
  if (!text.startsWith("---")) return { fm: {}, body: text };
  const end = text.indexOf("\n---", 3);
  if (end < 0) return { fm: {}, body: text };
  const raw = text.slice(3, end);
  const body = text.slice(end + 4);
  const fm = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    fm[m[1]] = value;
  }
  return { fm, body };
}

async function loadSitesCfg() {
  try {
    const ctx = await fs.readFile(path.join(ROOT, "sites.config.yaml"), "utf8");
    const doc = parseYaml(ctx) || {};
    return new Map((doc.sites || []).map((s) => [s.id, s]));
  } catch {
    return new Map();
  }
}

async function loadOverridesMap() {
  try {
    const text = await fs.readFile(OVERRIDES_PATH, "utf8");
    const doc = parseYaml(text) || {};
    const sites = doc.sites && typeof doc.sites === "object" ? doc.sites : {};
    const out = {};
    for (const [sid, list] of Object.entries(sites)) {
      out[sid] = Array.isArray(list) ? list : [];
    }
    return out;
  } catch {
    return {};
  }
}

async function writeOverridesMap(map) {
  await fs.writeFile(OVERRIDES_PATH, serializeOverridesYaml(map), "utf8");
}

/** Collect reviewable pages (home + articles) for a site from source files. */
async function collectCandidates(siteId, siteCfg, brand) {
  const lang = siteCfg?.lang || "es-MX";
  const candidates = new Map();

  // Home page (source template)
  try {
    const html = await fs.readFile(path.join(ROOT, "sites", siteId, "index.html"), "utf8");
    const title = clean((/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "");
    const desc = clean(
      (/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i.exec(html) || [])[1] || "",
    );
    const h1 = stripTags((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || [])[1] || "");
    candidates.set("/", {
      route: "/",
      kind: "home",
      lang,
      keyword: "",
      current: { title, description: desc },
      excerpt: within(`${h1}. ${desc} ${stripTags(html).slice(0, 700)}`, 800),
    });
  } catch {
    // homepage missing → skip
  }

  // Article pages from drafts
  let files = [];
  try {
    files = (await fs.readdir(path.join(ROOT, "content", "drafts", siteId))).filter((f) => f.endsWith(".md")).sort();
  } catch {
    files = [];
  }
  for (const file of files) {
    try {
      const md = await fs.readFile(path.join(ROOT, "content", "drafts", siteId, file), "utf8");
      const { fm, body } = parseFrontmatter(md);
      const slug = clean(fm.slug) || file.replace(/\.md$/, "");
      const route = `/${slug}/`;
      const title = titleTag(fm.title || slug, brand);
      const description = excerpt(body, 150);
      candidates.set(route, {
        route,
        kind: "article",
        lang,
        keyword: clean(fm.keyword || ""),
        current: { title, description },
        excerpt: excerpt(body, 700),
        source_file: `content/drafts/${siteId}/${file}`,
      });
    } catch {
      // ignore unreadable draft
    }
  }
  return candidates;
}

function routeFromKey(key, baseUrls, routes) {
  const raw = clean(key);
  if (!raw) return null;
  if (routes.includes(raw)) return raw;
  let pathname = "";
  try {
    pathname = new URL(raw).pathname;
  } catch {
    for (const base of baseUrls) {
      if (base && raw.startsWith(base)) {
        pathname = raw.slice(base.length) || "/";
        break;
      }
    }
  }
  if (!pathname && raw.startsWith("/")) pathname = raw;
  if (!pathname) return null;
  if (!pathname.endsWith("/")) pathname += "/";
  if (routes.includes(pathname)) return pathname;
  // digest may return a bare slug
  if (routes.includes(`/${raw.replace(/^\/|\/$/g, "")}/`)) return `/${raw.replace(/^\/|\/$/g, "")}/`;
  return null;
}

async function connectMcp(mcpDir) {
  const serverEntry = path.join(mcpDir, "dist", "index.js");
  const clientEntry = path.join(mcpDir, "node_modules", "@modelcontextprotocol", "client", "dist", "index.mjs");
  const stdioEntry = path.join(mcpDir, "node_modules", "@modelcontextprotocol", "client", "dist", "stdio.mjs");
  for (const file of [serverEntry, clientEntry, stdioEntry]) await fs.access(file);
  const { Client } = await import(pathToFileURL(clientEntry).href);
  const { StdioClientTransport } = await import(pathToFileURL(stdioEntry).href);
  const env = { ...process.env, SEO_MCP_READ_ONLY: "1" };
  const args = ["dist/index.js"];
  if (env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy) args.unshift("--use-env-proxy");
  const transport = new StdioClientTransport({ command: "node", args, cwd: mcpDir, env, stderr: "pipe" });
  const client = new Client({ name: "site-factory-seo-review", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function callToolText(client, name, toolArgs, timeoutMs = 25000) {
  const result = await Promise.race([
    client.callTool({ name, arguments: toolArgs }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${name} 超时`)), timeoutMs)),
  ]);
  const text = (result.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (result.isError) throw new Error(text || `${name} 调用失败`);
  return text;
}

async function collectEvidence(client, { property, url }) {
  const evidence = { page_audit: null, index_status: null, errors: [] };
  if (!client) return evidence;
  try {
    const audit = await callToolText(client, "page_audit", { url, fresh: true });
    evidence.page_audit = audit.slice(0, 1800);
  } catch (error) {
    evidence.errors.push(`page_audit: ${String(error?.message || error).slice(0, 160)}`);
  }
  if (property) {
    try {
      const inspect = await callToolText(client, "gsc_inspect_url", {
        siteUrl: property,
        inspectionUrl: url,
        languageCode: "zh-CN",
      });
      evidence.index_status = inspect.slice(0, 1000);
    } catch (error) {
      evidence.errors.push(`gsc_inspect_url: ${String(error?.message || error).slice(0, 160)}`);
    }
  }
  return evidence;
}

function buildPrompt({ site, lang, brand, candidates, digest, evidenceByRoute, maxItems }) {
  const system = [
    "你是资深 B2B 外贸独立站 SEO 编辑。你的任务：只改写页面 <title> 与 meta description，让它更贴合搜索意图、更有点击欲望，并给出简短原因。",
    "硬性规则（违反任何一条都会被程序丢弃）：",
    "1. 只能修改分配给你的 route；输出 JSON 对象，不要 markdown。",
    `2. 只能改 title 和 description；title 总长 25–${TITLE_MAX} 字符（含品牌后缀），description 长度 ${DESC_MIN}–${DESC_MAX} 字符。`,
    `3. 必须用页面语言写（本站 ${lang}）；不得出现中文（除非页面语言是中文）。`,
    "4. 严禁编造或新增任何事实：不得出现数字、年份、百分比、价格/货币、认证（ISO/NSF/FDA等）、质保承诺、客户名/案例/评价、绝对化用语（mejor/best/#1/líder/top 等）、联系方式、网址。",
    "5. 只用页面现有内容能支撑的卖点；宁可保守，不要夸大。title 尽量自然包含核心关键词；如加品牌后缀，用给出的品牌名。",
    "6. 不要双引号、反斜杠、尖括号、换行。",
    "7. 每条提案配一句中文原因（≤80 字），要引用给定证据（搜索表现、审计结果、收录状态或页面内容）。",
    `8. 最多输出 ${maxItems} 条提案；如果某页当前标题/描述已经足够好、没有把握或证据不足，就不要为它提提案（宁缺毋滥）。`,
    '输出 JSON 格式：{"site_summary":"一句中文诊断总结","proposals":[{"route":"/.../","title":"...","description":"...","reason":"..."}]}',
  ].join("\n");

  const pages = candidates.map((c) => ({
    route: c.route,
    kind: c.kind,
    language: c.lang,
    keyword: c.keyword,
    brand,
    current_title: c.current.title,
    current_description: c.current.description,
    page_excerpt: c.excerpt,
    evidence: evidenceByRoute[c.route] || null,
  }));

  const userPayload = {
    site,
    site_language: lang,
    brand,
    weekly_digest: {
      totals: digest?.totals || null,
      notes: digest?.notes || [],
      pages_down: (digest?.pages_down || []).slice(0, 8).map((m) => ({
        page: m.key,
        clicks_now: m.clicks,
        clicks_prev: m.previous_clicks,
        delta: m.delta,
        impressions: m.impressions,
        position: m.position,
      })),
      queries_down: (digest?.queries_down || []).slice(0, 8).map((m) => ({
        query: m.key,
        clicks_now: m.clicks,
        clicks_prev: m.previous_clicks,
        delta: m.delta,
        impressions: m.impressions,
        position: m.position,
      })),
      google_updates: digest?.google_updates || [],
    },
    pages,
  };
  return { system, user: JSON.stringify(userPayload) };
}

async function callDeepSeek({ system, user }) {
  const apiKey = String(process.env.DEEPSEEK_API_KEY || process.env.XINGHE_API_KEY || "").trim();
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY / XINGHE_API_KEY（星核广场 Key）");
  const base = String(process.env.RADAR_LLM_BASE || "https://api.lk888.ai/api/v1").replace(/\/+$/, "");
  const model = String(process.env.RADAR_LLM_MODEL || "deepseek-v4.1-flash");
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`DeepSeek HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content || "";
  const jsonText = content.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  return JSON.parse(jsonText);
}

async function postReview({ base, adminKey, payload }) {
  const response = await fetch(`${base.replace(/\/+$/, "")}/api/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": adminKey },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`ops /api/reviews HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  return response.json();
}

function buildPendingMessage({ site, summary, pending, autoApplied, confirmUrl, date }) {
  const lines = [];
  lines.push(`【Site Factory 修改待确认】${site} 有 ${pending.length} 处标题/描述修改建议`);
  lines.push(`日期：${date}`);
  if (summary) lines.push(`AI 诊断：${summary.slice(0, 200)}`);
  lines.push("");
  pending.forEach((item, i) => {
    lines.push(`${i + 1}. ${item.route}`);
    if (item.proposed?.title) lines.push(`   建议标题：${item.proposed.title}`);
    if (item.proposed?.description) lines.push(`   建议描述：${item.proposed.description}`);
    if (item.reason) lines.push(`   原因：${item.reason}`);
    if (item.risk_reasons?.length) lines.push(`   为什么需确认：${item.risk_reasons.join("、")}`);
  });
  lines.push("");
  lines.push("点开逐条确认（同意 / 不用改）：");
  lines.push(confirmUrl);
  lines.push("");
  lines.push(`同意后最多约 1 小时自动应用，当晚 21:00 随每日发布上线。${autoApplied ? `另有 ${autoApplied} 处低风险改动已自动应用。` : ""}`);
  return lines.join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, ["force", "dry-run", "json", "help", "print-url"]);
  if (args.help) {
    console.log("node scripts/seo_ai_review.mjs [--site <id>] [--force] [--max-items 3] [--dry-run] [--json] [--print-url]");
    return;
  }
  const dryRun = Boolean(args["dry-run"]);
  const force = Boolean(args.force);
  const maxItems = Math.min(8, Math.max(1, Number(args["max-items"] || 3) || 3));
  const printUrl = Boolean(args["print-url"]) || process.env.SEO_REVIEW_PRINT_URL === "1";
  const autoApply = String(process.env.SEO_REVIEW_AUTO_APPLY ?? "1") !== "0";
  const skipSites = process.env.ALERT_SKIP_SITES
    ? process.env.ALERT_SKIP_SITES.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_SKIP_SITES;
  const onlySite = args.site ? String(args.site) : null;
  const date = isoDate();
  const generatedAt = new Date().toISOString();
  const opsBase = resolveOpsBase();
  const opsKey = String(process.env.OPS_ADMIN_KEY || "");
  const mcpDir = path.resolve(String(args["mcp-dir"] || process.env.SEO_MCP_DIR || DEFAULT_MCP_DIR));

  const report = {
    generated_at: generatedAt,
    date,
    trigger: force ? "force" : "weekly",
    dry_run: dryRun,
    sites: [],
    delivery: { targets: [], delivered: [], errors: [], skipped: false },
    errors: [],
  };

  const digest = await readJsonSafe(DIGEST_JSON);
  const siteCfgMap = await loadSitesCfg();
  let profile = {};
  try {
    profile = parseYaml(await fs.readFile(path.join(ROOT, "content", "profile.yaml"), "utf8")) || {};
  } catch {
    profile = {};
  }
  const brand = clean(profile?.company?.brand) || "Brand";

  // 站点清单：优先用周报里的站点，退化到 sites.config.yaml
  const digestSites = Array.isArray(digest?.sites) ? digest.sites : [];
  const siteEntries = [];
  for (const entry of digestSites) {
    if (entry && entry.site) siteEntries.push(entry);
  }
  if (!siteEntries.length) {
    for (const [sid, cfg] of siteCfgMap) {
      siteEntries.push({ site: sid, domain: cfg.domain || "", property: null, ok: true, pages_down: [], notes: [] });
    }
  }

  let overrides = await loadOverridesMap();
  let overridesDirty = false;
  let mcpClient = null;
  try {
    mcpClient = await connectMcp(mcpDir);
  } catch (error) {
    report.errors.push(`MCP 取证不可用（跳过取证）: ${String(error?.message || error).slice(0, 160)}`);
  }

  try {
    for (const entry of siteEntries) {
      const sid = entry.site;
      if (onlySite && sid !== onlySite) continue;
      if (skipSites.includes(sid)) continue;
      if (entry.ok === false) {
        report.sites.push({ site: sid, status: "skipped", reason: "周报该站失败", items: [], errors: [] });
        continue;
      }
      const siteCfg = siteCfgMap.get(sid) || {};
      const lang = siteCfg.lang || "es-MX";
      const baseUrls = [entry.property, `https://${siteCfg.domain || entry.domain || ""}`].filter(Boolean);
      const candidates = await collectCandidates(sid, siteCfg, brand);
      // 已应用的覆盖要反映为「当前值」，否则下次 AI 仍拿源码旧标题做对比、会重复提建议
      for (const ov of Array.isArray(overrides[sid]) ? overrides[sid] : []) {
        const cand = candidates.get(ov.route);
        if (!cand) continue;
        if (ov.title) cand.current.title = clean(ov.title);
        if (ov.description) cand.current.description = clean(ov.description);
      }
      const allRoutes = [...candidates.keys()];

      // 1) 选目标页面：周报掉点击页 or --force 时的首页+前几篇文章
      const flaggedRoutes = [];
      for (const mover of entry.pages_down || []) {
        const route = routeFromKey(mover.key, baseUrls, allRoutes);
        if (route && candidates.has(route) && !flaggedRoutes.includes(route)) flaggedRoutes.push(route);
      }
      let targetRoutes = flaggedRoutes;
      if (!targetRoutes.length && force) {
        targetRoutes = allRoutes.filter((r) => r === "/").concat(allRoutes.filter((r) => r !== "/").slice(0, 2));
      }

      const siteReport = {
        site: sid,
        domain: siteCfg.domain || entry.domain || "",
        property: entry.property || null,
        trigger_routes: targetRoutes,
        summary: "",
        auto_applied: [],
        pending: null,
        skipped_proposals: [],
        llm_used: false,
        errors: [],
      };
      if (!targetRoutes.length) {
        siteReport.status = "noop";
        siteReport.reason = "本周无「需关注」页面（--force 可强制体检生成建议）";
        report.sites.push(siteReport);
        continue;
      }

      // 2) 取证（最多前 3 个目标，避免超时）
      const evidenceByRoute = {};
      for (const route of targetRoutes.slice(0, 3)) {
        const url = `${(baseUrls[0] || "").replace(/\/+$/, "")}${route}`;
        evidenceByRoute[route] = await collectEvidence(mcpClient, { property: entry.property || null, url });
        siteReport.evidence_errors = [
          ...(siteReport.evidence_errors || []),
          ...evidenceByRoute[route].errors,
        ];
      }

      // 3) LLM 生成
      let result;
      try {
        const prompts = buildPrompt({
          site: sid,
          lang,
          brand,
          candidates: targetRoutes.map((r) => candidates.get(r)),
          digest: entry,
          evidenceByRoute,
          maxItems,
        });
        result = await callDeepSeek(prompts);
        siteReport.llm_used = true;
      } catch (error) {
        siteReport.status = "error";
        siteReport.errors.push(`AI 生成失败: ${String(error?.message || error).slice(0, 300)}`);
        report.sites.push(siteReport);
        report.errors.push(`${sid}: ${siteReport.errors[siteReport.errors.length - 1]}`);
        continue;
      }

      siteReport.summary = clean(result?.site_summary).slice(0, 300);
      const proposals = Array.isArray(result?.proposals) ? result.proposals.slice(0, maxItems) : [];

      // 4) 校验 + 风险分级
      const accepted = [];
      let pendingCount = 0;
      for (const proposal of proposals) {
        if (pendingCount >= maxItems) break;
        const cur = candidates.get(clean(proposal?.route))?.current || {};
        const validation = validateProposal(proposal, { routes: targetRoutes, current: { [clean(proposal?.route)]: cur }, lang });
        if (!validation.ok) {
          siteReport.skipped_proposals.push({ route: clean(proposal?.route), errors: validation.errors });
          continue;
        }
        const risk = detectRisk(validation.value);
        const item = {
          route: validation.value.route,
          lang,
          current: cur,
          proposed: {
            ...(validation.value.title ? { title: validation.value.title } : {}),
            ...(validation.value.description ? { description: validation.value.description } : {}),
          },
          reason: validation.value.reason,
          risk: risk.risk,
          risk_reasons: risk.reasons.map((r) => r.label),
        };
        accepted.push(item);
        pendingCount += 1;
      }

      // 5) 低风险自动应用 → 写入 overrides；其余待确认
      const reviewItems = [];
      for (const item of accepted) {
        if (item.risk === "low" && autoApply) {
          const nextMap = mergeOverride(overrides, {
            site: sid,
            route: item.route,
            title: item.proposed.title || "",
            description: item.proposed.description || "",
            source: `ai-review:auto:${date}`,
            date,
          });
          overrides = nextMap;
          overridesDirty = true;
          siteReport.auto_applied.push({ ...item, applied_at: generatedAt });
        } else {
          reviewItems.push(item);
        }
      }

      // 6) 待确认项 → 运营后台 + 钉钉确认页
      if (reviewItems.length) {
        siteReport.pending = { count: reviewItems.length, items: reviewItems };
        if (!dryRun) {
          if (!opsKey || !opsBase) {
            siteReport.errors.push("缺少运营后台配置（OPS_BASE_URL / state/infra.json 或 OPS_ADMIN_KEY），无法创建确认页；待确认项保留在 state/seo_review.json");
          } else {
            try {
              const created = await postReview({
                base: opsBase,
                adminKey: opsKey,
                payload: {
                  site: sid,
                  date,
                  summary: siteReport.summary,
                  items: reviewItems.map((item) => ({
                    route: item.route,
                    current: item.current,
                    proposed: item.proposed,
                    reason: item.reason,
                    risk: item.risk,
                    risk_reasons: item.risk_reasons,
                  })),
                },
              });
              siteReport.pending.review_id = created.id;
              siteReport.pending.confirm_url = created.url;
            } catch (error) {
              siteReport.errors.push(`创建确认页失败: ${String(error?.message || error).slice(0, 200)}`);
            }
          }
        }
      }

      siteReport.status = siteReport.pending?.count ? "needs_confirm" : siteReport.auto_applied.length ? "auto_applied" : "noop";
      report.sites.push(siteReport);
    }
  } finally {
    if (mcpClient) await mcpClient.close().catch(() => {});
  }

  // 7) 落盘 overrides（非 dry-run）
  if (overridesDirty && !dryRun) {
    await writeOverridesMap(overrides);
  }

  // 8) 发送钉钉待确认消息（每个有待确认项的站一条）
  const targets = parseAlertTargets(process.env);
  report.delivery.targets = targets.map((t) => t.type);
  const pendingSites = report.sites.filter((s) => s.pending?.count && s.pending?.confirm_url);
  if (dryRun) {
    report.delivery.skipped = true;
  } else if (!pendingSites.length) {
    report.delivery.skipped = true;
  } else if (!targets.length) {
    report.delivery.skipped = true;
    report.delivery.errors.push("未配置任何告警 Webhook，确认链接未发送");
  } else {
    for (const siteReport of pendingSites) {
      const message = buildPendingMessage({
        site: siteReport.site,
        summary: siteReport.summary,
        pending: siteReport.pending.items,
        autoApplied: siteReport.auto_applied.length,
        confirmUrl: siteReport.pending.confirm_url,
        date: report.date,
      });
      for (const target of targets) {
        try {
          await sendToTarget({
            target,
            alert: { message, title: "Site Factory 修改待确认", severity: "info", generatedAt },
          });
          if (!report.delivery.delivered.includes(target.type)) report.delivery.delivered.push(target.type);
        } catch (error) {
          report.delivery.errors.push(`${siteReport.site} ${target.type}: ${error.message}`);
        }
      }
    }
  }

  if (dryRun) report.delivery.skipped = true;

  // 9) 写 state（不含 token，只记 review_id 与脱敏链接）
  const persisted = JSON.parse(JSON.stringify(report));
  for (const s of persisted.sites) {
    if (s.pending?.confirm_url) {
      const raw = s.pending.confirm_url;
      s.pending.confirm_url = raw.replace(/([?&]t=)[^&]+/, "$1***");
      s.pending.confirm_url_redacted = true;
    }
  }
  await writeJson(REVIEW_JSON, persisted);

  const autoCount = report.sites.reduce((n, s) => n + (s.auto_applied?.length || 0), 0);
  const pendingCount = report.sites.reduce((n, s) => n + (s.pending?.count || 0), 0);
  console.log(
    `[ai-review] trigger=${report.trigger} dry_run=${dryRun} sites=${report.sites.length} auto_applied=${autoCount} pending=${pendingCount} delivered=${report.delivery.delivered.join(",") || "none"}`,
  );
  for (const error of report.errors) console.error(`[ai-review] error: ${error}`);
  for (const s of report.sites) {
    for (const error of s.errors || []) console.error(`[ai-review] ${s.site}: ${error}`);
  }
  if (printUrl && !dryRun) {
    for (const s of pendingSites) {
      console.log(`[ai-review] confirm_url ${s.site}: ${s.pending.confirm_url}`);
    }
  }
  if (dryRun) {
    console.log("[ai-review] dry-run: 未写 overrides、未调用运营后台、未发送 Webhook");
    console.log(JSON.stringify(report, null, 2));
  } else if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((error) => {
  console.error(`[ai-review] fatal: ${error?.message || error}`);
  process.exitCode = 1;
});
