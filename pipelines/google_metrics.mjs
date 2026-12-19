#!/usr/bin/env node
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(ROOT, "state");
const GOOGLE_METRICS_FILE = path.join(STATE, "google_metrics.json");
const VISIBILITY_FILE = path.join(STATE, "visibility_report.json");
const LOOKBACK_DAYS = 28;

function isoDateDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function safeError(error) {
  return `${error?.name || "Error"}: ${error?.message || String(error)}`.slice(0, 240);
}

function parseSiteIdFromEnvKey(key) {
  const match = /^GA4_PROPERTY_ID_([A-Z0-9_]+)$/.exec(key);
  return match ? match[1].replace(/_/g, "-").toLowerCase() : null;
}

/**
 * Google 凭据（二选一，优先 GOOGLE_CREDENTIALS_JSON）：
 *   - GOOGLE_CREDENTIALS_JSON：开通页「连接 Google 授权」自动写入仓库 Secret 的 authorized_user 凭据
 *     （{type:"authorized_user", client_id, client_secret, refresh_token}，也兼容 service_account）；
 *   - GSC_SERVICE_ACCOUNT_JSON：手工配置的服务账号 JSON。
 */
export async function loadGoogleCredentials(env = process.env) {
  const inline = String(env.GOOGLE_CREDENTIALS_JSON || "").trim();
  if (inline) {
    let creds;
    try {
      creds = JSON.parse(inline);
    } catch {
      throw new Error("GOOGLE_CREDENTIALS_JSON is not valid JSON");
    }
    if (creds?.type === "authorized_user") {
      if (!creds.client_id || !creds.client_secret || !creds.refresh_token) {
        throw new Error("GOOGLE_CREDENTIALS_JSON (authorized_user) is missing client_id, client_secret or refresh_token");
      }
      return { kind: "authorized_user", ...creds };
    }
    if (!creds?.client_email || !creds?.private_key) {
      throw new Error("GOOGLE_CREDENTIALS_JSON is missing client_email or private_key");
    }
    return { kind: "service_account", ...creds };
  }
  const raw = String(env.GSC_SERVICE_ACCOUNT_JSON || "").trim();
  if (!raw) throw new Error("Google credentials are not configured (GOOGLE_CREDENTIALS_JSON / GSC_SERVICE_ACCOUNT_JSON)");
  const credentials = JSON.parse(raw);
  if (!credentials.client_email || !credentials.private_key) {
    throw new Error("GSC service account JSON is missing client_email or private_key");
  }
  return { kind: "service_account", ...credentials };
}

const tokenCache = new Map();

export async function accessToken(credentials, scope, fetchImpl = fetch) {
  const cacheKey = `${credentials.kind || "service_account"}:${credentials.client_email || credentials.refresh_token}:${scope}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  let token = "";
  let expiresIn = 3600;
  if (credentials.kind === "authorized_user") {
    // 开通页 OAuth 授权：用 refresh_token 换 access_token（权限范围以授权时客户同意的为准）
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credentials.refresh_token,
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
      }).toString(),
    });
    const payload = await response.json();
    if (!response.ok || !payload.access_token) {
      throw new Error(`Google OAuth refresh failed (${response.status}: ${payload.error || "unknown"})`);
    }
    token = payload.access_token;
    expiresIn = Number(payload.expires_in) || 3600;
  } else {
    const now = Math.floor(Date.now() / 1000);
    const header = base64url({ alg: "RS256", typ: "JWT" });
    const claims = base64url({
      iss: credentials.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    });
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    const signature = signer.sign(credentials.private_key, "base64url");
    const response = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${header}.${claims}.${signature}`,
      }),
    });
    const payload = await response.json();
    if (!response.ok || !payload.access_token) {
      throw new Error(`Google auth failed (${response.status}: ${payload.error || "unknown"})`);
    }
    token = payload.access_token;
    expiresIn = Number(payload.expires_in) || 3600;
  }
  tokenCache.set(cacheKey, { token, expiresAt: Date.now() + expiresIn * 1000 });
  return token;
}

async function googleJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Google API returned non-JSON (${response.status})`);
  }
  if (!response.ok) {
    throw new Error(`Google API ${response.status}: ${body.error?.message || body.error || "unknown"}`);
  }
  return body;
}

function defaultGoogleState(status, error) {
  return {
    status,
    ...(error ? { error } : {}),
    average_position: null,
    impressions: null,
    clicks: null,
    ctr: null,
    top_queries: [],
  };
}

function pickProperty(site, siteEntries) {
  const explicit = process.env[`GSC_SITE_URL_${site.site.toUpperCase().replace(/-/g, "_")}`];
  const candidates = explicit
    ? [explicit]
    : [`https://${site.domain}/`, `https://${site.domain}`, `sc-domain:${site.domain}`];
  const urls = new Set(siteEntries.map((entry) => entry.siteUrl));
  return candidates.find((candidate) => urls.has(candidate)) || null;
}

async function readRanking(siteUrl, token, startDate, endDate) {
  const encoded = encodeURIComponent(siteUrl);
  const aggregate = await googleJson(
    `https://www.googleapis.com/webmasters/v3/sites/${encoded}/searchAnalytics/query`,
    token,
    {
      method: "POST",
      body: JSON.stringify({ startDate, endDate, dataState: "all", rowLimit: 1 }),
    },
  );
  const queries = await googleJson(
    `https://www.googleapis.com/webmasters/v3/sites/${encoded}/searchAnalytics/query`,
    token,
    {
      method: "POST",
      body: JSON.stringify({
        startDate,
        endDate,
        dimensions: ["query"],
        dataState: "all",
        rowLimit: 10,
      }),
    },
  );
  const row = aggregate.rows?.[0] || {};
  return {
    status: "CONNECTED",
    average_position: row.position ?? null,
    impressions: row.impressions ?? 0,
    clicks: row.clicks ?? 0,
    ctr: row.ctr ?? 0,
    top_queries: (queries.rows || []).map((item) => ({
      query: item.keys?.[0] || "",
      clicks: item.clicks || 0,
      impressions: item.impressions || 0,
      position: item.position ?? null,
    })),
  };
}

async function readIndexing(siteUrl, token) {
  const encoded = encodeURIComponent(siteUrl);
  const payload = await googleJson(
    `https://www.googleapis.com/webmasters/v3/sites/${encoded}/sitemaps`,
    token,
  );
  const sitemaps = payload.sitemap || [];
  const submitted = sitemaps.reduce((sum, item) => {
    return sum + (item.contents || []).reduce((part, content) => part + (content.submitted || 0), 0);
  }, 0);
  const indexed = sitemaps.reduce((sum, item) => {
    return sum + (item.contents || []).reduce((part, content) => part + (content.indexed || 0), 0);
  }, 0);
  if (!sitemaps.length) {
    return { status: "NO_SITEMAP", submitted_urls: 0, indexed_urls: null };
  }
  return {
    status: "CONNECTED",
    submitted_urls: submitted,
    indexed_urls: indexed,
  };
}

function normalizePropertyId(value) {
  return String(value || "").trim().replace(/^properties\//, "");
}

const configWarnings = [];

function ga4SitesJson() {
  const raw = (process.env.GA4_SITES_JSON || "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object keyed by site id");
    }
    return parsed;
  } catch (error) {
    const warning = `ignoring invalid GA4_SITES_JSON: ${safeError(error)}`;
    configWarnings.push(warning);
    console.warn(`[google_metrics] ${warning}`);
    return {};
  }
}

function ga4Properties(siteIds) {
  const properties = {};
  if (process.env.GA4_PROPERTY_ID && siteIds.length === 1) {
    properties[siteIds[0]] = normalizePropertyId(process.env.GA4_PROPERTY_ID);
  }
  for (const [siteId, entry] of Object.entries(ga4SitesJson())) {
    const property = typeof entry === "string" ? entry : entry?.propertyId;
    const normalized = normalizePropertyId(property);
    if (normalized) properties[siteId] = normalized;
  }
  if (process.env.GA4_PROPERTY_IDS) {
    try {
      for (const [siteId, property] of Object.entries(JSON.parse(process.env.GA4_PROPERTY_IDS))) {
        const normalized = normalizePropertyId(property);
        if (normalized) properties[siteId] = normalized;
      }
    } catch (error) {
      configWarnings.push(`ignoring invalid GA4_PROPERTY_IDS: ${safeError(error)}`);
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GA4_PROPERTY_ID_") || !value?.trim()) continue;
    const siteId = parseSiteIdFromEnvKey(key);
    if (siteId) properties[siteId] = normalizePropertyId(value);
  }
  return properties;
}

async function readGa4(siteUrl, propertyId, credentials, startDate, endDate) {
  const token = await accessToken(credentials, "https://www.googleapis.com/auth/analytics.readonly");
  const response = await googleJson(
    `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`,
    token,
    {
      method: "POST",
      body: JSON.stringify({
        dateRanges: [{ startDate, endDate }],
        metrics: [
          { name: "sessions" },
          { name: "totalUsers" },
          { name: "screenPageViews" },
        ],
      }),
    },
  );
  const values = response.rows?.[0]?.metricValues?.map((item) => Number(item.value || 0)) || [];
  const [sessions = null, users = null, pageviews = null] = values;
  return {
    status: "CONNECTED",
    source: `Google Analytics 4 (${siteUrl || propertyId})`,
    sessions,
    users,
    pageviews,
  };
}

export async function main() {
  const startDate = isoDateDaysAgo(LOOKBACK_DAYS);
  const endDate = today();
  const visibility = JSON.parse(await fs.readFile(VISIBILITY_FILE, "utf8"));
  const sites = (visibility.sites || []).map((site) => ({ site: site.site, domain: site.domain }));
  const report = {
    mode: "LIVE",
    generated_at: new Date().toISOString(),
    date_range: { start_date: startDate, end_date: endDate },
    sites: [],
    data_sources: {
      google_ranking: { connected: false, source: "Google Search Console API" },
      indexed_pages: { connected: false, source: "Google Search Console Sitemaps API" },
      traffic: { connected: false, source: "Google Analytics 4 API" },
    },
  };

  let credentials;
  let token = null;
  let siteEntries = [];
  let accountError = null;
  try {
    credentials = await loadGoogleCredentials();
    token = await accessToken(credentials, "https://www.googleapis.com/auth/webmasters.readonly");
    const accountSites = await googleJson("https://www.googleapis.com/webmasters/v3/sites", token);
    siteEntries = accountSites.siteEntry || [];
    report.account_sites = siteEntries.map((entry) => ({
      siteUrl: entry.siteUrl,
      permissionLevel: entry.permissionLevel,
    }));
  } catch (error) {
    accountError = safeError(error);
    report.auth_error = accountError;
  }

  for (const site of sites) {
    let googleState = defaultGoogleState("NOT_CONFIGURED");
    let indexingState = { status: "NOT_CONFIGURED", submitted_urls: null, indexed_urls: null };

    if (!token) {
      googleState = defaultGoogleState(accountError ? "ACCESS_DENIED" : "NOT_CONFIGURED", accountError);
      indexingState = { status: accountError ? "ACCESS_DENIED" : "NOT_CONFIGURED", error: accountError };
    } else {
      const property = pickProperty(site, siteEntries);
      if (!property && siteEntries.length === 0) {
        const message =
          "service account has no Search Console properties; add it as an Owner of the property";
        googleState = defaultGoogleState("ACCESS_DENIED", message);
        indexingState = { status: "ACCESS_DENIED", error: message };
      } else {
        const propertyUrl = property
          || process.env[`GSC_SITE_URL_${site.site.toUpperCase().replace(/-/g, "_")}`]
          || `https://${site.domain}/`;
        try {
          googleState = { ...await readRanking(propertyUrl, token, startDate, endDate), property: propertyUrl };
        } catch (error) {
          googleState = defaultGoogleState("API_ERROR", safeError(error));
        }
        try {
          indexingState = await readIndexing(propertyUrl, token);
        } catch (error) {
          indexingState = { status: "API_ERROR", error: safeError(error) };
        }
      }
    }

    let trafficState = {
      status: "NOT_CONFIGURED",
      source: "Google Analytics 4 API",
      sessions: null,
      users: null,
      pageviews: null,
    };
    const propertyId = ga4Properties(sites.map((item) => item.site))[site.site];
    if (propertyId && credentials) {
      try {
        trafficState = await readGa4(site.domain, propertyId, credentials, startDate, endDate);
      } catch (error) {
        trafficState = {
          status: "API_ERROR",
          source: `Google Analytics 4 (${propertyId})`,
          error: safeError(error),
        };
      }
    } else if (googleState.status === "CONNECTED") {
      trafficState = {
        status: "SEARCH_CONSOLE_CLICKS",
        source: "Google Search Console clicks (not full sessions)",
        sessions: null,
        users: null,
        pageviews: null,
        google_clicks: googleState.clicks,
      };
    }

    report.sites.push({
      site: site.site,
      domain: site.domain,
      google: googleState,
      indexing: indexingState,
      traffic: trafficState,
    });
  }

  report.data_sources.google_ranking.connected = report.sites.some(
    (item) => item.google.status === "CONNECTED",
  );
  report.data_sources.indexed_pages.connected = report.sites.some(
    (item) => item.indexing.status === "CONNECTED",
  );
  report.data_sources.traffic.connected = report.sites.some(
    (item) => item.traffic.status === "CONNECTED" || item.traffic.status === "SEARCH_CONSOLE_CLICKS",
  );
  if (!report.data_sources.traffic.connected) {
    report.data_sources.traffic.note =
      "在 GitHub Variable GA4_SITES_JSON 中为该站点配置 propertyId（或配置 GA4_PROPERTY_ID_<SITE_ID>），即可接入完整访问量";
  }
  if (configWarnings.length) report.config_warnings = configWarnings;

  await fs.mkdir(STATE, { recursive: true });
  await fs.writeFile(GOOGLE_METRICS_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(
    `[google_metrics] ranking=${report.data_sources.google_ranking.connected} indexing=${report.data_sources.indexed_pages.connected} traffic=${report.data_sources.traffic.connected}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (error) => {
    const message = safeError(error);
    const fallback = {
      mode: "ERROR",
      generated_at: new Date().toISOString(),
      error: message,
      sites: [],
      data_sources: {
        google_ranking: { connected: false, source: "Google Search Console API", note: message },
        indexed_pages: { connected: false, source: "Google Search Console Sitemaps API", note: message },
        traffic: { connected: false, source: "Google Analytics 4 API", note: message },
      },
    };
    await fs.mkdir(STATE, { recursive: true });
    await fs.writeFile(GOOGLE_METRICS_FILE, JSON.stringify(fallback, null, 2) + "\n", "utf8");
    console.error(`[google_metrics] ${message}`);
    process.exitCode = 1;
  });
}
