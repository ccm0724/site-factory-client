#!/usr/bin/env node
/**
 * ci_prepare.mjs — 客户站工作流的统一上下文准备（读 client.config.yaml + state/infra.json）
 *
 *   node scripts/ci_prepare.mjs --github-env     # 写入 $GITHUB_ENV，供后续步骤使用
 *   node scripts/ci_prepare.mjs --json           # 打印 JSON（调试/自检）
 *
 * 输出环境变量：
 *   SETUP_READY=1|0、SITE_ID、SITE_LANG、SITE_DOMAIN、PAGES_PROJECT、PAGES_URL、CLIENT_BRAND
 *   OPS_BASE_URL / OPS_LEAD_URL / OPS_METRICS_URL（若 state/infra.json 存在）
 *   GA4_SITES_JSON（若 client.config.yaml 配了 GA4）
 *   ALERT_SKIP_SITES=""（客户模板不跳过任何站）
 *   INDEXNOW_KEY_FILE（当环境变量 INDEXNOW_KEY 合法时写出 key 文件）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readYamlFile(file) {
  try {
    return parseYaml(fs.readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

export function computeContext(root = DEFAULT_ROOT, env = process.env) {
  const cfg = readYamlFile(path.join(root, "client.config.yaml"));
  const site = cfg.site || {};
  const infra = readJson(path.join(root, "state", "infra.json"));
  const setup = readJson(path.join(root, "state", "setup_complete.json"));
  const siteId = String(site.id || "").trim();
  const project = String(site.project || "").trim();
  const domain = String(site.domain || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase()
    || (project ? `${project}.pages.dev` : "");
  const lang = String(site.lang || "").trim();
  const setupReady = Boolean(setup && setup.site === siteId && siteId && fs.existsSync(path.join(root, "sites", siteId, "index.html")));

  const opsBase = String(infra?.ops_base_url || "").trim().replace(/\/+$/, "");
  const ga4 = cfg.ga4 || {};
  const ga4Sites = {};
  if (ga4.measurement_id || ga4.property_id) {
    ga4Sites[siteId] = {
      ...(ga4.property_id ? { propertyId: String(ga4.property_id).trim() } : {}),
      ...(ga4.measurement_id ? { measurementId: String(ga4.measurement_id).trim() } : {}),
    };
  }

  // optional IndexNow key file (public verification key, written per domain root)
  let indexnowKeyFile = "";
  const indexKey = String(env.INDEXNOW_KEY || "").trim();
  if (setupReady && siteId && /^[A-Za-z0-9]{16,128}$/.test(indexKey)) {
    const keyPath = path.join(root, "sites", siteId, `${indexKey}.txt`);
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, `${indexKey}\n`, "utf8");
    indexnowKeyFile = `sites/${siteId}/${indexKey}.txt`;
  }

  return {
    setup_ready: setupReady ? "1" : "0",
    site_id: siteId,
    site_lang: lang,
    site_domain: domain,
    pages_project: project,
    pages_url: project ? `https://${project}.pages.dev` : "",
    client_brand: String(site.brand || "").trim(),
    ga4_sites_json: Object.keys(ga4Sites).length ? JSON.stringify(ga4Sites) : "",
    ops_base_url: opsBase,
    ops_lead_url: opsBase ? `${opsBase}/lead` : "",
    ops_metrics_url: opsBase ? `${opsBase}/api/metrics` : "",
    alert_skip_sites: "",
    indexnow_key_file: indexnowKeyFile,
  };
}

function main() {
  const args = process.argv.slice(2);
  const root = args.includes("--root") ? path.resolve(args[args.indexOf("--root") + 1]) : DEFAULT_ROOT;
  const ctx = computeContext(root, process.env);
  if (args.includes("--json")) {
    console.log(JSON.stringify(ctx, null, 2));
    return;
  }
  if (args.includes("--github-env")) {
    const map = {
      SETUP_READY: ctx.setup_ready,
      SITE_ID: ctx.site_id,
      SITE_LANG: ctx.site_lang,
      SITE_DOMAIN: ctx.site_domain,
      PAGES_PROJECT: ctx.pages_project,
      PAGES_URL: ctx.pages_url,
      CLIENT_BRAND: ctx.client_brand,
      GA4_SITES_JSON: ctx.ga4_sites_json,
      OPS_BASE_URL: ctx.ops_base_url,
      OPS_LEAD_URL: ctx.ops_lead_url,
      OPS_METRICS_URL: ctx.ops_metrics_url,
      ALERT_SKIP_SITES: ctx.alert_skip_sites,
      INDEXNOW_KEY_FILE: ctx.indexnow_key_file,
    };
    const fsSync = fs;
    try {
      const envFile = process.env.GITHUB_ENV;
      if (envFile) {
        const lines = Object.entries(map)
          .filter(([, value]) => value !== undefined && value !== null && String(value).indexOf("\n") === -1)
          .map(([key, value]) => `${key}=${value}`);
        fsSync.appendFileSync(envFile, `${lines.join("\n")}\n`, "utf8");
      }
      const outFile = process.env.GITHUB_OUTPUT;
      if (outFile) {
        fsSync.appendFileSync(outFile, `setup_ready=${ctx.setup_ready}\n`, "utf8");
      }
    } catch (error) {
      console.error(`[ci_prepare] 写入 GITHUB_ENV 失败: ${error.message}`);
      process.exitCode = 1;
      return;
    }
  }
  console.log(`[ci_prepare] ready=${ctx.setup_ready} site=${ctx.site_id || "-"} domain=${ctx.site_domain || "-"} ops=${ctx.ops_base_url || "-"}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
