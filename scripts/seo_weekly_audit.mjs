#!/usr/bin/env node
/**
 * 周度 SEO 体检（google-seo-mcp · 只读）
 *
 * 对每个启用站点调用 google-seo-mcp 的 `seo_digest`：
 * 总量周环比、涨跌页/词、掉点击的页、丢失词、期间是否撞上 Google 更新；
 * 写 state/seo_weekly_digest.json + state/seo_weekly_report.md，
 * 并把摘要推到已配置的告警 Webhook（钉钉/飞书/企微/Slack/Discord/通用）。
 *
 *   node scripts/seo_weekly_audit.mjs [--mcp-dir <dir>] [--days 7] [--dry-run] [--json]
 *
 * 环境变量：
 *   SEO_MCP_DIR                     google-seo-mcp 检出目录（默认 ../google-seo-mcp，需已 npm run build）
 *   GOOGLE_APPLICATION_CREDENTIALS 服务账号 JSON（workflow 由 GSC_SERVICE_ACCOUNT_JSON 落盘）；
 *                                  本地也可在 google-seo-mcp/.env 里配好
 *   ALERT_SKIP_SITES               跳过站点（逗号分隔，可选）
 *   DINGTALK_WEBHOOK_URL / FEISHU_WEBHOOK_URL / ... 见 scripts/notify.mjs
 *   GITHUB_STEP_SUMMARY            有则追加 Markdown 步骤摘要
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, readJsonSafe, writeJson } from "./lib/site_factory_core.mjs";
import { parseAlertTargets, sendToTarget } from "./notify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(ROOT, "state");
const REPORT_JSON = path.join(STATE, "seo_weekly_digest.json");
const REPORT_MD = path.join(STATE, "seo_weekly_report.md");
const DEFAULT_MCP_DIR = path.resolve(ROOT, "..", "google-seo-mcp");
const DEFAULT_SKIP_SITES = [];

function isoDate(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function fmtNum(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  return Number(value).toLocaleString("en-US");
}

function fmtSigned(value) {
  const num = Number(value || 0);
  if (num > 0) return `+${num.toLocaleString("en-US")}`;
  return num.toLocaleString("en-US");
}

function fmtPct(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  return `${(Number(value) * 100).toFixed(2)}%`;
}

async function connectMcp(mcpDir) {
  const serverEntry = path.join(mcpDir, "dist", "index.js");
  const clientEntry = path.join(mcpDir, "node_modules", "@modelcontextprotocol", "client", "dist", "index.mjs");
  const stdioEntry = path.join(mcpDir, "node_modules", "@modelcontextprotocol", "client", "dist", "stdio.mjs");
  for (const file of [serverEntry, clientEntry, stdioEntry]) {
    try {
      await fs.access(file);
    } catch {
      throw new Error(`google-seo-mcp 未就绪：缺少 ${file}（先 npm ci && npm run build，或用 --mcp-dir 指定目录）`);
    }
  }
  const { Client } = await import(pathToFileURL(clientEntry).href);
  const { StdioClientTransport } = await import(pathToFileURL(stdioEntry).href);
  const env = { ...process.env, SEO_MCP_READ_ONLY: "1" };
  const args = ["dist/index.js"];
  if (env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy) args.unshift("--use-env-proxy");
  const transport = new StdioClientTransport({
    command: "node",
    args,
    cwd: mcpDir,
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "site-factory-weekly-audit", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function callToolText(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content || [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
  if (result.isError) throw new Error(text || `${name} 调用失败`);
  return text;
}

async function resolveSites(client, skipSites) {
  const googleMetrics = await readJsonSafe(path.join(STATE, "google_metrics.json"));
  const visibility = await readJsonSafe(path.join(STATE, "visibility_report.json"));
  const bySite = new Map();
  for (const entry of googleMetrics?.sites || []) {
    bySite.set(entry.site, {
      site: entry.site,
      domain: entry.domain || "",
      property: entry.google?.property || null,
    });
  }
  for (const entry of visibility?.sites || []) {
    const existing = bySite.get(entry.site);
    if (existing) {
      if (!existing.domain) existing.domain = entry.domain || "";
    } else {
      bySite.set(entry.site, { site: entry.site, domain: entry.domain || "", property: null });
    }
  }

  let gscSites = [];
  let gscWarning = null;
  try {
    gscSites = JSON.parse(await callToolText(client, "gsc_list_sites", {}));
  } catch (error) {
    gscWarning = error.message;
  }
  const knownUrls = new Set((Array.isArray(gscSites) ? gscSites : []).map((item) => item.siteUrl));

  const sites = [];
  for (const item of bySite.values()) {
    if (skipSites.includes(item.site)) continue;
    let property = item.property;
    if (!property) {
      const envUrl = process.env[`GSC_SITE_URL_${item.site.toUpperCase().replace(/-/g, "_")}`];
      const candidates = [
        envUrl,
        item.domain ? `https://${item.domain}/` : null,
        item.domain ? `https://${item.domain}` : null,
        item.domain ? `sc-domain:${item.domain}` : null,
      ].filter(Boolean);
      property = candidates.find((candidate) => knownUrls.has(candidate)) || candidates[0] || null;
    }
    if (!property) continue;
    sites.push({ site: item.site, domain: item.domain, property });
  }
  return { sites, gscWarning };
}

function notesFor(digest) {
  const notes = [];
  const totals = digest?.totals || {};
  const prevClicks = Number(totals.previous?.clicks ?? 0);
  const clicks = Number(totals.clicks ?? 0);
  if (prevClicks >= 10) {
    const pct = Math.round(((clicks - prevClicks) / prevClicks) * 100);
    if (pct <= -25) notes.push(`点击比上周下降 ${Math.abs(pct)}%（${prevClicks} → ${clicks}）`);
  }
  if ((digest?.pagesDown || []).length) notes.push(`点击下滑页面 ${digest.pagesDown.length} 个`);
  if ((digest?.queriesDown || []).length) notes.push(`点击下滑搜索词 ${digest.queriesDown.length} 个`);
  if ((digest?.lostQueries || []).length) notes.push(`丢失搜索词 ${digest.lostQueries.length} 个`);
  const posDelta = totals.positionDelta;
  if (typeof posDelta === "number" && posDelta >= 1.5) notes.push(`平均排名变差 ${posDelta.toFixed(1)} 位`);
  if (typeof posDelta === "number" && posDelta <= -1.5) notes.push(`平均排名变好 ${Math.abs(posDelta).toFixed(1)} 位`);
  for (const update of digest?.googleUpdates || []) {
    notes.push(`期间撞上 Google ${update.name} 更新（${update.start}${update.end ? ` → ${update.end}` : " 进行中"}）`);
  }
  return notes;
}

function sliceMovers(list, limit = 8) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map((item) => ({
    key: item.key,
    clicks: item.clicks,
    previous_clicks: item.previousClicks,
    delta: item.delta,
    impressions: item.impressions,
    position: item.position,
  }));
}

function buildSiteReport(site, digest) {
  const totals = digest.totals || {};
  const previous = totals.previous || {};
  const hasTraffic = Number(totals.clicks || 0) + Number(previous.clicks || 0)
    + Number(totals.impressions || 0) + Number(previous.impressions || 0) > 0;
  return {
    site: site.site,
    domain: site.domain,
    property: site.property,
    ok: true,
    period: digest.period || null,
    totals: {
      clicks: totals.clicks ?? 0,
      clicks_previous: previous.clicks ?? 0,
      clicks_delta: totals.clicksDelta ?? 0,
      impressions: totals.impressions ?? 0,
      impressions_previous: previous.impressions ?? 0,
      impressions_delta: totals.impressionsDelta ?? 0,
      ctr: totals.ctr ?? null,
      position: totals.position ?? null,
      position_delta: totals.positionDelta ?? null,
    },
    counts: {
      pages_down: (digest.pagesDown || []).length,
      pages_up: (digest.pagesUp || []).length,
      queries_down: (digest.queriesDown || []).length,
      queries_up: (digest.queriesUp || []).length,
      lost_queries: (digest.lostQueries || []).length,
      new_queries: (digest.newQueries || []).length,
      google_updates: (digest.googleUpdates || []).length,
    },
    pages_down: sliceMovers(digest.pagesDown),
    pages_up: sliceMovers(digest.pagesUp),
    queries_down: sliceMovers(digest.queriesDown),
    queries_up: sliceMovers(digest.queriesUp),
    lost_queries: sliceMovers(digest.lostQueries),
    new_queries: sliceMovers(digest.newQueries),
    google_updates: (digest.googleUpdates || []).map((item) => ({
      name: item.name,
      start: item.start,
      end: item.end ?? null,
      status: item.status ?? null,
      overlaps: item.overlaps || [],
    })),
    has_traffic: hasTraffic,
    notes: notesFor(digest),
  };
}

function moverText(mover) {
  const before = mover.previous_clicks ?? mover.previousClicks ?? 0;
  const after = mover.clicks ?? 0;
  return `${mover.key}（${before} → ${after}）`;
}

function buildReportMarkdown(report) {
  const lines = [];
  lines.push(`# Site Factory 周度体检（${report.date}）`);
  lines.push("");
  lines.push(`- 生成时间：${report.generated_at}`);
  lines.push(`- 检查窗口：近 ${report.days} 天 vs 再往前 ${report.days} 天（GSC 数据延迟 2–3 天）`);
  lines.push(`- 覆盖站点：${report.sites.map((item) => item.site).join("、") || "无"}`);
  if (report.skipped_sites.length) lines.push(`- 已跳过：${report.skipped_sites.join("、")}`);
  if (report.gsc_warning) lines.push(`- Search Console 告警：${report.gsc_warning}`);
  lines.push("");

  for (const site of report.sites) {
    lines.push(`## ${site.site}`);
    if (!site.ok) {
      lines.push(`- 体检失败：${site.error}`);
      lines.push("");
      continue;
    }
    const t = site.totals;
    const period = site.period;
    if (period) lines.push(`- 对比窗口：${period.current?.start} → ${period.current?.end} / 上周 ${period.previous?.start} → ${period.previous?.end}`);
    lines.push(`- 搜索属性：${site.property}`);
    lines.push(`- 点击：${fmtNum(t.clicks)}（上周 ${fmtNum(t.clicks_previous)}，${fmtSigned(t.clicks_delta)}）；曝光：${fmtNum(t.impressions)}（上周 ${fmtNum(t.impressions_previous)}，${fmtSigned(t.impressions_delta)}）；CTR：${fmtPct(t.ctr)}；平均排名：${t.position === null ? "—" : t.position}`);
    const statusWord = site.notes.length ? "需关注" : (site.has_traffic ? "平稳" : "暂无搜索数据（新站正常）");
    lines.push(`- 状态：${statusWord}`);
    for (const note of site.notes) lines.push(`  - ⚠ ${note}`);
    if (site.pages_down.length) lines.push(`- 点击下滑页面：${site.pages_down.slice(0, 5).map(moverText).join("；")}`);
    if (site.pages_up.length) lines.push(`- 点击上涨页面：${site.pages_up.slice(0, 5).map(moverText).join("；")}`);
    if (site.lost_queries.length) lines.push(`- 丢失搜索词：${site.lost_queries.slice(0, 5).map(moverText).join("；")}`);
    if (site.queries_down.length) lines.push(`- 点击下滑搜索词：${site.queries_down.slice(0, 5).map(moverText).join("；")}`);
    if (site.queries_up.length) lines.push(`- 点击上涨搜索词：${site.queries_up.slice(0, 5).map(moverText).join("；")}`);
    lines.push("");
  }

  if (report.errors.length) {
    lines.push("## 其他错误");
    for (const error of report.errors) lines.push(`- ${error}`);
    lines.push("");
  }
  return lines.join("\n");
}

function buildPlainText(report) {
  const attention = report.sites.filter((item) => !item.ok || item.notes.length);
  const lines = [];
  lines.push(`Site Factory 周度体检（${report.date}）`);
  lines.push(`站点 ${report.sites.length} 个 · 需关注 ${attention.length} 个`);
  lines.push("");
  for (const site of report.sites) {
    if (!site.ok) {
      lines.push(`【${site.site}】体检失败：${site.error}`);
      continue;
    }
    const t = site.totals;
    const statusWord = site.notes.length ? "需关注" : (site.has_traffic ? "平稳" : "暂无搜索数据（新站正常）");
    lines.push(`【${site.site}】${statusWord}：点击 ${fmtNum(t.clicks)}（上周 ${fmtNum(t.clicks_previous)}，${fmtSigned(t.clicks_delta)}）；曝光 ${fmtNum(t.impressions)}（${fmtSigned(t.impressions_delta)}）`);
    for (const note of site.notes) lines.push(`  · ${note}`);
    if (site.pages_down.length) lines.push(`  · 下滑最多：${site.pages_down.slice(0, 3).map(moverText).join("；")}`);
    if (site.lost_queries.length) lines.push(`  · 丢失词：${site.lost_queries.slice(0, 3).map((item) => item.key).join("、")}`);
  }
  if (report.skipped_sites.length) lines.push(`已跳过：${report.skipped_sites.join("、")}`);
  if (report.run_url) lines.push(`运行记录：${report.run_url}`);
  lines.push("完整报告见仓库 state/seo_weekly_report.md");
  return lines.join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, ["json", "dry-run", "help"]);
  if (args.help) {
    console.log("用法: node scripts/seo_weekly_audit.mjs [--mcp-dir <dir>] [--days 7] [--dry-run] [--json]");
    return;
  }
  const mcpDir = path.resolve(args["mcp-dir"] || process.env.SEO_MCP_DIR || DEFAULT_MCP_DIR);
  const days = Math.min(90, Math.max(1, Number(args.days || 7) || 7));
  const skipSites = args["skip-sites"]
    ? String(args["skip-sites"]).split(",").map((item) => item.trim()).filter(Boolean)
    : (process.env.ALERT_SKIP_SITES
      ? process.env.ALERT_SKIP_SITES.split(",").map((item) => item.trim()).filter(Boolean)
      : DEFAULT_SKIP_SITES);
  const dryRun = Boolean(args["dry-run"]);
  const runUrl = process.env.GITHUB_RUN_URL
    || (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null);

  const generatedAt = new Date().toISOString();
  const report = {
    generated_at: generatedAt,
    date: isoDate(),
    days,
    run_url: runUrl,
    skipped_sites: skipSites,
    gsc_warning: null,
    sites: [],
    errors: [],
    delivery: { targets: [], delivered: [], errors: [], skipped: false },
  };

  let client;
  try {
    client = await connectMcp(mcpDir);
    const resolved = await resolveSites(client, skipSites);
    report.gsc_warning = resolved.gscWarning;
    if (!resolved.sites.length) {
      report.errors.push("没有可检查的站点（state/google_metrics.json 为空或站点均被跳过）");
    }
    for (const site of resolved.sites) {
      try {
        const digest = JSON.parse(await callToolText(client, "seo_digest", { siteUrl: site.property, days }));
        report.sites.push(buildSiteReport(site, digest));
      } catch (error) {
        report.sites.push({
          site: site.site,
          domain: site.domain,
          property: site.property,
          ok: false,
          error: String(error?.message || error).slice(0, 400),
          notes: [],
          has_traffic: false,
          pages_down: [],
          pages_up: [],
          queries_down: [],
          queries_up: [],
          lost_queries: [],
          new_queries: [],
          google_updates: [],
          totals: null,
          counts: null,
        });
        report.errors.push(`${site.site}: ${String(error?.message || error).slice(0, 300)}`);
      }
    }
  } finally {
    if (client) await client.close().catch(() => {});
  }

  const text = buildPlainText(report);
  const markdown = buildReportMarkdown(report);
  const attention = report.sites.filter((item) => !item.ok || item.notes.length);

  const targets = parseAlertTargets(process.env);
  report.delivery.targets = targets.map((item) => item.type);
  if (dryRun) {
    report.delivery.skipped = true;
  } else if (!targets.length) {
    report.delivery.skipped = true;
  } else {
    const alert = {
      message: text,
      severity: attention.length ? "warning" : "info",
      title: "Site Factory 周度体检",
      alerts: attention.map((item) => ({ site: item.site, notes: item.notes || [item.error] })),
      workflowStatus: null,
      runUrl,
      generatedAt,
    };
    for (const target of targets) {
      try {
        await sendToTarget({ target, alert });
        report.delivery.delivered.push(target.type);
      } catch (error) {
        report.delivery.errors.push(`${target.type}: ${error.message}`);
      }
    }
  }

  await writeJson(REPORT_JSON, report);
  await fs.writeFile(REPORT_MD, markdown + "\n", "utf8");

  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[weekly-audit] sites=${report.sites.length} attention=${attention.length} days=${days} targets=${report.delivery.targets.join(",") || "none"} delivered=${report.delivery.delivered.join(",") || "none"}`);
    for (const error of report.delivery.errors) console.error(`[weekly-audit] delivery error: ${error}`);
    console.log(text);
  }
  if (dryRun) console.log("[weekly-audit] dry-run: 未发送 Webhook");
}

main().catch((error) => {
  console.error(`[weekly-audit] fatal: ${error?.message || error}`);
  process.exitCode = 1;
});
