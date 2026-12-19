#!/usr/bin/env node
/**
 * Alert notifier — evaluates local state snapshots and pushes alerts to webhooks.
 *
 *   node scripts/notify.mjs [--root <dir>] [--json] [--dry-run] [--force]
 *                           [--test] [--workflow-status success|failure] [--run-url <url>]
 *                           [--cooldown-hours 12] [--skip-sites <site-id>]
 *
 * Webhook targets (any subset; configure as GitHub Secrets):
 *   ALERT_WEBHOOK_URL           generic JSON  {source,severity,title,message,alerts,run_url,generated_at}
 *   FEISHU_WEBHOOK_URL          飞书自定义机器人
 *   WECHAT_WORK_WEBHOOK_URL     企业微信群机器人
 *   DINGTALK_WEBHOOK_URL        钉钉自定义机器人
 *   SLACK_WEBHOOK_URL           Slack Incoming Webhook
 *   DISCORD_WEBHOOK_URL         Discord Webhook
 *   ALERT_WEBHOOKS              JSON array [{"type":"feishu|wecom|dingtalk|slack|discord|generic","url":"..."}]
 *
 * Dedupe: state/alerts.json keeps a cooldown per alert key (default 12h) so the daily run
 * does not spam the same warning. Use --force to bypass, --test to send a probe message.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseArgs,
  readJsonSafe,
  writeJson,
  planForSite,
} from "./lib/site_factory_core.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const DEFAULT_COOLDOWN_HOURS = 12;
export const DEFAULT_SKIP_SITES = [];
export const ALERT_TYPES = ["feishu", "wecom", "dingtalk", "slack", "discord", "generic"];

const ENV_TARGETS = [
  ["FEISHU_WEBHOOK_URL", "feishu"],
  ["WECHAT_WORK_WEBHOOK_URL", "wecom"],
  ["DINGTALK_WEBHOOK_URL", "dingtalk"],
  ["SLACK_WEBHOOK_URL", "slack"],
  ["DISCORD_WEBHOOK_URL", "discord"],
  ["ALERT_WEBHOOK_URL", "generic"],
];

export function parseAlertTargets(env = process.env) {
  const targets = [];
  for (const [name, type] of ENV_TARGETS) {
    const url = String(env[name] || "").trim();
    if (url) targets.push({ type, url, name });
  }
  const rawList = String(env.ALERT_WEBHOOKS || "").trim();
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const type = String(item?.type || "generic").toLowerCase();
          const url = String(item?.url || "").trim();
          if (url && ALERT_TYPES.includes(type)) targets.push({ type, url, name: "ALERT_WEBHOOKS" });
        }
      }
    } catch {
      // malformed ALERT_WEBHOOKS is ignored; individual env targets still work
    }
  }
  // de-dupe by type+url
  const seen = new Set();
  return targets.filter((item) => {
    const key = `${item.type}|${item.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function formatAlertLine(alert) {
  const scope = alert.site ? `[${alert.site}]` : "[network]";
  return `- [${alert.severity.toUpperCase()}] ${scope} ${alert.title}: ${alert.detail}`;
}

export function formatMessage({ alerts, workflowStatus, runUrl, generatedAt }) {
  const header = workflowStatus === "failure"
    ? "Site Factory 告警：发布工作流失败"
    : `Site Factory 检测到 ${alerts.length} 条告警`;
  const lines = [header, `时间: ${generatedAt}`];
  for (const alert of alerts) {
    lines.push(formatAlertLine(alert));
    if (alert.remediation) lines.push(`  修复: ${alert.remediation}`);
  }
  if (runUrl) lines.push(`运行记录: ${runUrl}`);
  return lines.join("\n");
}

export function buildPayload(type, alert) {
  const message = alert.message || formatMessage(alert);
  switch (type) {
    case "feishu":
      return { msg_type: "text", content: { text: message } };
    case "wecom":
      return { msgtype: "text", text: { content: message } };
    case "dingtalk":
      return { msgtype: "text", text: { content: message } };
    case "slack":
      return { text: message };
    case "discord":
      return { content: message.slice(0, 1900) };
    default:
      return {
        source: "site-factory",
        severity: alert.severity || "warning",
        title: alert.title || "Site Factory alert",
        message,
        alerts: alert.alerts || [],
        workflow_status: alert.workflowStatus || null,
        run_url: alert.runUrl || null,
        generated_at: alert.generatedAt || new Date().toISOString(),
      };
  }
}

function siteSkipped(site, skipSites) {
  return Boolean(site && skipSites.includes(site));
}

export async function collectAlerts({
  root,
  now = new Date(),
  workflowStatus = null,
  runUrl = null,
  skipSites = DEFAULT_SKIP_SITES,
} = {}) {
  const stateDir = path.join(root, "state");
  const alerts = [];
  const add = (severity, code, site, title, detail, remediation = "") => {
    alerts.push({ key: `${code}:${site || "network"}`, severity, code, site: site || null, title, detail, remediation });
  };

  if (workflowStatus === "failure") {
    add("critical", "workflow_failed", null, "每日发布工作流失败",
      "GitHub Actions daily-publish 以失败结束，站点未更新或指标未推送",
      "打开运行记录查看失败步骤；修复后重新运行 daily-publish");
  }

  const build = await readJsonSafe(path.join(stateDir, "build_report.json"));
  if (build && Array.isArray(build.failures) && build.failures.length) {
    const relevant = build.failures.filter((line) => !skipSites.some((site) => String(line).startsWith(`${site}:`)));
    if (relevant.length) {
      add("critical", "build_failed", null, "静态构建存在失败项",
        relevant.slice(0, 5).join("; "), "运行 python run_pipeline.py 查看并修复构建失败");
    }
  }

  const monitor = await readJsonSafe(path.join(stateDir, "monitor_latest.json"));
  for (const entry of monitor?.sites || []) {
    if (siteSkipped(entry.site, skipSites)) continue;
    if (entry.mode === "LIVE" && entry.ok === false) {
      add("critical", "monitor_down", entry.site, "线上拨测失败",
        `${entry.routes_passed ?? "?"}/${entry.routes_total ?? "?"} 路由通过`,
        "检查 Cloudflare Pages / Vercel 部署、域名 DNS 与 canonical");
    }
  }

  const visibility = await readJsonSafe(path.join(stateDir, "visibility_report.json"));
  if (visibility) {
    const threshold = Number(visibility.threshold || 90);
    for (const entry of visibility.sites || []) {
      if (siteSkipped(entry.site, skipSites)) continue;
      if (typeof entry.score === "number" && entry.score < threshold) {
        add("warning", "visibility_below_threshold", entry.site, "可见性审计低于阈值",
          `得分 ${entry.score} < 阈值 ${threshold}`,
          "运行 09_visibility_audit.py 并修复 FAIL 检查项");
      }
    }
  }

  const metrics = await readJsonSafe(path.join(stateDir, "google_metrics.json"));
  for (const entry of metrics?.sites || []) {
    if (siteSkipped(entry.site, skipSites)) continue;
    const google = entry.google?.status || "";
    const indexing = entry.indexing?.status || "";
    if (google === "ACCESS_DENIED" || indexing === "ACCESS_DENIED") {
      add("warning", "gsc_access_denied", entry.site, "Search Console 无权限",
        `google=${google || "?"} indexing=${indexing || "?"}`,
        "在 Search Console 属性中把服务账号加为 Owner，然后重跑 daily workflow");
    } else if (["ERROR", "AUTH_ERROR", "QUOTA_EXCEEDED"].includes(google)) {
      add("warning", "gsc_error", entry.site, "Search Console 读取失败",
        `google=${google}${entry.google?.message ? `: ${entry.google.message}` : ""}`,
        "检查 GSC_SERVICE_ACCOUNT_JSON 密钥与 API 配额");
    }
    const traffic = entry.traffic?.status || "";
    if (traffic && traffic !== "CONNECTED" && traffic !== "SEARCH_CONSOLE_CLICKS"
      && !["NOT_CONFIGURED", "NOT_CONNECTED"].includes(traffic)) {
      add("warning", "ga4_error", entry.site, "GA4 数据读取失败",
        `traffic=${traffic}${entry.traffic?.message ? `: ${entry.traffic.message}` : ""}`,
        "检查 GA4_SITES_JSON 的 propertyId / measurementId 与服务账号 Viewer 权限");
    }
  }

  // traffic drop vs previous day (only when there is a meaningful baseline)
  const metricsReport = await readJsonSafe(path.join(stateDir, "metrics_report.json"));
  const history = Array.isArray(metricsReport?.history) ? metricsReport.history : [];
  if (history.length >= 2) {
    const prev = history[history.length - 2];
    const current = history[history.length - 1];
    const prevBySite = new Map((prev.sites || []).map((item) => [item.site, item]));
    for (const item of current.sites || []) {
      if (siteSkipped(item.site, skipSites)) continue;
      const before = prevBySite.get(item.site);
      if (!before) continue;
      const beforeSessions = Number(before.traffic_sessions);
      const nowSessions = Number(item.traffic_sessions);
      if (Number.isFinite(beforeSessions) && beforeSessions >= 20 && Number.isFinite(nowSessions)
        && nowSessions < beforeSessions * 0.5) {
        add("warning", "traffic_drop", item.site, "访问量环比大幅下降",
          `${beforeSessions} → ${nowSessions} sessions（< 50%）`,
          "检查是否有发布失误、GA4 埋点丢失或人工测试流量结束");
      }
    }
  }

  // onboarding pending confirmations / blocked stages
  const onboarding = await readJsonSafe(path.join(root, "state/onboarding.json"));
  if (onboarding?.sites) {
    for (const [site, siteState] of Object.entries(onboarding.sites)) {
      if (siteSkipped(site, skipSites)) continue;
      let plan;
      try {
        plan = planForSite(siteState);
      } catch {
        plan = null;
      }
      if (!plan || plan.ready) continue;
      const needConfirm = (plan.stages || []).filter((stage) => stage.status === "NEED_CONFIRM");
      const blocked = (plan.stages || []).filter((stage) => stage.status === "BLOCKED");
      if (needConfirm.length) {
        add("info", "onboarding_confirm", site, "上线流程有待确认项",
          needConfirm.map((stage) => `${stage.id}(${stage.confirm_id || "confirm"})`).join(", "),
          "完成页面操作后运行 node scripts/site_factory.mjs confirm/resume");
      }
      if (blocked.length) {
        add("warning", "onboarding_blocked", site, "上线流程被阻塞",
          blocked.map((stage) => `${stage.id}: ${stage.detail || ""}`).join("; "),
          "按 plan 的修复建议处理后运行 resume");
      }
    }
  }

  return alerts;
}

export async function loadAlertState(root) {
  const data = await readJsonSafe(path.join(root, "state/alerts.json"));
  if (data && typeof data === "object" && data.sent) return data;
  return { version: 1, sent: {} };
}

export function filterFresh(alerts, alertState, { now = new Date(), cooldownHours = DEFAULT_COOLDOWN_HOURS, force = false } = {}) {
  const cooldownMs = cooldownHours * 3600 * 1000;
  const fresh = [];
  const skipped = [];
  for (const alert of alerts) {
    const last = alertState?.sent?.[alert.key];
    const lastMs = last ? Date.parse(last.at) : NaN;
    if (!force && Number.isFinite(lastMs) && now.getTime() - lastMs < cooldownMs) {
      skipped.push({ ...alert, last_sent_at: last.at });
    } else {
      fresh.push(alert);
    }
  }
  return { fresh, skipped };
}

export async function sendToTarget({ target, alert, fetchImpl = fetch }) {
  const payload = buildPayload(target.type, alert);
  const response = await fetchImpl(target.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`${target.type} HTTP ${response.status}`);
  // Feishu/WeCom/DingTalk may return HTTP 200 with a non-zero errcode in JSON
  try {
    const json = await response.json();
    const errcode = json?.errcode ?? json?.code;
    if (typeof errcode === "number" && errcode !== 0) {
      throw new Error(`${target.type} errcode=${errcode} ${json?.errmsg || json?.msg || ""}`.trim());
    }
  } catch (error) {
    if (String(error?.message || "").includes("errcode=")) throw error;
  }
  return { ok: true, type: target.type };
}

export async function notify({
  root = DEFAULT_ROOT,
  env = process.env,
  now = new Date(),
  workflowStatus = null,
  runUrl = null,
  skipSites = DEFAULT_SKIP_SITES,
  cooldownHours = DEFAULT_COOLDOWN_HOURS,
  dryRun = false,
  force = false,
  test = false,
  fetchImpl = fetch,
} = {}) {
  const targets = parseAlertTargets(env);
  const generatedAt = now.toISOString();
  let alerts;
  if (test) {
    alerts = [{
      key: "test:probe",
      severity: "info",
      code: "test_probe",
      site: null,
      title: "告警通道连通性测试",
      detail: "这是一条测试消息，说明 Site Factory 告警 Webhook 配置成功。",
      remediation: "",
    }];
  } else {
    alerts = await collectAlerts({ root, now, workflowStatus, runUrl, skipSites });
  }

  const alertState = await loadAlertState(root);
  const { fresh, skipped } = test
    ? { fresh: alerts, skipped: [] }
    : filterFresh(alerts, alertState, { now, cooldownHours, force });

  const result = {
    ok: true,
    generated_at: generatedAt,
    workflow_status: workflowStatus,
    targets: targets.map((item) => item.type),
    total_alerts: alerts.length,
    fresh_alerts: fresh.length,
    skipped_recent: skipped.map((item) => item.key),
    delivered: [],
    errors: [],
    dry_run: dryRun,
  };

  if (!fresh.length) return result;

  if (!targets.length) {
    if (test) {
      result.ok = false;
      result.errors.push("未配置任何告警 Webhook（FEISHU_WEBHOOK_URL / WECHAT_WORK_WEBHOOK_URL / DINGTALK_WEBHOOK_URL / SLACK_WEBHOOK_URL / DISCORD_WEBHOOK_URL / ALERT_WEBHOOK_URL）");
    }
    return result;
  }

  const message = formatMessage({ alerts: fresh, workflowStatus, runUrl, generatedAt });
  const alertPayload = {
    message,
    alerts: fresh,
    severity: fresh.some((item) => item.severity === "critical") ? "critical" : "warning",
    workflowStatus,
    runUrl,
    generatedAt,
  };

  if (dryRun) {
    result.preview = { message, payloads: targets.map((target) => ({ type: target.type, payload: buildPayload(target.type, alertPayload) })) };
    return result;
  }

  let anySuccess = false;
  for (const target of targets) {
    try {
      await sendToTarget({ target, alert: alertPayload, fetchImpl });
      anySuccess = true;
      result.delivered.push(target.type);
    } catch (error) {
      result.errors.push(`${target.type}: ${error.message}`);
    }
  }

  if (anySuccess) {
    for (const alert of fresh) {
      alertState.sent[alert.key] = { at: generatedAt, severity: alert.severity, title: alert.title, site: alert.site };
    }
    // prune entries older than 30 days to keep state small
    const cutoff = now.getTime() - 30 * 86400 * 1000;
    for (const [key, item] of Object.entries(alertState.sent)) {
      if (!item?.at || Date.parse(item.at) < cutoff) delete alertState.sent[key];
    }
    alertState.updated_at = generatedAt;
    await writeJson(path.join(root, "state/alerts.json"), alertState);
  } else {
    result.ok = false;
  }
  return result;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = parseArgs(rawArgs, ["json", "dry-run", "force", "test", "help"]);
  if (args.help) {
    console.log("用法: node scripts/notify.mjs [--root <dir>] [--json] [--dry-run] [--force] [--test] [--workflow-status success|failure] [--run-url <url>] [--cooldown-hours 12] [--skip-sites <site-id>]");
    return;
  }
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  const skipSites = args["skip-sites"]
    ? String(args["skip-sites"]).split(",").map((item) => item.trim()).filter(Boolean)
    : (process.env.ALERT_SKIP_SITES
      ? process.env.ALERT_SKIP_SITES.split(",").map((item) => item.trim()).filter(Boolean)
      : DEFAULT_SKIP_SITES);
  const cooldownHours = args["cooldown-hours"] !== undefined
    ? Number(args["cooldown-hours"])
    : DEFAULT_COOLDOWN_HOURS;

  const result = await notify({
    root,
    now: new Date(),
    workflowStatus: args["workflow-status"] || null,
    runUrl: args["run-url"] || null,
    skipSites,
    cooldownHours,
    dryRun: Boolean(args["dry-run"]),
    force: Boolean(args["force"]),
    test: Boolean(args.test),
  });

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[notify] targets=${result.targets.join(",") || "none"} alerts=${result.total_alerts} fresh=${result.fresh_alerts} delivered=${result.delivered.join(",") || "none"}`);
    if (result.skipped_recent.length) console.log(`[notify] cooldown skipped: ${result.skipped_recent.join(", ")}`);
    for (const error of result.errors) console.error(`[notify] error: ${error}`);
    if (result.preview) console.log(result.preview.message);
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[notify] fatal: ${error.message}`);
    process.exitCode = 1;
  });
}
