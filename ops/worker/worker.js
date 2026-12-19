const SITE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && url.pathname === "/lead") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    if (url.pathname === "/api/status") {
      return json({ ok: true, service: "site-factory-ops" });
    }

    if (url.pathname === "/lead" && request.method === "POST") {
      return handleLead(request, env);
    }

    if (url.pathname === "/api/leads") {
      if (!authorized(request, env)) {
        return json({ error: "admin key required" }, 401);
      }
      return listLeads(env);
    }

    if (url.pathname === "/api/metrics") {
      if (!authorized(request, env)) {
        return json({ error: "admin key required" }, 401);
      }
      if (request.method === "GET") {
        return listMetrics(env);
      }
      if (request.method === "POST") {
        return saveMetrics(request, env);
      }
    }

    if (url.pathname === "/api/reviews" || url.pathname.startsWith("/api/reviews/") || url.pathname.startsWith("/r/")) {
      return handleReviews(request, env, url);
    }

    if (url.pathname === "/admin") {
      return adminPage(env);
    }

    return json({ error: "not found" }, 404);
  },
};

function authorized(request, env) {
  const supplied = request.headers.get("X-Admin-Key") || "";
  const expected = env.OPS_ADMIN_KEY || "";
  if (!expected || supplied.length !== expected.length) return false;
  const suppliedBytes = new TextEncoder().encode(supplied);
  const expectedBytes = new TextEncoder().encode(expected);
  let mismatch = 0;
  for (let index = 0; index < expectedBytes.length; index += 1) {
    mismatch |= suppliedBytes[index] ^ expectedBytes[index];
  }
  return mismatch === 0;
}

async function handleLead(request, env) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad request" }, 400, true);
  }

  const site = String(data.site || "").trim().slice(0, 60);
  const name = String(data.name || "").trim().slice(0, 80);
  const email = String(data.email || "").trim().slice(0, 120);
  const message = String(data.message || "").trim().slice(0, 2000);

  if (!SITE_RE.test(site) || site.length > 40 || !name || !EMAIL_RE.test(email) || message.length < 5) {
    return json({ error: "invalid lead" }, 422, true);
  }

  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const id = crypto.randomUUID();
  const record = { id, at: now, site, name, email, message };
  await env.LEADS.put(`lead:${Date.now()}:${id}`, JSON.stringify(record));
  return json({ ok: true }, 200, true);
}

async function listLeads(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.LEADS.list({ cursor });
    keys.push(...page.keys.map((item) => item.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const records = [];
  for (const key of keys.reverse()) {
    const value = await env.LEADS.get(key);
    if (!value) continue;
    try {
      records.push(JSON.parse(value));
    } catch {
      // Ignore malformed legacy records rather than failing the whole admin API.
    }
  }
  return json({ count: records.length, leads: records });
}

async function adminPage(env) {
  const enabled = Boolean(env.OPS_ADMIN_KEY);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Site Factory Ops</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#f5f7fa;color:#182839}
    main{max-width:1100px;margin:0 auto;padding:32px 24px 48px}
    h1{font-size:26px;margin:0 0 20px}
    header{display:flex;gap:10px;margin-bottom:20px}
    input{min-height:38px;padding:0 10px;border:1px solid #c9d5df;border-radius:8px;flex:1}
    button{border:0;background:#127bbf;color:#fff;border-radius:8px;padding:0 18px;cursor:pointer}
    table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #d8e2ea;border-radius:8px;overflow:hidden}
    th,td{padding:12px;border-bottom:1px solid #e5edf2;text-align:left;vertical-align:top}
    th{font-size:13px;color:#5d7386}
    td{font-size:14px;line-height:1.5}
    .status{font-size:14px;color:#465f72;margin:0 0 16px}
    .tabs{display:flex;gap:10px;margin-bottom:20px}
    .tab{padding:8px 16px;border-radius:8px;background:#e6eef5;color:#456;text-decoration:none;font-weight:700;font-size:14px}
    .tab.active{background:#127bbf;color:#fff}
    .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:14px;margin-bottom:22px}
    .card{background:#fff;border:1px solid #d8e2ea;border-radius:10px;padding:16px}
    .card span{display:block;font-size:13px;color:#5d7386;margin-bottom:8px}
    .card b{font-size:22px;line-height:1.1}
    .card small{color:#5d7386}
    .pill{display:inline-block;padding:2px 8px;border-radius:999px;background:#e6eef5;color:#456;font-size:12px}
    .good{background:#d9f2e5;color:#197149}
    .warn{background:#fff1d4;color:#8b6300}
    .bad{background:#f7dede;color:#a02828}
    .panel{margin-bottom:22px}
    .panel h2{font-size:19px;margin:0 0 10px}
    .sources{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
    .source{background:#fff;border:1px solid #d8e2ea;border-radius:8px;padding:14px}
    .source b{display:block;margin-bottom:6px}
    .source small{display:block;color:#5d7386;margin-top:6px}
    section{display:none}
    section.active{display:block}
  </style>
</head>
<body>
<main>
  <h1>Site Factory 后台</h1>
  <nav class="tabs" aria-label="后台模块">
    <a class="tab active" href="#metrics" data-view="metrics">数据看板</a>
    <a class="tab" href="#leads" data-view="leads">询盘收件箱</a>
  </nav>

  <section id="metrics" class="active">
    <div class="cards" id="metric-cards"></div>
    <div class="panel">
      <h2>站点数据</h2>
      <table><thead><tr><th>站点</th><th>SEO / GEO 分数</th><th>线上状态</th><th>Google 排名</th><th>收录量</th><th>访问量</th><th>GEO 文件</th><th>IndexNow</th></tr></thead><tbody id="metrics-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>Google 数据明细</h2>
      <table><thead><tr><th>站点</th><th>GSC 点击 / 展现 / CTR / 均排</th><th>GA4 访问 / 用户 / 浏览</th><th>数据源</th></tr></thead><tbody id="google-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>上线流程 / 待确认事项</h2>
      <table><thead><tr><th>站点</th><th>状态</th><th>阶段</th><th>说明</th></tr></thead><tbody id="onboarding-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>Google 热门搜索词</h2>
      <table><thead><tr><th>站点</th><th>搜索词</th><th>平均排名</th><th>展示</th><th>点击</th></tr></thead><tbody id="query-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>GEO 文件变化</h2>
      <table><thead><tr><th>日期</th><th>站点</th><th>文件</th><th>状态</th></tr></thead><tbody id="geo-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>历史趋势</h2>
      <table><thead><tr><th>日期</th><th>SEO / GEO 均分</th><th>线上站点</th><th>GEO 变化</th></tr></thead><tbody id="history-rows"></tbody></table>
    </div>
    <div class="panel">
      <h2>数据源状态</h2>
      <div class="sources" id="source-cards"></div>
    </div>
  </section>

  <section id="leads">
  <header>
    <input id="adminKey" type="password" placeholder="管理员密钥">
    <button id="load">加载数据</button>
  </header>
  <p id="status" class="status">${enabled ? "输入管理员密钥后加载数据。" : "未配置 OPS_ADMIN_KEY。"}</p>
  <table><thead><tr><th>时间</th><th>站点</th><th>姓名</th><th>邮箱</th><th>留言</th></tr></thead><tbody id="rows"></tbody></table>
  </section>
</main>
<script>
const escapeHtml = value => String(value ?? '').replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));
const pill = (text, type) => '<span class="pill ' + (type || '') + '">' + escapeHtml(text) + '</span>';
const waiting = () => pill('待接入', 'warn');
const number = value => value === null || value === undefined ? '--' : String(value);
const rounded = value => value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10;
const rankingCell = site => rounded(site.google?.average_position) !== null
  ? rounded(site.google.average_position)
  : waiting();
const indexingCell = site => site.indexing?.indexed_urls !== null && site.indexing?.indexed_urls !== undefined
  ? number(site.indexing.indexed_urls) + ' / ' + number(site.indexing.submitted_urls)
  : waiting();
const trafficCell = site => {
  if (site.traffic?.status === 'CONNECTED') return number(site.traffic.sessions) + ' 访问 / ' + number(site.traffic.users) + ' 用户';
  if (site.traffic?.status === 'SEARCH_CONSOLE_CLICKS') return number(site.traffic.google_clicks) + ' Google 点击';
  return waiting();
};

function renderGoogleRows(sites) {
  const rows = (sites || []).map(site => {
    const g = site.google || {};
    const t = site.traffic || {};
    const ctr = g.ctr === null || g.ctr === undefined ? '--' : (Math.round(Number(g.ctr) * 1000) / 10) + '%';
    const gsc = g.status === 'CONNECTED'
      ? number(g.clicks) + ' 点击 / ' + number(g.impressions) + ' 展现 / ' + ctr + ' / 均排 ' + number(rounded(g.average_position))
      : (g.status || 'NOT_CONNECTED');
    const ga4 = t.status === 'CONNECTED'
      ? number(t.sessions) + ' 访问 / ' + number(t.users) + ' 用户 / ' + number(t.pageviews) + ' 浏览'
      : (t.status || 'NOT_CONFIGURED');
    const src = [t.source, g.property ? 'GSC: ' + g.property : ''].filter(Boolean).join(' · ');
    return '<tr><td>' + escapeHtml(site.site) + '</td><td>' + escapeHtml(gsc) + '</td><td>' + escapeHtml(ga4) + '</td><td>' + escapeHtml(src) + '</td></tr>';
  });
  return rows.length ? rows.join('') : '<tr><td colspan="4">等待 Google 数据推送</td></tr>';
}

function renderOnboardingRows(onboarding) {
  const data = onboarding || {};
  const rows = [];
  for (const site of data.sites || []) {
    const next = site.next ? site.next.id + ' · ' + site.next.status : '全部完成';
    const detail = site.next && site.next.detail ? site.next.detail : (site.live_url || site.domain || '');
    rows.push('<tr><td>' + escapeHtml(site.site) + '</td><td>' + pill(site.ready ? '已就绪' : '进行中', site.ready ? 'good' : 'warn') + '</td><td>' + escapeHtml(next) + '</td><td>' + escapeHtml(detail) + '</td></tr>');
  }
  for (const item of data.pending_confirmations || []) {
    rows.push('<tr><td>' + escapeHtml(item.site) + '</td><td>' + pill('待确认', 'warn') + '</td><td>' + escapeHtml(item.stage) + '</td><td>' + escapeHtml((item.detail || '') + (item.confirm_id ? ' · 确认项: ' + item.confirm_id : '')) + '</td></tr>');
  }
  for (const item of data.blocked || []) {
    rows.push('<tr><td>' + escapeHtml(item.site) + '</td><td>' + pill('阻塞', 'bad') + '</td><td>' + escapeHtml(item.stage) + '</td><td>' + escapeHtml(item.detail || '') + '</td></tr>');
  }
  return rows.length ? rows.join('') : '<tr><td colspan="4">暂无上线流程记录</td></tr>';
}

function renderMetrics(data) {
  const latest = data.latest;
  const history = data.history || [];
  if (!latest) {
    document.getElementById('metric-cards').innerHTML = '<article class="card"><span>状态</span><b>暂无快照</b></article>';
    document.getElementById('metrics-rows').innerHTML = '<tr><td colspan="8">等待每日任务推送数据</td></tr>';
    document.getElementById('google-rows').innerHTML = '<tr><td colspan="4">等待 Google 数据推送</td></tr>';
    document.getElementById('onboarding-rows').innerHTML = '<tr><td colspan="4">暂无上线流程记录</td></tr>';
    document.getElementById('geo-rows').innerHTML = '<tr><td colspan="4">暂无 GEO 文件记录</td></tr>';
    document.getElementById('history-rows').innerHTML = '<tr><td colspan="4">暂无历史趋势</td></tr>';
    document.getElementById('source-cards').innerHTML = '';
    return;
  }
  const network = latest.network || {};
  const sources = latest.data_sources || {};
  const cards = [
    ['SEO / GEO 均分', network.seo_score_average ?? '--', '今日自动审计'],
    ['线上站点', (network.live_sites ?? '--') + ' / ' + (network.total_sites ?? '--'), 'HTTP 拨测'],
    ['Google 排名', sources.google_ranking?.connected ? '已接入' : '待授权', sources.google_ranking?.source || 'Search Console'],
    ['收录量', sources.indexed_pages?.connected ? '已接入' : '待授权', sources.indexed_pages?.source || 'Search Console'],
    ['访问量', sources.traffic?.connected ? '已接入' : '待授权', sources.traffic?.source || 'Analytics'],
    ['GEO 文件', (network.geo_changed_files || []).length + ' 个变化', 'sitemap / robots / llms'],
  ];
  document.getElementById('metric-cards').innerHTML = cards.map(([label, value, note]) => '<article class="card"><span>' + escapeHtml(label) + '</span><b>' + escapeHtml(value) + '</b><small>' + escapeHtml(note || '') + '</small></article>').join('');
  document.getElementById('metrics-rows').innerHTML = latest.sites.map(site => {
    const online = site.monitor?.ok === true;
    const geo = site.geo?.changed_files?.length ? site.geo.changed_files.length + ' 个变化' : (site.geo?.status === 'baseline' ? '基线' : '无变化');
    return '<tr><td>' + escapeHtml(site.site) + '</td><td>' + escapeHtml((site.seo_score ?? '--') + ' / ' + (site.seo_grade || '--')) + '</td><td>' + pill(online ? '在线' : '异常', online ? 'good' : 'bad') + '</td><td>' + rankingCell(site) + '</td><td>' + indexingCell(site) + '</td><td>' + trafficCell(site) + '</td><td>' + escapeHtml(geo) + '</td><td>' + escapeHtml(site.indexnow?.status || '--') + '</td></tr>';
  }).join('');
  document.getElementById('google-rows').innerHTML = renderGoogleRows(latest.sites);
  document.getElementById('onboarding-rows').innerHTML = renderOnboardingRows(latest.onboarding);
  const topQueries = latest.sites
    .flatMap(site => (site.google?.top_queries || []).map(item => ({ ...item, site: site.site })))
    .sort((left, right) => (right.impressions || 0) - (left.impressions || 0))
    .slice(0, 10);
  document.getElementById('query-rows').innerHTML = topQueries.length
    ? topQueries.map(item => '<tr><td>' + escapeHtml(item.site) + '</td><td>' + escapeHtml(item.query) + '</td><td>' + escapeHtml(number(rounded(item.position))) + '</td><td>' + escapeHtml(number(item.impressions)) + '</td><td>' + escapeHtml(number(item.clicks)) + '</td></tr>').join('')
    : '<tr><td colspan="5">等待 Google API 返回搜索词</td></tr>';
  const geoChanges = latest.sites.flatMap(site => (site.geo?.files || []).filter(file => file.changed).map(file => ({site: site.site, file})));
  document.getElementById('geo-rows').innerHTML = geoChanges.length ? geoChanges.map(item => '<tr><td>' + escapeHtml(latest.date) + '</td><td>' + escapeHtml(item.site) + '</td><td>' + escapeHtml(item.file.name) + '</td><td>' + pill('变化', 'warn') + '</td></tr>').join('') : '<tr><td>' + escapeHtml(latest.date) + '</td><td>全部站点</td><td>GEO 文件</td><td>' + pill('无变化', 'good') + '</td></tr>';
  document.getElementById('history-rows').innerHTML = history.slice(-10).reverse().map(item => '<tr><td>' + escapeHtml(item.date) + '</td><td>' + escapeHtml(item.network?.seo_score_average ?? '--') + '</td><td>' + escapeHtml((item.network?.live_sites ?? '--') + ' / ' + (item.network?.total_sites ?? '--')) + '</td><td>' + escapeHtml((item.network?.geo_changed_files || []).length + ' 个') + '</td></tr>').join('');
  const sourceRows = [
    ['SEO / GEO 分数', sources.seo_score?.connected, sources.seo_score?.source || ''],
    ['GEO 文件变化', sources.geo_files?.connected, sources.geo_files?.source || ''],
    ['Google 排名', sources.google_ranking?.connected, sources.google_ranking?.source || 'Search Console'],
    ['收录量', sources.indexed_pages?.connected, sources.indexed_pages?.source || 'Search Console'],
    ['访问量', sources.traffic?.connected, sources.traffic?.source || 'Analytics'],
  ];
  document.getElementById('source-cards').innerHTML = sourceRows.map(([name, connected, source]) => '<article class="source"><b>' + escapeHtml(name) + '</b>' + pill(connected ? '已接入' : '待授权', connected ? 'good' : 'warn') + '<small>' + escapeHtml(source) + '</small></article>').join('');
}

async function loadAll() {
  const key = sessionStorage.getItem('siteFactoryOpsKey') || document.getElementById('adminKey').value;
  const status = document.getElementById('status');
  const rows = document.getElementById('rows');
  if (!key) {
    status.textContent = '请输入管理员密钥。';
    return;
  }
  sessionStorage.setItem('siteFactoryOpsKey', key);
  rows.textContent = '';
  status.textContent = '加载数据中...';
  try {
    const [metricsResponse, leadsResponse] = await Promise.all([
      fetch('/api/metrics', { headers: { 'X-Admin-Key': key } }),
      fetch('/api/leads', { headers: { 'X-Admin-Key': key } }),
    ]);
    const metrics = await metricsResponse.json();
    const leads = await leadsResponse.json();
    if (!metricsResponse.ok || !leadsResponse.ok) throw new Error(metrics.error || leads.error || '加载失败');
    renderMetrics(metrics);
    rows.innerHTML = (leads.leads || []).map(lead => {
      const cells = [lead.at, lead.site, lead.name, lead.email, lead.message];
      return '<tr>' + cells.map(value => '<td>' + String(value || '').replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c])) + '</td>').join('') + '</tr>';
    }).join('');
    status.textContent = '数据已更新。';
  } catch (error) {
    status.textContent = error.message;
  }
}

document.getElementById('load').addEventListener('click', loadAll);
document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', event => {
  event.preventDefault();
  const view = tab.dataset.view;
  document.querySelectorAll('.tab').forEach(item => item.classList.toggle('active', item === tab));
  document.querySelectorAll('section').forEach(section => section.classList.toggle('active', section.id === view));
  location.hash = view;
}));

const initialView = location.hash === '#leads' ? 'leads' : 'metrics';
document.querySelectorAll('.tab').forEach(item => item.classList.toggle('active', item.dataset.view === initialView));
document.querySelectorAll('section').forEach(section => section.classList.toggle('active', section.id === initialView));
const savedKey = sessionStorage.getItem('siteFactoryOpsKey');
if (savedKey) {
  document.getElementById('adminKey').value = savedKey;
  loadAll();
}
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
  });
}

// ---------------------------------------------------------------------------
// SEO review confirm flow (layer 2): AI proposals → DingTalk link → 同意/不用改
// KV layout: review:<id> → { id, token, created_at, date, site, summary, items:[...] }
//   item = { id, route, current:{title,description}, proposed:{title,description},
//            reason, risk, risk_reasons, decision:null|"approve"|"reject", decided_at, applied, applied_at }
// ---------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const REVIEW_PREFIX = "review:";
const REVIEW_ID_RE = /^rv-\d{8}-[a-f0-9]{6}$/;
const REVIEW_MAX_ITEMS = 20;
const REVIEW_TTL_SECONDS = 60 * 60 * 24 * 30;

function reviewId() {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `rv-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${hex}`;
}

function reviewToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function tokenMatches(supplied, expected) {
  const a = String(supplied || "");
  const b = String(expected || "");
  if (!b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cleanStr(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function reviewStatus(record) {
  const items = record.items || [];
  if (items.length && items.every((it) => it.applied)) return "done";
  if (items.length && items.every((it) => it.decision)) return "decided";
  return "open";
}

function publicReview(record) {
  const { token, ...rest } = record;
  return { ...rest, status: reviewStatus(record) };
}

async function handleReviews(request, env, url) {
  const pathname = url.pathname;
  if (pathname === "/api/reviews") {
    if (!authorized(request, env)) return json({ error: "admin key required" }, 401);
    if (request.method === "POST") return createReview(request, env, url);
    if (request.method === "GET") return listReviews(env);
    return json({ error: "method not allowed" }, 405);
  }
  const appliedMatch = /^\/api\/reviews\/([^/]+)\/applied$/.exec(pathname);
  if (appliedMatch) {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (!authorized(request, env)) return json({ error: "admin key required" }, 401);
    return markReviewApplied(request, env, decodeURIComponent(appliedMatch[1]));
  }
  const itemMatch = /^\/api\/reviews\/([^/]+)\/item$/.exec(pathname);
  if (itemMatch) {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    return decideReviewItem(request, env, decodeURIComponent(itemMatch[1]));
  }
  const pageMatch = /^\/r\/([^/]+)$/.exec(pathname);
  if (pageMatch) {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    return reviewPage(env, decodeURIComponent(pageMatch[1]), url.searchParams.get("t") || "");
  }
  return json({ error: "not found" }, 404);
}

async function createReview(request, env, url) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }
  const site = cleanStr(data?.site, 60);
  if (!SITE_RE.test(site) || site.length > 40) return json({ error: "invalid site" }, 422);
  const rawItems = Array.isArray(data?.items) ? data.items.slice(0, REVIEW_MAX_ITEMS) : [];
  const items = [];
  for (const raw of rawItems) {
    const route = cleanStr(raw?.route, 300);
    if (!route.startsWith("/")) continue;
    const proposed = {};
    for (const field of ["title", "description"]) {
      const value = cleanStr(raw?.proposed?.[field], 400);
      if (value) proposed[field] = value;
    }
    if (!proposed.title && !proposed.description) continue;
    items.push({
      id: `i${items.length + 1}`,
      route,
      current: {
        title: cleanStr(raw?.current?.title, 400),
        description: cleanStr(raw?.current?.description, 400),
      },
      proposed,
      reason: cleanStr(raw?.reason, 400),
      risk: raw?.risk === "low" ? "low" : "confirm",
      risk_reasons: Array.isArray(raw?.risk_reasons)
        ? raw.risk_reasons.slice(0, 6).map((x) => cleanStr(x, 60)).filter(Boolean)
        : [],
      decision: null,
      decided_at: null,
      applied: false,
      applied_at: null,
    });
  }
  if (!items.length) return json({ error: "no valid items" }, 422);
  const id = reviewId();
  const token = reviewToken();
  const now = new Date().toISOString();
  const record = {
    id,
    token,
    created_at: now,
    date: cleanStr(data?.date, 20) || now.slice(0, 10),
    site,
    summary: cleanStr(data?.summary, 400),
    items,
  };
  await env.LEADS.put(`${REVIEW_PREFIX}${id}`, JSON.stringify(record), { expirationTtl: REVIEW_TTL_SECONDS });
  return json({ ok: true, id, token, url: `${url.origin}/r/${id}?t=${token}` }, 201);
}

async function listReviews(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.LEADS.list({ prefix: REVIEW_PREFIX, cursor });
    keys.push(...page.keys.map((item) => item.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const records = [];
  for (const key of keys) {
    const value = await env.LEADS.get(key);
    if (!value) continue;
    try {
      records.push(JSON.parse(value));
    } catch {
      // ignore malformed review records
    }
  }
  records.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const reviews = records.slice(0, 60).map(publicReview);
  return json({ count: reviews.length, reviews });
}

async function decideReviewItem(request, env, id) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }
  if (!REVIEW_ID_RE.test(id)) return json({ error: "not found" }, 404);
  const key = `${REVIEW_PREFIX}${id}`;
  const raw = await env.LEADS.get(key);
  if (!raw) return json({ error: "not found" }, 404);
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return json({ error: "corrupt record" }, 500);
  }
  if (!tokenMatches(data?.token, record.token)) return json({ error: "invalid token" }, 403);
  const action = data?.action;
  if (action !== "approve" && action !== "reject") return json({ error: "invalid action" }, 422);
  const targetId = String(data?.itemId || "");
  const now = new Date().toISOString();
  let changed = 0;
  for (const item of record.items || []) {
    if (item.applied || item.decision) continue;
    if (targetId === "*" || item.id === targetId) {
      item.decision = action;
      item.decided_at = now;
      changed += 1;
    }
  }
  if (changed) {
    await env.LEADS.put(key, JSON.stringify(record), { expirationTtl: REVIEW_TTL_SECONDS });
  }
  return json({
    ok: true,
    changed,
    status: reviewStatus(record),
    decisions: Object.fromEntries((record.items || []).map((it) => [it.id, it.decision || null])),
  });
}

async function markReviewApplied(request, env, id) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }
  if (!REVIEW_ID_RE.test(id)) return json({ error: "not found" }, 404);
  const key = `${REVIEW_PREFIX}${id}`;
  const raw = await env.LEADS.get(key);
  if (!raw) return json({ error: "not found" }, 404);
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return json({ error: "corrupt record" }, 500);
  }
  const ids = Array.isArray(data?.applied) ? data.applied.map(String) : [];
  const now = new Date().toISOString();
  let changed = 0;
  for (const item of record.items || []) {
    if (!item.applied && ids.includes(item.id)) {
      item.applied = true;
      item.applied_at = now;
      changed += 1;
    }
  }
  if (changed) {
    await env.LEADS.put(key, JSON.stringify(record), { expirationTtl: REVIEW_TTL_SECONDS });
  }
  return json({ ok: true, changed, status: reviewStatus(record) });
}

const REVIEW_PAGE_CSS = `
  *{box-sizing:border-box}
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f5f7fa;color:#182839;line-height:1.65}
  main{max-width:820px;margin:0 auto;padding:28px 16px 56px}
  h1{font-size:22px;margin:0 0 6px}
  .sub{color:#5d7386;font-size:13px;margin:0 0 18px}
  .banner{background:#e8f6ef;border:1px solid #b6e2cc;color:#145c3a;border-radius:10px;padding:12px 14px;font-size:14px;margin:0 0 18px}
  .summary{background:#fff;border:1px solid #d8e2ea;border-radius:10px;padding:14px 16px;margin:0 0 18px;font-size:14px;white-space:pre-wrap}
  .bulk{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 18px}
  .item{background:#fff;border:1px solid #d8e2ea;border-radius:12px;padding:16px;margin:0 0 14px}
  .item.decided{opacity:.62}
  .item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
  code{background:#eef3f8;border-radius:6px;padding:2px 7px;font-size:12.5px;word-break:break-all}
  .badge{font-size:12px;border-radius:999px;padding:2px 9px;background:#fdeecd;color:#8a5200}
  .badge.low{background:#e3f4ec;color:#146341}
  .reason{font-size:13.5px;color:#41586b;margin:0 0 10px}
  .diff{margin:8px 0 0;font-size:14px}
  .field{font-size:12px;color:#5d7386;margin-bottom:2px}
  .old{color:#74879a;text-decoration:line-through}
  .new{font-weight:700;color:#0a2a4a;margin-top:2px}
  .actions{display:flex;gap:10px;margin-top:14px}
  button{font:inherit;border:0;border-radius:8px;padding:9px 18px;cursor:pointer;background:#127bbf;color:#fff;font-weight:600}
  button.ghost{background:#e6eef5;color:#2c4258}
  button:disabled{opacity:.5;cursor:default}
  .done-note{font-size:13.5px;font-weight:600;color:#146341;margin-top:10px}
  .foot{font-size:12.5px;color:#5d7386;margin-top:22px}
  .err{background:#fde8e8;border:1px solid #f3b9b9;color:#8a1f1f;border-radius:10px;padding:14px;font-size:14px}
`;

function reviewPageShell({ title, body, script = "" }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>${REVIEW_PAGE_CSS}</style>
</head>
<body>
<main>
${body}
</main>
${script ? `<script>${script}</script>` : ""}
</body>
</html>`;
}

function reviewDiffRow(label, oldValue, newValue) {
  if (!newValue) return "";
  const oldHtml = oldValue
    ? `<div class="old">${escapeHtml(oldValue)}</div>`
    : `<div class="old">（当前为空）</div>`;
  return `<div class="diff"><div class="field">${escapeHtml(label)}</div>${oldHtml}<div class="new">${escapeHtml(newValue)}</div></div>`;
}

function reviewDecisionText(decision) {
  if (decision === "approve") return "已同意，等待自动应用";
  if (decision === "reject") return "已标记不用改";
  return "";
}

function reviewPage(env, id, token) {
  return (async () => {
    const fail = (status, message) =>
      new Response(
        reviewPageShell({ title: "链接无效", body: `<h1>链接无效或已过期</h1><div class="err">${escapeHtml(message)}</div>` }),
        { status, headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } },
      );
    if (!REVIEW_ID_RE.test(id)) return fail(404, "找不到这条修改建议。");
    const raw = await env.LEADS.get(`${REVIEW_PREFIX}${id}`);
    if (!raw) return fail(404, "确认记录不存在，可能已过期。");
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return fail(500, "确认记录损坏，请联系管理员。");
    }
    if (!tokenMatches(token, record.token)) return fail(403, "确认链接缺少有效凭证，请从钉钉消息里重新打开。");

    const items = Array.isArray(record.items) ? record.items : [];
    const allDecided = items.length > 0 && items.every((it) => it.decision);
    const allApplied = items.length > 0 && items.every((it) => it.applied);
    const pendingCount = items.filter((it) => !it.decision).length;

    const cards = items
      .map((item) => {
        const decided = Boolean(item.decision);
        const badge = item.risk === "low"
          ? '<span class="badge low">低风险</span>'
          : '<span class="badge">需你确认</span>';
        const reasons = (item.risk_reasons || []).length
          ? `<div class="reason">为何需确认：${escapeHtml((item.risk_reasons || []).join("、"))}</div>`
          : "";
        const reasonLine = item.reason ? `<p class="reason">原因：${escapeHtml(item.reason)}</p>` : "";
        const diffs = [
          reviewDiffRow("标题", item.current?.title || "", item.proposed?.title || ""),
          reviewDiffRow("描述", item.current?.description || "", item.proposed?.description || ""),
        ].join("");
        const actions = decided
          ? `<div class="done-note">${escapeHtml(reviewDecisionText(item.decision))}</div>`
          : `<div class="actions"><button data-item="${escapeHtml(item.id)}" data-action="approve">同意修改</button><button class="ghost" data-item="${escapeHtml(item.id)}" data-action="reject">不用改</button></div>`;
        return `<section class="item${decided ? " decided" : ""}" data-item="${escapeHtml(item.id)}">
  <div class="item-head"><code>${escapeHtml(item.route)}</code>${badge}</div>
  ${reasonLine}${reasons}${diffs}${actions}
</section>`;
      })
      .join("\n");

    const banner = allApplied
      ? '<div class="banner">已全部处理并应用。修改会在下一次每日发布时上线（若已触发构建则很快生效）。</div>'
      : allDecided
        ? '<div class="banner">已全部处理。同意项最多约 1 小时自动应用，当晚 21:00 随每日发布上线。</div>'
        : `<div class="banner">共 ${items.length} 处修改建议，还有 ${pendingCount} 处等你确认。同意后会写入站点内容源并自动发布上线。</div>`;

    const bulk = allDecided
      ? ""
      : '<div class="bulk"><button id="approve-all">全部同意</button><button id="reject-all" class="ghost">全部不用改</button></div>';

    const body = `<h1>Site Factory 修改确认</h1>
<p class="sub">站点：${escapeHtml(record.site)} · 生成日期：${escapeHtml(record.date || "")} · 编号：${escapeHtml(record.id)}</p>
${banner}
${record.summary ? `<div class="summary">${escapeHtml(record.summary)}</div>` : ""}
${bulk}
${cards}
<p class="foot">点「同意修改」后，系统会自动把新标题/描述写入站点内容并重新发布；点「不用改」则保持原样。此页面链接仅用于本次确认，请勿转发。</p>`;

    const script = `
const REVIEW_ID = ${JSON.stringify(record.id).replace(/</g, "\\u003c")};
const TOKEN = ${JSON.stringify(record.token).replace(/</g, "\\u003c")};
function setCardState(itemId, action) {
  const cards = itemId === "*" ? Array.from(document.querySelectorAll(".item")) : [document.querySelector('.item[data-item="' + itemId + '"]')];
  for (const card of cards) {
    if (!card || card.classList.contains("decided") || card.classList.contains("busy")) continue;
    card.classList.add("decided");
    const actions = card.querySelector(".actions");
    if (actions) {
      const note = document.createElement("div");
      note.className = "done-note";
      note.textContent = action === "approve" ? "已同意，等待自动应用" : "已标记不用改";
      actions.replaceWith(note);
    }
  }
}
async function decide(itemId, action) {
  if (itemId === "*") {
    for (const b of document.querySelectorAll(".bulk button")) b.disabled = true;
  } else {
    for (const b of document.querySelectorAll('button[data-item="' + itemId + '"]')) b.disabled = true;
  }
  try {
    const res = await fetch("/api/reviews/" + REVIEW_ID + "/item", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN, itemId: itemId, action: action }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    setCardState(itemId, action);
    const pending = Object.values(data.decisions || {}).filter(function (v) { return !v; }).length;
    if (!pending) {
      const bulk = document.querySelector(".bulk");
      if (bulk) bulk.remove();
      const banner = document.querySelector(".banner");
      if (banner) banner.textContent = "已全部处理。同意项最多约 1 小时自动应用，当晚 21:00 随每日发布上线。";
    }
  } catch (error) {
    if (itemId === "*") {
      for (const b of document.querySelectorAll(".bulk button")) b.disabled = false;
    } else {
      for (const b of document.querySelectorAll('button[data-item="' + itemId + '"]')) b.disabled = false;
    }
    alert("提交失败：" + error.message + "\\n请检查网络后重试。");
  }
}
document.addEventListener("click", function (event) {
  const btn = event.target.closest("button[data-item]");
  if (btn) decide(btn.getAttribute("data-item"), btn.getAttribute("data-action"));
});
const approveAll = document.getElementById("approve-all");
const rejectAll = document.getElementById("reject-all");
if (approveAll) approveAll.addEventListener("click", function () { decide("*", "approve"); });
if (rejectAll) rejectAll.addEventListener("click", function () { decide("*", "reject"); });
`;

    return new Response(reviewPageShell({ title: `Site Factory 修改确认 · ${record.site}`, body, script }), {
      headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS },
    });
  })();
}

function json(value, status = 200, cors = false) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
  };
  if (cors) headers["Access-Control-Allow-Origin"] = "*";
  return new Response(JSON.stringify(value), { status, headers });
}

function metricsStore(env) {
  return env.METRICS || env.LEADS;
}

async function listMetrics(env) {
  const store = metricsStore(env);
  const [latestValue, historyValue] = await Promise.all([
    store.get("metrics:latest"),
    store.get("metrics:history"),
  ]);
  let latest = null;
  let history = [];
  try {
    latest = latestValue ? JSON.parse(latestValue) : null;
  } catch {
    latest = null;
  }
  try {
    history = historyValue ? JSON.parse(historyValue) : [];
    if (!Array.isArray(history)) history = [];
  } catch {
    history = [];
  }
  return json({
    count: latest ? 1 : 0,
    latest,
    history,
  });
}

async function saveMetrics(request, env) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }

  if (!data || data.mode === undefined || !Array.isArray(data.sites) || !data.network || !data.generated_at) {
    return json({ error: "invalid metrics payload" }, 422);
  }

  const store = metricsStore(env);
  const currentHistory = await store.get("metrics:history");
  const history = currentHistory ? JSON.parse(currentHistory) : [];
  const filteredHistory = history.filter(item => item.date !== data.date);
  filteredHistory.push({
    date: data.date,
    generated_at: data.generated_at,
    network: data.network,
    sites: data.sites.map(site => ({
      site: site.site,
      seo_score: site.seo_score,
      seo_grade: site.seo_grade,
      routes_total: site.routes?.total,
      monitor_ok: site.monitor?.ok,
      geo_status: site.geo?.status,
      geo_changed_files: site.geo?.changed_files || [],
      google_status: site.google?.status,
      google_average_position: site.google?.average_position,
      google_clicks: site.google?.clicks,
      indexing_status: site.indexing?.status,
      indexed_urls: site.indexing?.indexed_urls,
      traffic_status: site.traffic?.status,
      traffic_sessions: site.traffic?.sessions,
      traffic_users: site.traffic?.users,
    })),
  });
  const trimmedHistory = filteredHistory.slice(-120);

  await Promise.all([
    store.put("metrics:latest", JSON.stringify(data)),
    store.put("metrics:history", JSON.stringify(trimmedHistory)),
  ]);
  return json({ ok: true, date: data.date, history_count: trimmedHistory.length });
}
