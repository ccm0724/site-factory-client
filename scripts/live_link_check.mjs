#!/usr/bin/env node
/**
 * live_link_check.mjs — 上线后真实断链检查（linkinator，MIT）
 *
 * 为什么需要：09_visibility_audit 只校验本地 dist 里的站内引用；域名绑定、重定向、
 * Cloudflare Pages 大小写/尾斜杠等只有部署后才能暴露。本脚本在部署后用
 * linkinator（https://github.com/JustinBeckwith/linkinator，MIT）递归抓真实站点，
 * 只检查同域站内链接，结果写 state/live_links.json，断链时可推告警。
 *
 *   node scripts/live_link_check.mjs [--url https://site.example/] [--out state/live_links.json]
 *                                    [--notify] [--json] [--timeout 15000] [--concurrency 8]
 *
 * 默认取地址顺序：--url → LIVE_LINK_BASE → PAGES_URL → https://SITE_DOMAIN。
 * 会自动用 npx 拉取固定版本 linkinator（首次约几秒）；--notify 时用现有
 * notify.mjs 的 Webhook 配置推送断链摘要。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs, writeJson } from "./lib/site_factory_core.mjs";
import { parseAlertTargets, sendToTarget } from "./notify.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const LINKINATOR_SPEC = "linkinator@6.1.4";

export function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 规范化站点地址：带 scheme、保留路径、根路径补尾斜杠。 */
export function normalizeBaseUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    const pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    return `${url.protocol}//${url.host}${pathname}${url.search}`;
  } catch {
    return "";
  }
}

/** 地址来源顺序：--url → LIVE_LINK_BASE → PAGES_URL → https://SITE_DOMAIN。 */
export function resolveBaseUrl(args = {}, env = process.env) {
  const candidates = [
    args.url,
    env.LIVE_LINK_BASE,
    env.PAGES_URL,
    env.SITE_DOMAIN ? `https://${env.SITE_DOMAIN}` : "",
  ];
  for (const item of candidates) {
    const normalized = normalizeBaseUrl(item);
    if (normalized) return normalized;
  }
  return "";
}

/**
 * 构造 linkinator 参数：只抓同 host 的站内链接（外链、mailto 等一律跳过，
 * 避免第三方 403/超时误报）；5xx 与限流自动重试。
 */
export function buildLinkinatorArgs(baseUrl, {
  packageSpec = LINKINATOR_SPEC,
  timeoutMs = 15000,
  concurrency = 8,
  retryErrors = 2,
} = {}) {
  const url = new URL(baseUrl);
  const skip = `^(?!https?://${escapeRegExp(url.host)}(?:/|$))`;
  return [
    "--yes", packageSpec,
    baseUrl,
    "--recurse",
    "--format", "json",
    "--concurrency", String(concurrency),
    "--timeout", String(timeoutMs),
    "--retry-errors",
    "--retry-errors-count", String(retryErrors),
    "--skip", skip,
  ];
}

/** 解析 linkinator 的 JSON 输出（容忍 npm 提示混入前后）。 */
export function parseLinkinatorOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) throw new Error("linkinator 没有输出");
  try {
    const data = JSON.parse(text);
    if (data && Array.isArray(data.links)) return data;
  } catch {
    // fall through to brace slicing
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const data = JSON.parse(text.slice(start, end + 1));
    if (data && Array.isArray(data.links)) return data;
  }
  throw new Error("linkinator 输出不是合法 JSON");
}

function sameHost(url, host) {
  try {
    return new URL(url).host === host;
  } catch {
    return false;
  }
}

/** 把原始结果整理成报告；只统计同 host 的站内链接。 */
export function summarizeLinkReport(report, baseUrl) {
  const host = new URL(baseUrl).host;
  const links = (report?.links || []).filter((item) => sameHost(item?.url, host));
  const broken = links
    .filter((item) => String(item?.state || "").toUpperCase() !== "OK")
    .map((item) => ({
      url: item.url,
      status: item.status ?? null,
      state: item.state || "BROKEN",
      parent: item.parent || "",
      ...(Array.isArray(item.failureDetails) && item.failureDetails.length
        ? { detail: item.failureDetails.map((d) => String(d?.message || d)).slice(0, 2).join("; ").slice(0, 200) }
        : {}),
    }));
  return {
    base_url: baseUrl,
    checked: links.length,
    broken_count: broken.length,
    broken: broken.slice(0, 100),
    passed: broken.length === 0,
    linkinator_passed: Boolean(report?.passed ?? broken.length === 0),
  };
}

function quoteWin(arg) {
  const value = String(arg);
  return /[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** 调 npx linkinator；返回 { report, error, stderr }。不直接退出进程，方便测试与复用。 */
export function runLinkinator(baseUrl, {
  packageSpec = LINKINATOR_SPEC,
  timeoutMs = 15000,
  concurrency = 8,
  retryErrors = 2,
  spawnTimeoutMs = 300000,
  spawnImpl = spawnSync,
  env = process.env,
} = {}) {
  const args = buildLinkinatorArgs(baseUrl, { packageSpec, timeoutMs, concurrency, retryErrors });
  const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: spawnTimeoutMs, env };
  let result;
  if (process.platform === "win32") {
    const line = ["npx.cmd", ...args.map(quoteWin)].join(" ");
    result = spawnImpl(line, { ...options, shell: true, windowsHide: true });
  } else {
    result = spawnImpl("npx", args, options);
  }
  const stderrTail = String(result?.stderr || "").trim().split(/\r?\n/).slice(-4).join(" | ").slice(0, 400);
  try {
    return { report: parseLinkinatorOutput(result?.stdout), error: "", stderr: stderrTail };
  } catch (error) {
    const hint = result?.error ? String(result.error.message || result.error) : `exit=${result?.status ?? "?"}`;
    return { report: null, error: `${error.message}（${hint}）`, stderr: stderrTail };
  }
}

export function formatBrokenMessage(summary, site = "") {
  const lines = [
    "Site Factory 上线后断链检查",
    ...(site ? [`站点: ${site}`] : []),
    `页面: ${summary.base_url}`,
    `检查站内链接 ${summary.checked} 个，发现 ${summary.broken_count} 个失效链接`,
  ];
  for (const item of summary.broken.slice(0, 8)) {
    lines.push(`- [${item.status ?? item.state}] ${item.url}${item.parent ? `（来自 ${item.parent}）` : ""}`);
  }
  if (summary.broken_count > 8) lines.push(`… 其余 ${summary.broken_count - 8} 个见 state/live_links.json`);
  return lines.join("\n");
}

export async function sendBrokenAlerts(summary, env = process.env) {
  const targets = parseAlertTargets(env);
  const delivered = [];
  const errors = [];
  if (!targets.length) return { delivered, errors };
  const message = formatBrokenMessage(summary, env.SITE_ID || "");
  const alert = {
    severity: "warning",
    site: env.SITE_ID || "",
    title: "上线后发现失效链接",
    detail: `${summary.broken_count} 个失效链接`,
    message,
  };
  for (const target of targets) {
    try {
      await sendToTarget({ target, alert });
      delivered.push(target.type);
    } catch (error) {
      errors.push(`${target.type}: ${String(error?.message || error).slice(0, 120)}`);
    }
  }
  return { delivered, errors };
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, ["notify", "json", "dry-run"]);
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  const baseUrl = resolveBaseUrl(args, process.env);
  if (!baseUrl) {
    console.error("[live_link_check] 缺少站点地址：传 --url 或设置 LIVE_LINK_BASE / PAGES_URL / SITE_DOMAIN");
    process.exitCode = 2;
    return;
  }
  const outFile = args.out ? path.resolve(args.out) : path.join(root, "state", "live_links.json");
  const timeoutMs = Number.parseInt(args.timeout, 10) > 0 ? Number.parseInt(args.timeout, 10) : 15000;
  const concurrency = Number.parseInt(args.concurrency, 10) > 0 ? Number.parseInt(args.concurrency, 10) : 8;

  console.log(`[live_link_check] 检查 ${baseUrl}（linkinator ${LINKINATOR_SPEC}，仅同域站内链接）…`);
  const started = Date.now();
  const { report, error, stderr } = runLinkinator(baseUrl, { timeoutMs, concurrency });
  if (!report) {
    const failed = {
      generated_at: new Date().toISOString(),
      site: process.env.SITE_ID || "",
      base_url: baseUrl,
      passed: null,
      error: error || "linkinator 执行失败",
      stderr: stderr || "",
      checked: 0,
      broken_count: 0,
      broken: [],
    };
    if (!args["dry-run"]) await writeJson(outFile, failed);
    if (args.json) console.log(JSON.stringify(failed, null, 2));
    else console.error(`[live_link_check] 执行失败：${failed.error}${stderr ? `（${stderr}）` : ""}`);
    process.exitCode = 2;
    return;
  }

  const summary = {
    generated_at: new Date().toISOString(),
    site: process.env.SITE_ID || "",
    elapsed_ms: Date.now() - started,
    ...summarizeLinkReport(report, baseUrl),
  };
  if (!args["dry-run"]) await writeJson(outFile, summary);

  if (summary.broken_count && args.notify) {
    const result = await sendBrokenAlerts(summary, process.env);
    if (result.delivered.length) console.log(`[live_link_check] 已推送告警：${result.delivered.join(", ")}`);
    if (result.errors.length) console.error(`[live_link_check] 告警推送失败：${result.errors.join("；")}`);
  }

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`[live_link_check] 站内链接 ${summary.checked} 个，失效 ${summary.broken_count} 个（${summary.elapsed_ms} ms）`);
    for (const item of summary.broken.slice(0, 20)) {
      console.log(`  ✗ [${item.status ?? item.state}] ${item.url}${item.parent ? ` ← ${item.parent}` : ""}`);
    }
  }
  process.exitCode = summary.broken_count ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[live_link_check] fatal: ${error?.message || error}`);
    process.exitCode = 2;
  });
}
