#!/usr/bin/env node
/**
 * 第二层：把「钉钉确认页里点过同意」的建议应用到站点源内容。
 *
 * 由 .github/workflows/apply-seo-reviews.yml 每小时（北京时间 09:00–23:00）调用：
 *   1. 从运营后台拉取 review 列表（管理员密钥）
 *   2. 取 decision=approve 且未应用的项 → 校验后写入 content/seo-overrides.yaml
 *   3. 把已处理项标记 applied（同意的应用、拒绝的关闭）
 *   4. 发钉钉消息告知「已按确认修改，下次每日发布上线」
 * 之后由 workflow 提交 commit，并触发 daily-publish 立即构建部署。
 *
 *   node scripts/seo_apply_reviews.mjs [--dry-run] [--json]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parseArgs, readJsonSafe, writeJson } from "./lib/site_factory_core.mjs";
import { validateProposal, mergeOverride, serializeOverridesYaml } from "./lib/seo_review_core.mjs";
import { parseAlertTargets, sendToTarget } from "./notify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(ROOT, "state");
const APPLIED_JSON = path.join(STATE, "seo_review_applied.json");
const OVERRIDES_PATH = path.join(ROOT, "content", "seo-overrides.yaml");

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

async function loadOverridesMap() {
  try {
    const doc = parseYaml(await fs.readFile(OVERRIDES_PATH, "utf8")) || {};
    const sites = doc.sites && typeof doc.sites === "object" ? doc.sites : {};
    const out = {};
    for (const [sid, list] of Object.entries(sites)) out[sid] = Array.isArray(list) ? list : [];
    return out;
  } catch {
    return {};
  }
}

async function opsFetch({ base, adminKey, path: apiPath, method = "GET", body = null }) {
  const response = await fetch(`${base.replace(/\/+$/, "")}${apiPath}`, {
    method,
    headers: {
      "x-admin-key": adminKey,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text().catch(() => "");
  if (!response.ok) throw new Error(`${method} ${apiPath} HTTP ${response.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, ["dry-run", "json", "help"]);
  if (args.help) {
    console.log("node scripts/seo_apply_reviews.mjs [--dry-run] [--json]");
    return;
  }
  const dryRun = Boolean(args["dry-run"]);
  const base = resolveOpsBase();
  const adminKey = String(process.env.OPS_ADMIN_KEY || "");
  const generatedAt = new Date().toISOString();
  const date = isoDate();
  const report = {
    generated_at: generatedAt,
    date,
    dry_run: dryRun,
    reviews: [],
    totals: { applied: 0, dismissed: 0, errors: 0 },
    delivery: { targets: [], delivered: [], errors: [], skipped: false },
    errors: [],
  };

  if (!adminKey || !base) {
    console.error("[apply-reviews] 缺少运营后台配置（state/infra.json 的 ops_base_url / OPS_BASE_URL 或 OPS_ADMIN_KEY），跳过");
    process.exitCode = 1;
    return;
  }

  let listing;
  try {
    listing = await opsFetch({ base, adminKey, path: "/api/reviews" });
  } catch (error) {
    console.error(`[apply-reviews] 读取确认列表失败: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const reviews = Array.isArray(listing?.reviews) ? listing.reviews : [];

  let overrides = await loadOverridesMap();
  let overridesDirty = false;
  const notifyLines = [];

  for (const review of reviews) {
    const items = Array.isArray(review.items) ? review.items : [];
    const approved = items.filter((it) => !it.applied && it.decision === "approve");
    const rejected = items.filter((it) => !it.applied && it.decision === "reject");
    if (!approved.length && !rejected.length) continue;

    const entry = {
      review_id: review.id,
      site: review.site,
      applied: [],
      dismissed: rejected.map((it) => ({ id: it.id, route: it.route })),
      skipped: [],
      errors: [],
    };
    const handledIds = [...rejected.map((it) => it.id)];

    for (const item of approved) {
      const proposed = item.proposed || {};
      const validation = validateProposal(
        { route: item.route, title: proposed.title, description: proposed.description, reason: item.reason },
        { routes: [], current: {}, lang: "" },
      );
      if (!validation.ok) {
        entry.skipped.push({ id: item.id, route: item.route, errors: validation.errors });
        report.totals.errors += 1;
        continue;
      }
      overrides = mergeOverride(overrides, {
        site: review.site,
        route: validation.value.route,
        title: validation.value.title || "",
        description: validation.value.description || "",
        source: `ai-review:approved:${item.id || review.id}`,
        date,
      });
      overridesDirty = true;
      handledIds.push(item.id);
      entry.applied.push({
        id: item.id,
        route: validation.value.route,
        title: validation.value.title || "",
        description: validation.value.description || "",
      });
      notifyLines.push(`${review.site} ${validation.value.route}${validation.value.title ? `\n   新标题：${validation.value.title}` : ""}`);
    }

    if (!dryRun && handledIds.length) {
      try {
        await opsFetch({
          base,
          adminKey,
          path: `/api/reviews/${encodeURIComponent(review.id)}/applied`,
          method: "POST",
          body: { applied: handledIds },
        });
      } catch (error) {
        entry.errors.push(`标记已处理失败: ${String(error?.message || error).slice(0, 200)}`);
        report.errors.push(`${review.id}: ${entry.errors[entry.errors.length - 1]}`);
      }
    }
    report.totals.applied += entry.applied.length;
    report.totals.dismissed += entry.dismissed.length;
    report.reviews.push(entry);
  }

  if (overridesDirty && !dryRun) {
    await fs.writeFile(OVERRIDES_PATH, serializeOverridesYaml(overrides), "utf8");
  }

  const targets = parseAlertTargets(process.env);
  report.delivery.targets = targets.map((t) => t.type);
  if (dryRun || !notifyLines.length) {
    report.delivery.skipped = true;
  } else if (!targets.length) {
    report.delivery.skipped = true;
    report.delivery.errors.push("未配置任何告警 Webhook，未发送确认结果");
  } else {
    const message = [
      "【Site Factory 已按你的确认修改】",
      `日期：${date}`,
      `共应用 ${report.totals.applied} 处标题/描述修改：`,
      ...notifyLines.slice(0, 12),
      "",
      "已写入站点内容源（content/seo-overrides.yaml），将自动构建并发布上线。",
    ].join("\n");
    for (const target of targets) {
      try {
        await sendToTarget({ target, alert: { message, title: "Site Factory 修改已应用", severity: "info", generatedAt } });
        report.delivery.delivered.push(target.type);
      } catch (error) {
        report.delivery.errors.push(`${target.type}: ${error.message}`);
      }
    }
  }

  if (report.reviews.length) await writeJson(APPLIED_JSON, report);

  console.log(
    `[apply-reviews] dry_run=${dryRun} reviews=${report.reviews.length} applied=${report.totals.applied} dismissed=${report.totals.dismissed} errors=${report.totals.errors} delivered=${report.delivery.delivered.join(",") || "none"}`,
  );
  for (const error of report.errors) console.error(`[apply-reviews] error: ${error}`);
  if (args.json || dryRun) console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(`[apply-reviews] fatal: ${error?.message || error}`);
  process.exitCode = 1;
});
