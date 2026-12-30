#!/usr/bin/env node
/**
 * google_site_verify.mjs — 网站上线后自动完成 Google 站点归属验证（Search Console 自动接入）
 *
 * 背景：开通页「连接 Google 授权」会取回一个 google-site-verification token 写进 client.config.yaml，
 * 构建时注入到所有页面 <head>；本脚本在网站部署上线后调用 Google Site Verification API 完成验证，
 * 并把站点加入 Search Console，之后 google_metrics.mjs / 周度体检就能自动读取收录与搜索数据。
 *
 * 幂等：已验证过（或没有 token / 没有 Google 凭据）时直接跳过，退出码 0。
 *
 * 凭据来源（二选一，优先 GOOGLE_CREDENTIALS_JSON）：
 *   GOOGLE_CREDENTIALS_JSON  — 开通页自动写入（authorized_user：client_id/client_secret/refresh_token）
 *   GSC_SERVICE_ACCOUNT_JSON — 手工配置的服务账号 JSON（可选 GOOGLE_SERVICE_ACCOUNT_EMAIL 作为 owners）
 *
 * 用法：node scripts/google_site_verify.mjs [--root <dir>] [--json] [--attempts 3] [--delay-ms 5000]
 */
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const SITEVERIFY_API = "https://www.googleapis.com/siteVerification/v1";
const GSC_API = "https://www.googleapis.com/webmasters/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readGoogleCredentials(env = process.env) {
  const inline = String(env.GOOGLE_CREDENTIALS_JSON || "").trim();
  if (inline) {
    const creds = JSON.parse(inline);
    if (creds?.type === "authorized_user") {
      if (!creds.client_id || !creds.client_secret || !creds.refresh_token) {
        throw new Error("GOOGLE_CREDENTIALS_JSON（authorized_user）缺少 client_id / client_secret / refresh_token");
      }
      return { kind: "authorized_user", ...creds };
    }
    if (!creds?.client_email || !creds?.private_key) {
      throw new Error("GOOGLE_CREDENTIALS_JSON 缺少 client_email 或 private_key");
    }
    return { kind: "service_account", ...creds };
  }
  const raw = String(env.GSC_SERVICE_ACCOUNT_JSON || "").trim();
  if (!raw) return null;
  const creds = JSON.parse(raw);
  if (!creds?.client_email || !creds?.private_key) {
    throw new Error("GSC_SERVICE_ACCOUNT_JSON 缺少 client_email 或 private_key");
  }
  return { kind: "service_account", ...creds };
}

export async function getGoogleAccessToken(creds, { scope = "https://www.googleapis.com/auth/siteverification", fetchImpl = fetch } = {}) {
  if (creds.kind === "authorized_user") {
    const response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: creds.refresh_token,
        client_id: creds.client_id,
        client_secret: creds.client_secret,
      }).toString(),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.access_token) {
      throw new Error(`刷新 Google 授权失败（${response.status}: ${payload.error || "unknown"}）`);
    }
    return payload.access_token;
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url({ alg: "RS256", typ: "JWT" });
  const claims = base64url({
    iss: creds.client_email,
    scope,
    aud: TOKEN_URL,
    exp: now + 3600,
    iat: now,
  });
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(creds.private_key, "base64url");
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(`Google 服务账号鉴权失败（${response.status}: ${payload.error || "unknown"}）`);
  }
  return payload.access_token;
}

async function readJson(res) {
  const raw = await res.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function normalizeSiteUrl(domain) {
  const host = String(domain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  return host ? `https://${host}/` : "";
}

export async function verifyGoogleSite({
  root = DEFAULT_ROOT,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
  attempts = 3,
  delayMs = 5000,
  sleepImpl = sleep,
  token = null,
} = {}) {
  let cfg;
  try {
    cfg = parseYaml(await fs.readFile(path.join(root, "client.config.yaml"), "utf8")) || {};
  } catch {
    return { ok: true, skipped: true, reason: "no_config" };
  }
  const site = cfg.site || {};
  const verificationToken = String(token || cfg.google?.site_verification || "").trim();
  if (!verificationToken) return { ok: true, skipped: true, reason: "no_verification_token" };
  const domain = String(site.domain || "").trim() || (site.project ? `${site.project}.pages.dev` : "");
  const siteUrl = normalizeSiteUrl(domain);
  if (!siteUrl) return { ok: true, skipped: true, reason: "no_domain" };

  let creds;
  try {
    creds = readGoogleCredentials(env);
  } catch (error) {
    return { ok: false, verified: false, site_url: siteUrl, error: String(error?.message || error) };
  }
  if (!creds) return { ok: true, skipped: true, reason: "no_google_credentials" };

  let access;
  try {
    // 同时需要站点归属验证（siteverification）与 Search Console 读写（webmasters，用于登记站点 + 提交 sitemap）
    const scope = "https://www.googleapis.com/auth/siteverification https://www.googleapis.com/auth/webmasters";
    access = await getGoogleAccessToken(creds, { fetchImpl, scope });
  } catch (error) {
    return { ok: false, verified: false, site_url: siteUrl, error: String(error?.message || error) };
  }
  const headers = { Authorization: `Bearer ${access}`, Accept: "application/json" };

  // 1) 已经验证过就直接补一次 Search Console 站点登记
  try {
    const listRes = await fetchImpl(`${SITEVERIFY_API}/webResource`, { headers });
    const list = await readJson(listRes);
    const items = Array.isArray(list.items) ? list.items : [];
    if (listRes.ok && items.some((item) => normalizeSiteUrl(item?.site?.identifier) === siteUrl)) {
      const sitemapSubmitted = await ensureGscSite(fetchImpl, access, siteUrl, log);
      return { ok: true, verified: true, already: true, site_url: siteUrl, sitemap_submitted: sitemapSubmitted };
    }
  } catch {
    // 列表失败不阻塞，继续尝试验证
  }

  // 2) 调 insert 完成 META 验证（刚部署时页面可能还没生效，按 attempts 重试）
  const owners = [];
  const ownerEmail = String(env.GOOGLE_SERVICE_ACCOUNT_EMAIL || creds.client_email || "").trim();
  if (creds.kind === "service_account" && ownerEmail) owners.push(ownerEmail);
  const body = { site: { type: "SITE", identifier: siteUrl }, ...(owners.length ? { owners } : {}) };
  let lastError = "";
  for (let i = 1; i <= Math.max(1, attempts); i += 1) {
    const insertRes = await fetchImpl(`${SITEVERIFY_API}/webResource?verificationMethod=META`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await readJson(insertRes);
    if (insertRes.ok) {
      const sitemapSubmitted = await ensureGscSite(fetchImpl, access, siteUrl, log);
      return { ok: true, verified: true, already: false, site_url: siteUrl, attempts: i, sitemap_submitted: sitemapSubmitted };
    }
    const message = String(data?.error?.message || data?.error || `HTTP ${insertRes.status}`);
    lastError = message;
    const retryable = insertRes.status === 400 && /verif|not found|unable|failed/i.test(message);
    if (!retryable || i >= attempts) break;
    log(`[google_verify] 第 ${i} 次验证还没通过（${message.slice(0, 120)}），${Math.round(delayMs / 1000)} 秒后重试…`);
    await sleepImpl(delayMs);
  }
  return {
    ok: false,
    verified: false,
    site_url: siteUrl,
    error: `Google 站点验证未通过：${lastError || "未知原因"}（若网站刚部署，稍后重跑本脚本即可；每日发布也会自动重试）`,
  };
}

async function ensureGscSite(fetchImpl, access, siteUrl, log) {
  try {
    const res = await fetchImpl(`${GSC_API}/sites/${encodeURIComponent(siteUrl)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${access}` },
    });
    if (res.ok || res.status === 409) log(`[google_verify] Search Console 已登记站点 ${siteUrl}`);
    else log(`[google_verify] Search Console 登记站点返回 HTTP ${res.status}（不影响验证结果）`);
  } catch (error) {
    log(`[google_verify] Search Console 登记站点失败：${error?.message || error}（不影响验证结果）`);
  }
  // 登记后主动提交 sitemap：只登记不提交，Google 发现新站会慢很多天
  return submitGscSitemap(fetchImpl, access, siteUrl, log);
}

async function submitGscSitemap(fetchImpl, access, siteUrl, log) {
  const sitemapUrl = `${siteUrl}sitemap.xml`;
  try {
    const res = await fetchImpl(
      `${GSC_API}/sites/${encodeURIComponent(siteUrl)}/sitemaps/${encodeURIComponent(sitemapUrl)}`,
      { method: "PUT", headers: { Authorization: `Bearer ${access}` } },
    );
    if (res.ok || res.status === 409) {
      log(`[google_verify] Search Console 已提交 sitemap ${sitemapUrl}`);
      return true;
    }
    log(`[google_verify] Search Console 提交 sitemap 返回 HTTP ${res.status}（不影响验证结果）`);
  } catch (error) {
    log(`[google_verify] Search Console 提交 sitemap 失败：${error?.message || error}（不影响验证结果）`);
  }
  return false;
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, json: false, attempts: 3, delayMs: 5000, token: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--root") args.root = path.resolve(argv[++i] || ".");
    else if (a === "--attempts") args.attempts = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--delay-ms") args.delayMs = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--token") args.token = argv[++i] || null;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await verifyGoogleSite(args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else if (result.skipped) console.log(`[google_verify] 跳过（${result.reason}）`);
  else if (result.ok) console.log(`[google_verify] 已通过 Google 站点验证${result.already ? "（此前已完成）" : ""}：${result.site_url}`);
  else console.error(`[google_verify] ${result.error}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[google_verify] ${error?.message || error}`);
    process.exitCode = 1;
  });
}
