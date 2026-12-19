#!/usr/bin/env node
/**
 * bind_domain.mjs — 给已上线的客户站绑定正式域名（一条命令/一个工作流搞定）
 *
 * 做的事（幂等，可重复执行）：
 *   1. 校验域名，确认该域名已经接入当前 Cloudflare 账号（zone 存在）
 *   2. 在该域名的 DNS 里建/改 CNAME → <project>.pages.dev（Cloudflare 代理开启；顶级域名自动走 CNAME 展平）
 *   3. 把域名加到 Cloudflare Pages 项目的 Custom domains，并等待状态变为 active（最多 30 秒，未激活不阻塞）
 *   4. 把 client.config.yaml 的 site.domain 改成新域名（保留文件里的注释，不动其它内容）
 *   5. 如果已连接 Google：为「新域名」重新取一个 Search Console META 验证标签写进 google.site_verification
 *      （之后的 client setup / 每日发布会自动完成新域名的归属验证与 GSC 登记）
 *
 * 用法：
 *   node scripts/bind_domain.mjs --domain www.example.com [--root <dir>] [--json] [--dry-run] [--no-google] [--wait-seconds 30]
 *
 * 环境变量（GitHub Secrets）：
 *   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID  —— 必须（和初始化用同一个 Token 即可；绑自有域名时账号里要有该域名的 zone）
 *   GOOGLE_CREDENTIALS_JSON 或 GSC_SERVICE_ACCOUNT_JSON —— 选填（有就自动刷新 Google 验证标签）
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { readGoogleCredentials, getGoogleAccessToken } from "./google_site_verify.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const CF_API = "https://api.cloudflare.com/client/v4";
const SITEVERIFY_API = "https://www.googleapis.com/siteVerification/v1";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeDomain(input) {
  let host = String(input || "").trim().toLowerCase();
  host = host.replace(/^https?:\/\//, "").replace(/^\/+/, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!host) throw new Error("域名不能为空：例如 www.yourbrand.com");
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new Error(`域名格式不对："${input}"（示例：www.yourbrand.com 或 yourbrand.com，不要带 https://、端口或路径）`);
  }
  if (/\.(pages\.dev|workers\.dev|github\.io|vercel\.app|netlify\.app)$/.test(host)) {
    throw new Error(`"${host}" 是平台自带的测试域名，请填你自己购买的正式域名`);
  }
  return host;
}

/** 在 client.config.yaml 的 site: 段落里改写 domain（按行改，保留注释和其它内容） */
export function setConfigDomain(yamlText, domain) {
  const lines = String(yamlText).replace(/\r\n/g, "\n").split("\n");
  const siteStart = lines.findIndex((l) => /^site:\s*(#.*)?$/.test(l));
  if (siteStart < 0) throw new Error("client.config.yaml 里找不到 site: 段落");
  let end = siteStart + 1;
  while (end < lines.length && (lines[end].trim() === "" || /^\s/.test(lines[end]) || lines[end].startsWith("#"))) end += 1;
  let replaced = false;
  for (let i = siteStart + 1; i < end; i += 1) {
    const m = lines[i].match(/^(\s+)domain\s*:\s*[^#]*(#.*)?$/);
    if (m) {
      lines[i] = `  domain: "${domain}"${m[2] ? `            ${m[2]}` : ""}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    // 没有 domain 行就插到 site: 块里第一行
    lines.splice(siteStart + 1, 0, `  domain: "${domain}"`);
  }
  return lines.join("\n");
}

/** 改写/写入 google.site_verification（保留缩进） */
export function setConfigSiteVerification(yamlText, token) {
  const safe = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(safe)) throw new Error("Google 验证标签格式不对");
  const lines = String(yamlText).replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(\s*)site_verification\s*:/);
    if (m) {
      lines[i] = `${m[1]}site_verification: "${safe}"`;
      return lines.join("\n");
    }
  }
  return lines.join("\n");
}

/** 在账号的 zone 列表里找最匹配的 zone（最长后缀匹配） */
export function matchZone(zones, domain) {
  let best = null;
  for (const z of Array.isArray(zones) ? zones : []) {
    const name = String(z?.name || "").toLowerCase();
    const id = String(z?.id || "");
    if (!name || !id) continue;
    if (domain === name || domain.endsWith(`.${name}`)) {
      if (!best || name.length > best.name.length) best = { id, name };
    }
  }
  return best;
}

async function cf(token, method, apiPath, body, fetchImpl) {
  const res = await fetchImpl(`${CF_API}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, ok: Boolean(data.success) && res.ok, data };
}

function explainCfError(action, result) {
  const errors = Array.isArray(result?.data?.errors) ? result.data.errors : [];
  const detail = errors.map((e) => `${e.code ? `[${e.code}] ` : ""}${e.message || ""}`).join("；") || `HTTP ${result?.status || "?"}`;
  if (result?.status === 401 || result?.status === 403 || /authentication|authorization|permission|not authorized/i.test(detail)) {
    return (
      `${action}失败：Cloudflare Token 权限不够或无效（${detail}）。` +
      "绑域名需要 Token 具备 Account → Cloudflare Pages:Edit、Account → Account Settings:Read，以及域名所在 Zone 的 Zone → DNS:Edit。" +
      "（用开通页「连接 Cloudflare 授权」创建或预填链接创建的 Token 已包含 Pages/Account 权限；若域名 zone 不在同一账号下，需要给 Token 加上该域名的 DNS:Edit 权限。）"
    );
  }
  return `${action}失败（${detail}）`;
}

async function refreshGoogleVerificationToken({ siteUrl, env, fetchImpl }) {
  let creds;
  try {
    creds = readGoogleCredentials(env);
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  if (!creds) return { ok: false, skipped: true, reason: "no_google_credentials" };
  const access = await getGoogleAccessToken(creds, { scope: "https://www.googleapis.com/auth/siteverification", fetchImpl });
  const res = await fetchImpl(`${SITEVERIFY_API}/token`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ site: { type: "SITE", identifier: siteUrl }, verificationMethod: "META" }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    const msg = String(data?.error?.message || data?.error || `HTTP ${res.status}`);
    throw new Error(`获取 Google 验证标签失败：${msg}`);
  }
  return { ok: true, token: String(data.token) };
}

export async function bindDomain({
  domain: rawDomain,
  root = DEFAULT_ROOT,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
  dryRun = false,
  refreshGoogle = true,
  waitSeconds = 30,
  pollIntervalMs = 5000,
  sleepImpl = sleep,
} = {}) {
  const result = {
    ok: true,
    domain: "",
    zone: null,
    dns: null,
    pages_domain: null,
    google: null,
    warnings: [],
    error: null,
    changed: false,
  };

  const domain = normalizeDomain(rawDomain);
  result.domain = domain;

  const configPath = path.join(root, "client.config.yaml");
  const yamlText = await fs.readFile(configPath, "utf8");
  const cfg = parseYaml(yamlText) || {};
  const project = String(cfg?.site?.project || "").trim();
  const siteId = String(cfg?.site?.id || "").trim();
  if (!project) throw new Error("client.config.yaml 缺少 site.project（先完成初始化）");

  const token = String(env.CLOUDFLARE_API_TOKEN || "").trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (!token || !accountId) throw new Error("缺少 CLOUDFLARE_API_TOKEN 或 CLOUDFLARE_ACCOUNT_ID（先按 README 配好 Secrets）");

  log(`[bind_domain] 站点 ${siteId || "?"} / Pages 项目 ${project} → 目标域名 ${domain}`);

  // 1) 找 zone
  const zonesRes = await cf(token, "GET", `/zones?per_page=50&account.id=${encodeURIComponent(accountId)}`, null, fetchImpl);
  if (!zonesRes.ok) throw new Error(explainCfError("读取 Cloudflare 域名列表", zonesRes));
  const zone = matchZone(zonesRes.data?.result, domain);
  if (!zone) {
    const zones = (zonesRes.data?.result || []).map((z) => z.name).filter(Boolean);
    throw new Error(
      `域名 ${domain} 还没接入 Cloudflare${zones.length ? `（当前账号里的域名：${zones.slice(0, 10).join("、")}）` : ""}。` +
        "请先到 Cloudflare 控制台 → 域名（Websites / Domains）→ 添加站点 → 填这个域名 → 选 Free 套餐 →" +
        "按提示到域名注册商后台把 NS（名称服务器）改成 Cloudflare 给的两个地址；等站点状态变成 Active 后，再点一次「bind domain」工作流即可。",
    );
  }
  result.zone = zone;
  log(`[bind_domain] 找到域名 zone：${zone.name}`);

  const target = `${project}.pages.dev`;
  const apex = domain === zone.name;

  // 2) DNS 记录（CNAME → pages.dev；CF 支持顶级域名 CNAME 展平）
  const listRes = await cf(token, "GET", `/zones/${zone.id}/dns_records?name=${encodeURIComponent(domain)}&per_page=50`, null, fetchImpl);
  if (!listRes.ok) throw new Error(explainCfError("读取 DNS 记录", listRes));
  const records = (listRes.data?.result || []).filter((r) => String(r.name || "").toLowerCase() === domain);
  const existing = records.find((r) => ["A", "AAAA", "CNAME"].includes(String(r.type || "").toUpperCase()));
  const dnsBody = { type: "CNAME", name: domain, content: target, ttl: 1, proxied: true, comment: "site-factory custom domain" };
  if (existing) {
    const same = String(existing.type || "").toUpperCase() === "CNAME" && String(existing.content || "").toLowerCase() === target && existing.proxied !== false;
    if (same) {
      result.dns = { action: "unchanged", record_id: existing.id, target };
      log(`[bind_domain] DNS 已指向 ${target}，无需修改`);
    } else if (dryRun) {
      result.dns = { action: "would_update", record_id: existing.id, target };
      result.changed = true;
    } else {
      const upd = await cf(token, "PUT", `/zones/${zone.id}/dns_records/${existing.id}`, dnsBody, fetchImpl);
      if (!upd.ok) throw new Error(explainCfError(`更新 DNS 记录 ${domain}`, upd));
      result.dns = { action: "updated", record_id: existing.id, target, previous: { type: existing.type, content: existing.content } };
      result.changed = true;
      log(`[bind_domain] 已更新 DNS：${existing.type} ${existing.content} → CNAME ${target}`);
    }
  } else if (dryRun) {
    result.dns = { action: "would_create", target };
    result.changed = true;
  } else {
    const created = await cf(token, "POST", `/zones/${zone.id}/dns_records`, dnsBody, fetchImpl);
    if (!created.ok) throw new Error(explainCfError(`创建 DNS 记录 ${domain}`, created));
    result.dns = { action: "created", record_id: created.data?.result?.id || "", target };
    result.changed = true;
    log(`[bind_domain] 已创建 DNS：CNAME ${domain} → ${target}（已开启 Cloudflare 代理）`);
  }

  // 3) Pages 自定义域名
  let pagesState = null;
  if (!dryRun) {
    const addRes = await cf(token, "POST", `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/domains`, { name: domain }, fetchImpl);
    if (addRes.ok) {
      pagesState = String(addRes.data?.result?.status || "pending");
      result.pages_domain = { action: "created", status: pagesState };
      log(`[bind_domain] 已添加到 Pages 自定义域名：${domain}（状态 ${pagesState}）`);
    } else {
      // 已存在？（幂等）
      const list = await cf(token, "GET", `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/domains`, null, fetchImpl);
      const items = Array.isArray(list.data?.result) ? list.data.result : [];
      const hit = items.find((d) => String(d?.name || "").toLowerCase() === domain);
      if (hit) {
        pagesState = String(hit.status || "pending");
        result.pages_domain = { action: "unchanged", status: pagesState };
        log(`[bind_domain] Pages 自定义域名已存在：${domain}（状态 ${pagesState}）`);
      } else {
        throw new Error(explainCfError(`为 Pages 项目 ${project} 绑定自定义域名`, addRes));
      }
    }

    // 等状态变为 active（不阻塞太久；没激活只是 DNS/证书还没生效）
    const deadline = Date.now() + Math.max(0, Number(waitSeconds) || 0) * 1000;
    let status = pagesState;
    while (status !== "active" && Date.now() < deadline) {
      await sleepImpl(pollIntervalMs);
      const check = await cf(token, "GET", `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/domains/${encodeURIComponent(domain)}`, null, fetchImpl);
      if (check.ok && check.data?.result?.status) {
        status = String(check.data.result.status);
      } else {
        break;
      }
    }
    result.pages_domain.status = status;
    if (status === "active") {
      log(`[bind_domain] Pages 自定义域名已激活：https://${domain}`);
    } else {
      const note = `自定义域名状态是 ${status}：DNS 或 HTTPS 证书还在生效中（通常几分钟到几十分钟）。生效后 https://${domain} 会自动可访问；不用重复操作，之后的每日发布会自动拨测，Google 验证也会自动重试。`;
      result.warnings.push(note);
      log(`[bind_domain] 提醒：${note}`);
    }
  } else {
    result.pages_domain = { action: "would_create", status: "pending" };
    result.changed = true;
  }

  // 4) 更新 client.config.yaml（site.domain + 新域名的 Google 验证标签）
  let nextYaml = setConfigDomain(yamlText, domain);
  if (refreshGoogle && !dryRun) {
    try {
      const g = await refreshGoogleVerificationToken({ siteUrl: `https://${domain}/`, env, fetchImpl });
      if (g.ok) {
        const before = nextYaml;
        nextYaml = setConfigSiteVerification(nextYaml, g.token);
        result.google = { action: "refreshed", token: g.token, changed: nextYaml !== before };
        log("[bind_domain] 已为新域名刷新 Google Search Console 验证标签（站点上线后自动验证）");
      } else if (g.skipped) {
        result.google = { action: "skipped", reason: g.reason };
        log("[bind_domain] 未连接 Google：跳过验证标签刷新（不影响域名绑定）");
      } else {
        result.google = { action: "failed", error: g.error };
        result.warnings.push(`Google 验证标签没刷新成功：${g.error}（域名绑定不受影响；可在开通页重新连接 Google 授权，或每日发布会用旧标签重试）`);
      }
    } catch (error) {
      result.google = { action: "failed", error: String(error?.message || error) };
      result.warnings.push(`Google 验证标签没刷新成功：${result.google.error}（域名绑定不受影响）`);
    }
  }

  if (nextYaml !== yamlText) {
    result.changed = true;
    if (!dryRun) {
      await fs.writeFile(configPath, nextYaml.endsWith("\n") ? nextYaml : `${nextYaml}\n`, "utf8");
    }
  }
  result.config_domain = domain;
  if (apex) result.warnings.push("绑定的是顶级域名（不带 www）：只对这一个地址生效；如果还想用 www.xxx.com 访问，再跑一次本工作流并把它作为域名填进来即可。");

  return result;
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, domain: "", json: false, dryRun: false, refreshGoogle: true, waitSeconds: 30 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--domain") args.domain = argv[++i] || "";
    else if (a === "--root") args.root = path.resolve(argv[++i] || ".");
    else if (a === "--json") args.json = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--no-google") args.refreshGoogle = false;
    else if (a === "--wait-seconds") args.waitSeconds = Math.max(0, Number(argv[++i]) || 0);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.domain) {
    console.error("用法: node scripts/bind_domain.mjs --domain <域名> [--root <dir>] [--json] [--dry-run]");
    process.exitCode = 1;
    return;
  }
  try {
    const result = await bindDomain({
      domain: args.domain,
      root: args.root,
      dryRun: args.dryRun,
      refreshGoogle: args.refreshGoogle,
      waitSeconds: args.waitSeconds,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\n✅ 域名绑定流程完成：${result.domain}（DNS → ${result.dns?.target || ""}）`);
      if (result.warnings.length) {
        console.log("\n提醒：");
        for (const w of result.warnings) console.log(`  - ${w}`);
      }
      console.log("\n接下来：client.config.yaml 已更新；工作流会把变更提交到仓库，并自动触发「client setup」重新初始化与发布。");
    }
  } catch (error) {
    console.error(`❌ 域名绑定失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[bind_domain] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
