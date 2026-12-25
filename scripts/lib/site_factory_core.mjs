/**
 * site-factory onboarding core (state machine, verification, config helpers).
 * Pure-ish functions with injectable root/fetch so they can be unit tested offline.
 */
import fs from "node:fs/promises";
import path from "node:path";

export const DEFAULT_SERVICE_ACCOUNT =
  "site-factory-metrics-reader@site-factory-metrics.iam.gserviceaccount.com";
export const STATE_REL_PATH = "state/onboarding.json";
export const STAGE_ORDER = ["site_config", "deploy", "gsc_owner", "ga4", "metrics", "verify"];

const STAGE_META = {
  site_config: { title: "站点配置注册", confirm_id: null },
  deploy: { title: "构建并部署上线", confirm_id: null },
  gsc_owner: { title: "Search Console 添加服务账号 Owner", confirm_id: "gsc_owner" },
  ga4: { title: "GA4 媒体资源与埋点配置", confirm_id: null },
  metrics: { title: "GSC / GA4 指标全部 CONNECTED", confirm_id: null },
  verify: { title: "线上与本地资产验收", confirm_id: null },
};

export function nowIso() {
  return new Date().toISOString();
}

export function normalizeDomain(value) {
  return String(value || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

export function normalizeSiteUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, "") + "/";
  return `https://${normalizeDomain(raw)}/`;
}

export function validateSiteId(site) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(site || ""));
}

export function siteEnvSuffix(site) {
  return String(site).toUpperCase().replace(/-/g, "_");
}

export async function readJsonSafe(filePath) {
  try {
    const text = await fs.readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

export function parseArgs(argv, booleanFlags = []) {
  const booleans = new Set(booleanFlags);
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (!part.startsWith("--")) {
      args._.push(part);
      continue;
    }
    const key = part.slice(2);
    if (booleans.has(key)) {
      args[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`缺少参数值: --${key}`);
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function statePath(root) {
  return path.join(root, STATE_REL_PATH);
}

export async function loadState(root) {
  const state = await readJsonSafe(statePath(root));
  if (state && typeof state === "object" && state.sites) return state;
  return { version: 1, updated_at: null, sites: {} };
}

export function hasSiteInConfig(configText, site) {
  const escaped = String(site).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*-\\s*id:\\s*["']?${escaped}["']?\\s*$`, "m").test(configText || "");
}

export function configSnippet(site, { name, lang, domain, template, timezone, sourceSite, topicClusters }) {
  const clusters = topicClusters && topicClusters.length ? topicClusters : ["核心产品选型指南", "行业应用案例"];
  return [
    `  - id: ${site}`,
    `    name: "${(name || site).replace(/"/g, '\\"')}"`,
    `    lang: ${lang || "es-MX"}`,
    `    domain: ${normalizeDomain(domain)}`,
    `    template: ${template || "template-a-water"}`,
    `    timezone: ${timezone || "Asia/Shanghai"}`,
    `    publish_window: "09:00-11:00"`,
    `    trust_mode: preview`,
    `    topic_clusters:`,
    ...clusters.map((item) => `      - "${String(item).replace(/"/g, '\\"')}"`),
    `    source_site: "${sourceSite || `../../../sample-site/${site}`}"`,
    "",
  ].join("\n");
}

export async function registerSiteConfig(root, site, options) {
  const configPath = path.join(root, "sites.config.yaml");
  let text;
  try {
    text = await fs.readFile(configPath, "utf8");
  } catch {
    throw new Error(`找不到 ${configPath}`);
  }
  if (hasSiteInConfig(text, site)) return { updated: false, configPath };
  if (!/^sites:\s*$/m.test(text)) throw new Error("sites.config.yaml 缺少 sites: 顶层键");
  const snippet = configSnippet(site, options);
  const next = text.replace(/\s*$/, "\n\n") + snippet + "\n";
  await fs.writeFile(configPath, next, "utf8");
  return { updated: true, configPath };
}

export async function initOnboarding({
  root,
  site,
  domain,
  lang = "es-MX",
  name,
  timezone = "Asia/Shanghai",
  currency = "CNY",
  template,
  sourceSite,
  topicClusters,
  materials,
  liveUrl,
  githubRepo,
  serviceAccount = DEFAULT_SERVICE_ACCOUNT,
  writeConfig = false,
  offline = true,
  env = process.env,
}) {
  if (!validateSiteId(site)) throw new Error(`site 只能包含小写字母/数字/连字符: ${site}`);
  const normalizedDomain = normalizeDomain(domain);
  if (!normalizedDomain) throw new Error("缺少 --domain");
  if (writeConfig) {
    if (!template) throw new Error("--write-config 需要同时提供 --template");
    await registerSiteConfig(root, site, {
      name,
      lang,
      domain: normalizedDomain,
      template,
      timezone,
      sourceSite,
      topicClusters: topicClusters ? topicClusters.split(",").map((s) => s.trim()).filter(Boolean) : null,
    });
  }
  const state = await loadState(root);
  const previous = state.sites[site] || {};
  const siteState = {
    ...previous,
    site,
    name: name || previous.name || site,
    domain: normalizedDomain,
    lang: lang || previous.lang || "es-MX",
    timezone: timezone || previous.timezone || "Asia/Shanghai",
    currency: currency || previous.currency || "CNY",
    template: template || previous.template || null,
    source_site: sourceSite || previous.source_site || null,
    materials: materials || previous.materials || null,
    live_url: liveUrl ? normalizeSiteUrl(liveUrl) : previous.live_url || normalizeSiteUrl(env[`SITE_DOMAIN_OVERRIDE_${siteEnvSuffix(site)}`] || normalizedDomain),
    github_repo: githubRepo || previous.github_repo || env.GITHUB_REPO || null,
    service_account: serviceAccount || previous.service_account || DEFAULT_SERVICE_ACCOUNT,
    created_at: previous.created_at || nowIso(),
    updated_at: nowIso(),
    confirmations: previous.confirmations || {},
    stages: previous.stages || {},
  };
  state.sites[site] = siteState;
  await refreshState({ root, state, offline, env });
  await saveState(root, state);
  return state.sites[site];
}

export async function saveState(root, state) {
  state.updated_at = nowIso();
  await writeJson(statePath(root), state);
}

export function parseGa4SitesEnv(env) {
  const raw = (env.GA4_SITES_JSON || "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function ga4EntryFromMap(map, site) {
  if (!map) return null;
  const entry = map[site];
  if (!entry) return null;
  if (typeof entry === "string") return { propertyId: entry, measurementId: null };
  if (typeof entry === "object") {
    const propertyId = entry.propertyId ? String(entry.propertyId) : null;
    const measurementId = entry.measurementId ? String(entry.measurementId) : null;
    if (propertyId || measurementId) return { propertyId, measurementId };
  }
  return null;
}

export async function fetchGitHubVariable({ token, repo, name = "GA4_SITES_JSON", fetchImpl = fetch }) {
  if (!token || !repo) return null;
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/variables/${name}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub variable ${name} 读取失败 (${response.status})`);
  const payload = await response.json();
  return payload.value || null;
}

async function fetchText(fetchImpl, url, timeoutMs = 12000) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "User-Agent": "site-factory-verify/1.0" },
  });
  const text = await response.text();
  return { ok: response.ok, status: response.status, url: response.url, text };
}

export async function checkSiteConfig(root, site) {
  try {
    const text = await fs.readFile(path.join(root, "sites.config.yaml"), "utf8");
    if (hasSiteInConfig(text, site)) return { ok: true, detail: "sites.config.yaml 已包含该站点" };
    return {
      ok: false,
      detail: "sites.config.yaml 尚未注册该站点",
      remediation: `运行 init --site ${site} --domain <domain> --template <template> --write-config，或手动追加站点块`,
    };
  } catch (error) {
    return { ok: false, detail: `读取 sites.config.yaml 失败: ${error.message}` };
  }
}

export async function checkDeploy({ siteState, offline, fetchImpl }) {
  const url = normalizeSiteUrl(siteState.live_url || siteState.domain);
  if (offline) {
    return { status: "PENDING", detail: `离线模式未探测 ${url}`, remediation: "运行 resume（不带 --offline）检查线上可访问性" };
  }
  try {
    const res = await fetchText(fetchImpl, url, 10000);
    if (res.ok) return { status: "DONE", detail: `${url} 返回 ${res.status}` };
    return {
      status: "BLOCKED",
      detail: `${url} 返回 HTTP ${res.status}`,
      remediation: "确认 Cloudflare Pages / Vercel 已部署且域名解析生效；测试站可设置 SITE_DOMAIN_OVERRIDE_<ID>",
    };
  } catch (error) {
    return {
      status: "BLOCKED",
      detail: `${url} 不可访问: ${error.message}`,
      remediation: "部署站点并绑定域名，或设置 SITE_DOMAIN_OVERRIDE_<ID> 后重新 resume",
    };
  }
}

export async function verifyLocalArtifacts({ root, site }) {
  const checks = [];
  const add = (id, ok, detail, remediation) => checks.push({ id, required: true, ok, detail, ...(ok ? {} : { remediation }) });

  const qa = await readJsonSafe(path.join(root, "state/qa_report.json"));
  if (!qa) {
    add("local.qa_report", false, "缺少 state/qa_report.json", "运行 run_pipeline.py 生成内容与 QA 报告");
  } else {
    const passed = Array.isArray(qa.passed) ? qa.passed.filter((item) => Array.isArray(item) && item[0] === site) : [];
    add("local.qa_report", passed.length > 0, `通过文章 ${passed.length} 篇`, "运行 run_pipeline.py 生成内容并通过 QA");
  }

  const build = await readJsonSafe(path.join(root, "state/build_report.json"));
  if (!build) {
    add("local.build_report", false, "缺少 state/build_report.json", "运行 run_pipeline.py 生成构建报告");
  } else {
    const failures = Array.isArray(build.failures) ? build.failures : [];
    const routes = build.routes?.[site];
    // 04_build.py 写出的是 {route: {source, lastmod}} 映射；兼容旧测试里的数组形态
    const routeCount = Array.isArray(routes)
      ? routes.length
      : (routes && typeof routes === "object" ? Object.keys(routes).length : 0);
    add("local.build_report", failures.length === 0 && routeCount > 0,
      `路由 ${routeCount} 个，失败 ${failures.length} 项`,
      "修复构建失败后重跑流水线");
  }

  const visibility = await readJsonSafe(path.join(root, "state/visibility_report.json"));
  if (!visibility) {
    add("local.visibility_report", false, "缺少 state/visibility_report.json", "运行 09_visibility_audit.py 生成审计报告");
  } else {
    const entry = (visibility.sites || []).find((item) => item.site === site);
    const score = entry?.score;
    const threshold = Number(visibility.threshold || 90);
    add("local.visibility_score", Boolean(entry) && Number(score) >= threshold,
      entry ? `得分 ${score}（阈值 ${threshold}）` : "报告中没有该站点",
      "运行 09_visibility_audit.py 并修复低于阈值的检查项");
  }

  const metrics = await readJsonSafe(path.join(root, "state/google_metrics.json"));
  if (!metrics) {
    add("local.google_metrics", false, "缺少 state/google_metrics.json", "运行 node pipelines/google_metrics.mjs 并触发 daily workflow");
  } else {
    const entry = (metrics.sites || []).find((item) => item.site === site);
    const googleOk = entry?.google?.status === "CONNECTED";
    const indexingOk = entry?.indexing?.status === "CONNECTED";
    const trafficOk = entry?.traffic?.status === "CONNECTED";
    add("local.google_metrics", Boolean(entry) && googleOk && indexingOk && trafficOk,
      entry ? `google=${entry.google?.status} indexing=${entry.indexing?.status} traffic=${entry.traffic?.status}` : "指标快照中没有该站点",
      "ACCESS_DENIED → GSC 加 Owner；traffic NOT_CONFIGURED → 配置 GA4_SITES_JSON；然后重跑 daily workflow");
  }
  return checks;
}

export async function verifyRemoteSite({ siteState, url, expectedMeasurementId, fetchImpl = fetch }) {
  const checks = [];
  const add = (id, ok, detail, remediation, required = true) => checks.push({ id, required, ok, detail, ...(ok ? {} : { remediation }) });
  const base = normalizeSiteUrl(url || siteState.live_url || siteState.domain).replace(/\/+$/, "");

  let homepage;
  try {
    homepage = await fetchText(fetchImpl, `${base}/`, 15000);
  } catch (error) {
    add("remote.homepage", false, `${base}/ 不可访问: ${error.message}`, "确认站点已部署、域名/DNS 生效后重试");
    return checks;
  }
  add("remote.homepage", homepage.ok, `${base}/ HTTP ${homepage.status}`, "部署站点后重试");
  const html = homepage.text || "";
  const canonical = /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i.exec(html)?.[1]
    || /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i.exec(html)?.[1]
    || null;
  add("remote.canonical", Boolean(canonical) && /\/$/.test(canonical || "") && canonical.includes(base.replace(/^https?:\/\//, "")),
    canonical ? `canonical=${canonical}` : "未找到 canonical", "检查 04_build/05_seo 的 canonical 注入与 SITE_DOMAIN_OVERRIDE");
  add("remote.hreflang", /<link[^>]+rel=["']alternate["'][^>]+hreflang=/i.test(html) || /hreflang=["']x-default["']/i.test(html),
    /hreflang=/i.test(html) ? "存在 hreflang 互指" : "未找到 hreflang", "检查 05_seo.py 的 hreflang 生成");

  if (expectedMeasurementId) {
    const hasTag = html.includes(`googletagmanager.com/gtag/js?id=${expectedMeasurementId}`)
      && html.includes(expectedMeasurementId);
    add("remote.ga4_measurement", hasTag, hasTag ? `已注入 ${expectedMeasurementId}` : `页面未包含 GA4 衡量 ID ${expectedMeasurementId}`,
      "确认 GA4_SITES_JSON 中 measurementId 正确并重新触发发布工作流");
  } else {
    const hasAny = /googletagmanager\.com\/gtag\/js\?id=G-/i.test(html);
    add("remote.ga4_measurement", hasAny, hasAny ? "页面包含 GA4 gtag" : "页面未包含 GA4 埋点（未提供期望衡量 ID，仅提示）",
      "在 GA4_SITES_JSON 配置该站 measurementId", false);
  }

  for (const [id, file, test, remediation] of [
    ["remote.sitemap", "sitemap.xml", (t) => /<(urlset|sitemapindex)/i.test(t), "确认 05_seo.py 已生成并部署 sitemap.xml"],
    ["remote.robots", "robots.txt", (t) => /user-agent/i.test(t), "确认 robots.txt 已生成并部署"],
    ["remote.llms_txt", "llms.txt", (t) => t.trim().length > 0, "确认 05_seo.py 已生成并部署 llms.txt"],
    ["remote.llms_full", "llms-full.txt", (t) => t.trim().length > 0, "确认 05_seo.py 已生成并部署 llms-full.txt"],
  ]) {
    try {
      const res = await fetchText(fetchImpl, `${base}/${file}`, 12000);
      add(id, res.ok && test(res.text || ""), `${file} HTTP ${res.status}`, remediation);
    } catch (error) {
      add(id, false, `${file} 请求失败: ${error.message}`, remediation);
    }
  }
  return checks;
}

export async function verifySite({ root, siteState, offline = false, env = process.env, ga4Map = null, url, fetchImpl = fetch }) {
  const site = siteState.site;
  const checks = await verifyLocalArtifacts({ root, site });
  const map = ga4Map || parseGa4SitesEnv(env);
  const entry = ga4EntryFromMap(map, site);
  const expectedMeasurementId = entry?.measurementId || env[`GA4_MEASUREMENT_ID_${siteEnvSuffix(site)}`] || null;
  const liveUrl = url || siteState.live_url || env[`SITE_DOMAIN_OVERRIDE_${siteEnvSuffix(site)}`] || siteState.domain;
  if (!offline && liveUrl) {
    const remote = await verifyRemoteSite({ siteState, url: liveUrl, expectedMeasurementId, fetchImpl });
    checks.push(...remote);
  } else {
    checks.push({ id: "remote.skipped", required: false, ok: true, detail: "离线模式跳过线上检查" });
  }
  const requiredFailures = checks.filter((item) => item.required !== false && !item.ok);
  return {
    ok: requiredFailures.length === 0,
    site,
    url: normalizeSiteUrl(liveUrl),
    checked_at: nowIso(),
    checks,
    failures: requiredFailures.map((item) => ({ id: item.id, detail: item.detail, remediation: item.remediation || "" })),
  };
}

function stageRecord(id, status, detail, extra = {}) {
  return { id, title: STAGE_META[id].title, status, detail, ...(STAGE_META[id].confirm_id ? { confirm_id: STAGE_META[id].confirm_id } : {}), ...extra };
}

export async function evaluateStages({ root, siteState, offline = false, env = process.env, ga4Map = null, fetchImpl = fetch }) {
  const site = siteState.site;
  const stages = {};

  const config = await checkSiteConfig(root, site);
  stages.site_config = config.ok
    ? stageRecord("site_config", "DONE", config.detail)
    : stageRecord("site_config", "BLOCKED", config.detail, { remediation: config.remediation });

  const deploy = await checkDeploy({ siteState, offline, fetchImpl });
  stages.deploy = stageRecord("deploy", deploy.status, deploy.detail, deploy.remediation ? { remediation: deploy.remediation } : {});

  const confirmed = siteState.confirmations?.gsc_owner;
  if (confirmed) {
    stages.gsc_owner = stageRecord("gsc_owner", "DONE", `已由 ${confirmed.by || "user"} 于 ${confirmed.at} 确认`);
  } else {
    stages.gsc_owner = stageRecord("gsc_owner", "NEED_CONFIRM", "需要在 Search Console 界面添加服务账号为 Owner 后确认", {
      why: "Search Console API v3 没有添加用户接口，必须由账号持有人在界面操作一次",
      action: `在 https://search.google.com/search-console 属性「${normalizeSiteUrl(siteState.live_url || siteState.domain)}」→ 设置 → 用户和权限 → 添加 ${siteState.service_account || DEFAULT_SERVICE_ACCOUNT} 为拥有者，然后运行 confirm --site ${site} --id gsc_owner`,
    });
  }

  const map = ga4Map || parseGa4SitesEnv(env);
  const ga4 = ga4EntryFromMap(map, site);
  if (ga4?.propertyId && ga4?.measurementId) {
    stages.ga4 = stageRecord("ga4", "DONE", `propertyId=${ga4.propertyId} measurementId=${ga4.measurementId}`);
  } else {
    stages.ga4 = stageRecord("ga4", "BLOCKED", ga4 ? "GA4 配置不完整（需同时有 propertyId 与 measurementId）" : "GA4_SITES_JSON 中还没有该站点", {
      remediation: `用 OAuth token 运行 scripts/setup_ga4_site.mjs --site ${site} --domain ${normalizeDomain(siteState.domain)} --name ${site} --account site-factory --update-github --github-repo ${siteState.github_repo || "<owner/repo>"}，或在 GitHub Variable GA4_SITES_JSON 中补 {"${site}":{"propertyId":"...","measurementId":"G-..."}}`,
    });
  }

  const metrics = await readJsonSafe(path.join(root, "state/google_metrics.json"));
  const metricsEntry = (metrics?.sites || []).find((item) => item.site === site);
  if (metricsEntry && metricsEntry.google?.status === "CONNECTED" && metricsEntry.indexing?.status === "CONNECTED" && metricsEntry.traffic?.status === "CONNECTED") {
    stages.metrics = stageRecord("metrics", "DONE", "google/indexing/traffic 均 CONNECTED");
  } else {
    stages.metrics = stageRecord("metrics", "BLOCKED",
      metricsEntry
        ? `google=${metricsEntry.google?.status || "?"} indexing=${metricsEntry.indexing?.status || "?"} traffic=${metricsEntry.traffic?.status || "?"}`
        : "缺少该站点的指标快照（state/google_metrics.json）",
      { remediation: "触发 daily-publish 工作流后输入: npx gh workflow run daily-publish.yml 或浏览器触发，并确认 artifact 中指标状态" });
  }

  const verify = await verifySite({ root, siteState, offline, env, ga4Map: map, fetchImpl });
  stages.verify = verify.ok
    ? stageRecord("verify", "DONE", `全部 ${verify.checks.length} 项检查通过`)
    : stageRecord("verify", "BLOCKED", `${verify.failures.length} 项未通过: ${verify.failures.map((f) => f.id).join(", ")}`, {
        remediation: verify.failures.map((f) => `${f.id}: ${f.remediation || f.detail}`).join(" | "),
      });

  siteState.stages = stages;
  siteState.verify = { ok: verify.ok, checked_at: verify.checked_at, failures: verify.failures };
  siteState.updated_at = nowIso();
  return siteState;
}

export async function refreshState({ root, state, offline = false, env = process.env, ga4Map = null, fetchImpl = fetch }) {
  for (const siteState of Object.values(state.sites || {})) {
    await evaluateStages({ root, siteState, offline, env, ga4Map, fetchImpl });
  }
  return state;
}

export function planForSite(siteState) {
  const stages = STAGE_ORDER.map((id) => siteState.stages?.[id] || {
    id,
    title: STAGE_META[id].title,
    status: "PENDING",
    detail: "尚未评估",
    ...(STAGE_META[id].confirm_id ? { confirm_id: STAGE_META[id].confirm_id } : {}),
  });
  const blockers = stages.filter((item) => item.status !== "DONE");
  return {
    site: siteState.site,
    domain: siteState.domain,
    live_url: siteState.live_url,
    stages,
    next: blockers[0] || null,
    ready: blockers.length === 0,
  };
}

export async function confirmOnboarding({ root, state, site, id, by = "user", note = "" }) {
  const siteState = state.sites[site];
  if (!siteState) throw new Error(`onboarding 状态中不存在站点: ${site}`);
  const allowed = new Set(["gsc_owner", "extension_installed", "publish_approval"]);
  if (!allowed.has(id)) throw new Error(`未知确认项: ${id}（可用: ${[...allowed].join(", ")}）`);
  siteState.confirmations = siteState.confirmations || {};
  siteState.confirmations[id] = { by, at: nowIso(), ...(note ? { note } : {}) };
  await refreshState({ root, state, offline: true, env: process.env });
  await saveState(root, state);
  return planForSite(siteState);
}

export async function resumeOnboarding({ root, site, offline = false, env = process.env, ga4Map = null, fetchImpl = fetch }) {
  const state = await loadState(root);
  const siteState = state.sites[site];
  if (!siteState) throw new Error(`onboarding 状态中不存在站点: ${site}，请先运行 init`);
  await refreshState({ root, state, offline, env, ga4Map, fetchImpl });
  await saveState(root, state);
  return { state, plan: planForSite(state.sites[site]) };
}
