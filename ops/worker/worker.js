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

    if (url.pathname === "/api/admin/products" || url.pathname === "/api/admin/articles") {
      return handleRepoAdmin(request, env, url);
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

// ---------------------------------------------------------------------------
// 后台「产品/文章上下架」：通过 GitHub Contents API 直接改客户仓库（纯网页操作）
// 仅在 Worker 配置了 OPS_GH_TOKEN + OPS_GH_REPO 时启用；只允许写这一个仓库。
// ---------------------------------------------------------------------------

const PRODUCT_STATUSES = new Set(["active", "hidden", "discontinued"]);
const SKU_LIKE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ARTICLE_OFFLINE_STATUSES = new Set(["paused", "unpublished"]);
const ARTICLE_PATH_RE = /^content\/drafts\/[a-z0-9][a-z0-9-]{0,39}\/[\w][\w.-]{0,119}\.md$/;
const CONFIG_PATH = "client.config.yaml";
const ARTICLES_DIR = "content/drafts/";
const ARTICLE_LIST_LIMIT = 80;

function ghRepoConfig(env) {
  const token = String(env.OPS_GH_TOKEN || "").trim();
  const repo = String(env.OPS_GH_REPO || "").trim();
  if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
  const branch = String(env.OPS_GH_BRANCH || "main").trim() || "main";
  return { token, repo, branch };
}

async function ghApi(env, repo, apiPath, init) {
  const response = await fetch(`https://api.github.com${apiPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${repo.token}`,
      Accept: init && init.raw ? "application/vnd.github.raw" : "application/vnd.github+json",
      "User-Agent": "site-factory-ops",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init && init.headers ? init.headers : {}),
    },
  });
  return response;
}

async function ghGetFile(repo, filePath) {
  const url = `/repos/${repo.repo}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(repo.branch)}`;
  const response = await ghApi(repo, repo.repo, url, { raw: true });
  if (!response.ok) return { ok: false, status: response.status, error: `GitHub 读取 ${filePath} 失败（${response.status}）` };
  return { ok: true, text: await response.text() };
}

async function ghPutFile(repo, filePath, text, sha, message) {
  const url = `/repos/${repo.repo}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`;
  const response = await ghApi(repo, repo.repo, url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      content: u8ToBase64(new TextEncoder().encode(text)),
      sha,
      branch: repo.branch,
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return { ok: false, status: response.status, error: `GitHub 写入 ${filePath} 失败（${response.status}）${detail.slice(0, 200)}` };
  }
  const data = await response.json().catch(() => ({}));
  return { ok: true, commitUrl: data?.commit?.html_url || "" };
}

async function ghGetFileSha(repo, filePath) {
  const url = `/repos/${repo.repo}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(repo.branch)}`;
  const response = await ghApi(repo, repo.repo, url, {});
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  return data?.sha || null;
}

function u8ToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function yamlUnquote(value) {
  const raw = String(value || "").trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

// 解析 client.config.yaml 的 products 列表（行级解析，兼容带引号/不带引号）
function parseClientProducts(yamlText) {
  const lines = String(yamlText || "").split(/\r?\n/);
  const products = [];
  let current = null;
  let itemIndent = -1;
  for (const line of lines) {
    const itemMatch = /^(\s*)-\s*sku:\s*(.*?)\s*$/.exec(line);
    if (itemMatch) {
      if (current) products.push(current);
      itemIndent = itemMatch[1].length;
      current = { sku: yamlUnquote(itemMatch[2]), name: "", status: "active", image: "" };
      continue;
    }
    if (!current) continue;
    const indent = line.length - line.trimStart().length;
    if (line.trim() && indent <= itemIndent) {
      products.push(current);
      current = null;
      itemIndent = -1;
      continue;
    }
    const fieldMatch = /^\s*(name|status|image):\s*(.*?)\s*$/.exec(line);
    if (fieldMatch && !line.trimStart().startsWith("-")) {
      const value = yamlUnquote(fieldMatch[2]);
      if (fieldMatch[1] === "name") current.name = value;
      else if (fieldMatch[1] === "status") current.status = value || "active";
      else if (fieldMatch[1] === "image") current.image = value;
    }
  }
  if (current) products.push(current);
  return products;
}

// 把某 sku 的 status 改为给定值；找不到返回 null，无需修改返回原文
function setProductStatusInYaml(yamlText, sku, status) {
  if (!PRODUCT_STATUSES.has(status)) return null;
  const lines = String(yamlText || "").split(/\r?\n/);
  let startIndex = -1;
  let endIndex = -1;
  let itemIndent = -1;
  let statusLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const itemMatch = /^(\s*)-\s*sku:\s*(.*?)\s*$/.exec(line);
    if (itemMatch) {
      if (yamlUnquote(itemMatch[2]) === sku) {
        startIndex = i;
        itemIndent = itemMatch[1].length;
        statusLine = -1;
      } else if (startIndex >= 0) {
        endIndex = i;
        break;
      }
      continue;
    }
    if (startIndex >= 0 && line.trim() && line.length - line.trimStart().length <= itemIndent) {
      endIndex = i;
      break;
    }
    if (startIndex >= 0 && /^\s*status:\s*/.test(line)) statusLine = i;
  }
  if (startIndex < 0) return null;
  if (endIndex < 0) endIndex = lines.length;
  const indent = " ".repeat(itemIndent + 2);
  if (statusLine >= 0) {
    lines[statusLine] = `${indent}status: ${status}`;
  } else {
    lines.splice(startIndex + 1, 0, `${indent}status: ${status}`);
  }
  return lines.join("\n");
}

// 解析文章 frontmatter 元信息
function parseArticleMeta(filePath, text) {
  const parts = filePath.split("/");
  const site = parts[2] || "";
  const file = parts.slice(3).join("/");
  let title = "";
  let status = "draft";
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
  if (fmMatch) {
    const titleMatch = /^title:\s*(.*?)\s*$/m.exec(fmMatch[1]);
    if (titleMatch) title = yamlUnquote(titleMatch[1]);
    const statusMatch = /^status:\s*(.*?)\s*$/m.exec(fmMatch[1]);
    if (statusMatch && statusMatch[1]) status = yamlUnquote(statusMatch[1]);
  }
  return { site, file, title, status };
}

// 修改文章 frontmatter 的 status：offline(paused/unpublished) 写入/替换；draft 则移除 status 行
function setArticleStatusInMarkdown(text, status) {
  const valid = status === "draft" || ARTICLE_OFFLINE_STATUSES.has(status);
  if (!valid) return null;
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") return null;
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---") {
      close = i;
      break;
    }
  }
  if (close < 1) return null;
  let frontmatter = lines.slice(1, close);
  if (status === "draft") {
    frontmatter = frontmatter.filter((line) => !/^status:\s*/.test(line));
  } else {
    const index = frontmatter.findIndex((line) => /^status:\s*/.test(line));
    if (index >= 0) frontmatter[index] = `status: ${status}`;
    else frontmatter.push(`status: ${status}`);
  }
  return ["---", ...frontmatter, "---", ...lines.slice(close + 1)].join("\n");
}

async function handleRepoAdmin(request, env, url) {
  if (!authorized(request, env)) return json({ error: "admin key required" }, 401);
  const repo = ghRepoConfig(env);
  const pathname = url.pathname;
  const isProducts = pathname === "/api/admin/products";

  if (request.method === "GET") {
    if (!repo) {
      return json({ enabled: false, products: [], articles: [], note: "未配置 GitHub 凭据（OPS_GH_TOKEN/OPS_GH_REPO），上下架功能不启用" });
    }
    if (isProducts) {
      const file = await ghGetFile(repo, CONFIG_PATH);
      if (!file.ok) return json({ enabled: true, error: file.error, products: [] }, file.status === 404 ? 404 : 502);
      return json({ enabled: true, repo: repo.repo, branch: repo.branch, products: parseClientProducts(file.text) });
    }
    const treeResponse = await ghApi(repo, repo.repo, `/repos/${repo.repo}/git/trees/${encodeURIComponent(repo.branch)}?recursive=1`, {});
    if (!treeResponse.ok) return json({ enabled: true, error: `GitHub 读取文件列表失败（${treeResponse.status}）`, articles: [] }, 502);
    const treeData = await treeResponse.json().catch(() => ({}));
    const paths = (treeData.tree || [])
      .filter((item) => item.type === "blob" && item.path.startsWith(ARTICLES_DIR) && item.path.endsWith(".md"))
      .slice(0, ARTICLE_LIST_LIMIT)
      .map((item) => item.path);
    const articles = [];
    for (const filePath of paths) {
      const file = await ghGetFile(repo, filePath);
      if (!file.ok) continue;
      articles.push(parseArticleMeta(filePath, file.text));
    }
    articles.sort((a, b) => (a.site + a.file).localeCompare(b.site + b.file));
    return json({ enabled: true, repo: repo.repo, branch: repo.branch, count: articles.length, articles });
  }

  if (request.method === "POST") {
    if (!repo) return json({ error: "未配置 GitHub 凭据（OPS_GH_TOKEN/OPS_GH_REPO），上下架功能不启用" }, 501);
    let data;
    try {
      data = await request.json();
    } catch {
      return json({ error: "bad request" }, 400);
    }
    const status = String(data?.status || "").trim();
    if (isProducts) {
      const sku = String(data?.sku || "").trim();
      if (!SKU_LIKE_RE.test(sku)) return json({ error: "invalid sku" }, 422);
      if (!PRODUCT_STATUSES.has(status)) return json({ error: "status 只能是 active / hidden / discontinued" }, 422);
      const sha = await ghGetFileSha(repo, CONFIG_PATH);
      if (!sha) return json({ error: "GitHub 读取配置失败或 client.config.yaml 不存在" }, 502);
      const file = await ghGetFile(repo, CONFIG_PATH);
      if (!file.ok) return json({ error: file.error }, 502);
      const next = setProductStatusInYaml(file.text, sku, status);
      if (next === null) return json({ error: `client.config.yaml 里没有 sku=${sku} 的产品或 status 非法` }, 422);
      if (next === file.text) return json({ ok: true, changed: false, note: "状态未变化" });
      const label = status === "active" ? "上架" : "下架";
      const put = await ghPutFile(repo, CONFIG_PATH, next, sha, `ops 后台: ${label}产品 ${sku}`);
      if (!put.ok) return json({ error: put.error }, 502);
      return json({ ok: true, changed: true, sku, status, commitUrl: put.commitUrl, note: "已提交到 GitHub，自动重建约 5–8 分钟生效" });
    }
    const site = String(data?.site || "").trim();
    const file = String(data?.file || "").trim();
    if (!SITE_RE.test(site) || !/\.md$/.test(file) || !ARTICLE_PATH_RE.test(`content/drafts/${site}/${file}`)) {
      return json({ error: "invalid article path" }, 422);
    }
    if (status !== "draft" && !ARTICLE_OFFLINE_STATUSES.has(status)) {
      return json({ error: "status 只能是 draft（上架）/ paused（下架）" }, 422);
    }
    const filePath = `content/drafts/${site}/${file}`;
    const sha = await ghGetFileSha(repo, filePath);
    if (!sha) return json({ error: "文章不存在或 GitHub 读取失败" }, 404);
    const raw = await ghGetFile(repo, filePath);
    if (!raw.ok) return json({ error: raw.error }, 502);
    const next = setArticleStatusInMarkdown(raw.text, status);
    if (next === null) return json({ error: "文章缺少合法的 frontmatter，无法修改状态" }, 422);
    if (next === raw.text) return json({ ok: true, changed: false, note: "状态未变化" });
    const label = status === "draft" ? "上架" : "下架";
    const put = await ghPutFile(repo, filePath, next, sha, `ops 后台: ${label}文章 ${file}`);
    if (!put.ok) return json({ error: put.error }, 502);
    return json({ ok: true, changed: true, site, file, status, commitUrl: put.commitUrl, note: "已提交到 GitHub，自动重建约 5–8 分钟生效" });
  }

  return json({ error: "method not allowed" }, 405);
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
    :root{
      --bg:#f3f6fa; --surface:#ffffff; --surface2:#f7fafc; --line:#dde6ee;
      --ink:#172332; --ink2:#4a6076; --ink3:#7b8fa1;
      --brand:#0e63b4; --brand2:#1594c7;
      --good-bg:#e5f6ee; --good:#0d7a4f; --warn-bg:#fff3d6; --warn:#8a6400;
      --bad-bg:#fde8e6; --bad:#b42318; --shadow:0 8px 26px rgba(16,33,51,.07);
      --side-bg:#0c1c2c; --side-ink:#c9dcea; --radius:13px;
      color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark){
      :root{
        --bg:#0d1620; --surface:#152232; --surface2:#1a2938; --line:#28394b;
        --ink:#e6eef6; --ink2:#a9bdd0; --ink3:#718899;
        --good-bg:#10331f; --good:#5ed9a2; --warn-bg:#33290e; --warn:#f0c05a;
        --bad-bg:#3a1712; --bad:#ff9a8e; --shadow:0 8px 26px rgba(0,0,0,.35);
        --side-bg:#0a1420; --side-ink:#b6c9da;
      }
    }
    *{box-sizing:border-box}
    body{font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:0;background:var(--bg);color:var(--ink)}
    button,input,select{font:inherit;color:inherit}
    button{cursor:pointer}
    .shell{display:grid;grid-template-columns:225px minmax(0,1fr);min-height:100vh}
    .side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;padding:20px 14px;background:var(--side-bg);color:var(--side-ink)}
    .brand{display:flex;align-items:center;gap:10px;padding:2px 8px 18px;border-bottom:1px solid rgba(255,255,255,.09)}
    .brand-mark{display:grid;place-items:center;width:38px;height:38px;border-radius:11px;font-weight:800;color:#06263b;background:linear-gradient(135deg,#7ee0ff,#28b4d8)}
    .brand strong{display:block;font-size:15px;color:#fff}
    .brand small{display:block;margin-top:2px;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:#8fb2c9}
    .nav{display:flex;flex:1;flex-direction:column;gap:4px;margin-top:16px;overflow-y:auto}
    .nav-label{padding:12px 10px 5px;font-size:10.5px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#6e93ab}
    .nav button{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:40px;padding:9px 12px;border:0;border-radius:10px;background:transparent;color:var(--side-ink);font-size:13.5px;text-align:left;transition:background .15s,color .15s}
    .nav button:hover{background:rgba(255,255,255,.08);color:#fff}
    .nav button.active{background:#eaf8ff;color:#0b2437;font-weight:700;box-shadow:0 4px 14px rgba(5,23,38,.2)}
    .nav button .badge{min-width:20px;padding:1px 7px;border-radius:999px;background:rgba(255,255,255,.16);font-size:11px;font-weight:700;text-align:center}
    .nav button.active .badge{background:#0e63b4;color:#fff}
    .side-foot{padding-top:12px;border-top:1px solid rgba(255,255,255,.09);font-size:12px}
    .side-foot div{display:flex;justify-content:space-between;padding:4px 8px}
    .side-foot span{color:#8fb2c9}
    .side-foot b{color:#fff;font-weight:650}
    .content{min-width:0;padding:24px 30px 52px}
    .topbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin:-24px -30px 18px;padding:18px 30px 14px;background:var(--bg);border-bottom:1px solid var(--line)}
    .eyebrow{margin:0 0 2px;font-size:10.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:var(--ink3)}
    h1{margin:0;font-size:23px;letter-spacing:-.02em}
    .top-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
    select{min-height:36px;padding:6px 10px;border:1px solid var(--line);border-radius:9px;background:var(--surface)}
    .switch{display:inline-flex;align-items:center;gap:7px;padding:7px 12px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-size:12.5px;color:var(--ink2);cursor:pointer;user-select:none}
    .switch input{accent-color:var(--brand)}
    .keybox{position:relative}
    .keybox summary{list-style:none;display:inline-flex;align-items:center;min-height:36px;padding:7px 13px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-size:12.5px;font-weight:650;color:var(--ink2)}
    .keybox summary::-webkit-details-marker{display:none}
    .keybox[open] summary{border-color:var(--brand);color:var(--brand)}
    .keybox-pop{position:absolute;right:0;top:calc(100% + 8px);z-index:20;display:grid;gap:8px;width:min(320px,84vw);padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface);box-shadow:var(--shadow)}
    .keybox-pop p{margin:0;font-size:12px;color:var(--ink3);line-height:1.6}
    .keybox-pop .row{display:flex;gap:8px}
    input[type=password],input[type=search]{min-height:37px;padding:7px 11px;border:1px solid var(--line);border-radius:9px;background:var(--surface);flex:1}
    .btn{border:0;border-radius:9px;padding:8px 15px;background:linear-gradient(135deg,#0d5da8,#1594c7);color:#fff;font-size:13px;font-weight:700}
    .btn.ghost{border:1px solid var(--line);background:var(--surface);color:var(--ink2);font-weight:650}
    .btn:disabled{opacity:.6;cursor:wait}
    .status{display:none;margin-bottom:14px;padding:10px 14px;border-radius:10px;background:var(--good-bg);color:var(--good);font-size:13px}
    .status.show{display:block}
    .status.error{background:var(--bad-bg);color:var(--bad)}
    .view{display:none}
    .view.active{display:block;animation:rise .2s ease-out}
    @keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
    .kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:13px;margin-bottom:16px}
    .kpi{padding:16px 17px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow)}
    .kpi span{display:block;font-size:12px;font-weight:650;color:var(--ink3)}
    .kpi b{display:block;margin-top:9px;font-size:25px;line-height:1.05;letter-spacing:-.03em}
    .kpi small{display:flex;align-items:center;gap:5px;margin-top:7px;font-size:11.5px;color:var(--ink3)}
    .kpi .up{color:var(--good);font-weight:700}
    .kpi .down{color:var(--bad);font-weight:700}
    .panel{margin-bottom:16px;padding:19px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow)}
    .panel h2{margin:0 0 13px;font-size:16.5px;letter-spacing:-.02em}
    .panel h2 small{margin-left:8px;font-size:12px;font-weight:500;color:var(--ink3)}
    .pill{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--surface2);border:1px solid var(--line);color:var(--ink2);font-size:11.5px;font-weight:650}
    .pill.good{background:var(--good-bg);border-color:transparent;color:var(--good)}
    .pill.warn{background:var(--warn-bg);border-color:transparent;color:var(--warn)}
    .pill.bad{background:var(--bad-bg);border-color:transparent;color:var(--bad)}
    .site-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
    .site-card{border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow);overflow:hidden}
    .site-head{display:flex;align-items:center;gap:11px;padding:14px 16px;border-bottom:1px solid var(--line);background:var(--surface2)}
    .score-badge{display:grid;place-items:center;width:46px;height:46px;border-radius:13px;color:#fff;font-weight:800;font-size:17px;background:var(--good)}
    .score-badge.warn{background:#c27803}
    .score-badge.bad{background:var(--bad)}
    .site-name{flex:1;min-width:0}
    .site-name b{display:block;font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .site-name small{color:var(--ink3);font-size:11.5px}
    .site-body{display:grid;gap:0;padding:6px 16px 10px}
    .metric-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px dashed var(--line);font-size:13px}
    .metric-row:last-child{border-bottom:0}
    .metric-row span{color:var(--ink3);flex:0 0 auto}
    .metric-row b{font-weight:600;text-align:right;color:var(--ink)}
    .site-card details{border-top:1px solid var(--line);background:var(--surface2)}
    .site-card summary{padding:9px 16px;font-size:12.5px;font-weight:650;color:var(--brand);cursor:pointer;list-style:none}
    .site-card summary::-webkit-details-marker{display:none}
    .site-card summary::before{content:'▸ ';font-size:11px}
    .site-card details[open] summary::before{content:'▾ '}
    .mini-queries{max-height:210px;overflow:auto;margin:0;padding:4px 16px 12px;list-style:none;font-size:12.5px}
    .mini-queries li{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:1px dashed var(--line)}
    .mini-queries li:last-child{border-bottom:0}
    .mini-queries span{color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .mini-queries b{flex:0 0 auto;color:var(--ink3);font-weight:600}
    .toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:13px}
    .toolbar input[type=search]{max-width:240px}
    .toolbar .sort{display:flex;align-items:center;gap:6px;margin-left:auto}
    .sort-btn{border:1px solid var(--line);border-radius:8px;background:var(--surface);padding:6px 11px;font-size:12px;font-weight:650;color:var(--ink2)}
    .sort-btn.active{border-color:var(--brand);color:var(--brand);background:var(--brand-bg,#eaf3fb)}
    table{width:100%;border-collapse:collapse;font-size:13px}
    th{padding:9px 10px;border-bottom:2px solid var(--line);color:var(--ink3);font-size:11px;text-align:left;text-transform:uppercase;letter-spacing:.05em;white-space:nowrap}
    td{padding:10px;border-bottom:1px solid var(--line);color:var(--ink2);vertical-align:top;line-height:1.55}
    tr:last-child td{border-bottom:0}
    .table-wrap{overflow-x:auto}
    .trend-wrap{padding:6px 2px 2px}
    .trend-svg{width:100%;height:190px;display:block}
    .trend-meta{display:flex;justify-content:space-between;margin-top:8px;font-size:12px;color:var(--ink3)}
    .todo-banner{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px;padding:13px 16px;border:1px solid var(--line);border-left:4px solid var(--warn);border-radius:11px;background:var(--warn-bg);color:var(--warn);font-size:13.5px;font-weight:600}
    .todo-banner.bad{border-left-color:var(--bad);background:var(--bad-bg);color:var(--bad)}
    .todo-banner.ok{border-left-color:var(--good);background:var(--good-bg);color:var(--good)}
    .lead-card{display:grid;gap:9px;padding:15px 17px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);box-shadow:var(--shadow);margin-bottom:12px}
    .lead-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .avatar{display:grid;place-items:center;width:36px;height:36px;border-radius:50%;color:#fff;font-weight:800;background:linear-gradient(135deg,#0d5da8,#1594c7);flex:0 0 auto}
    .lead-who b{display:block;font-size:14px}
    .lead-who small{color:var(--ink3);font-size:12px}
    .lead-actions{margin-left:auto;display:flex;gap:7px}
    .lead-msg{margin:0;padding:11px 13px;border-radius:10px;background:var(--surface2);color:var(--ink2);font-size:13px;line-height:1.7;white-space:pre-wrap;word-break:break-word}
    .ob-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:13px}
    .ob-card{border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);padding:15px 17px;box-shadow:var(--shadow)}
    .ob-card.alert{border-color:transparent;background:var(--warn-bg)}
    .ob-card.blocked{border-color:transparent;background:var(--bad-bg)}
    .ob-card h3{margin:0 0 8px;font-size:14.5px;display:flex;align-items:center;justify-content:space-between;gap:8px}
    .ob-card p{margin:0;font-size:12.5px;color:var(--ink2);line-height:1.65}
    .src-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
    .src-card{border:1px solid var(--line);border-radius:11px;background:var(--surface);padding:14px}
    .src-card b{display:block;margin-bottom:7px;font-size:13.5px}
    .src-card small{display:block;margin-top:7px;color:var(--ink3);font-size:12px}
    .empty{padding:30px;border:1px dashed var(--line);border-radius:12px;color:var(--ink3);text-align:center;font-size:13px}
    @media (max-width:880px){
      .shell{display:block}
      .side{position:static;height:auto;padding:13px}
      .nav{flex-direction:row;flex-wrap:wrap;gap:6px;margin-top:11px}
      .nav-label,.side-foot{display:none}
      .nav button{width:auto;flex:0 0 auto;min-height:36px;padding:7px 11px}
      .nav button .badge{display:none}
      .content{padding:16px 14px 40px}
      .topbar{margin:-16px -14px 14px;padding:13px 14px 11px}
      .site-grid,.ob-grid{grid-template-columns:1fr}
    }
    .mgmt-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
    .mgmt-card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:7px}
    .mgmt-main{display:flex;align-items:center;justify-content:space-between;gap:10px}
    .mgmt-main b{font-size:14.5px;line-height:1.35;overflow-wrap:anywhere}
    .mgmt-card small{color:var(--ink3);overflow-wrap:anywhere}
    .mgmt-actions{display:flex;justify-content:flex-end;margin-top:2px}
    #articles-cards,#products-cards+.empty{margin-top:8px}
    #articles-cards .empty,#products-cards .empty{grid-column:1/-1}
  </style>
</head>
<body>
<div class="shell">
  <aside class="side">
    <div class="brand">
      <span class="brand-mark">SF</span>
      <span><strong>Site Factory</strong><small>Ops Console</small></span>
    </div>
    <nav class="nav" id="nav" aria-label="后台模块">
      <div class="nav-label">数据</div>
      <button data-view="overview">运营总览</button>
      <button data-view="sites">站点表现</button>
      <button data-view="queries">搜索词</button>
      <button data-view="trend">趋势</button>
      <div class="nav-label">流程</div>
      <button data-view="onboarding">上线流程</button>
      <button data-view="sources">数据源</button>
      <div class="nav-label">业务</div>
      <button data-view="products">产品管理</button>
      <button data-view="articles">文章管理</button>
      <button data-view="leads">询盘收件箱 <span class="badge" id="leads-badge">0</span></button>
    </nav>
    <div class="side-foot">
      <div><span>数据日期</span><b id="foot-date">--</b></div>
      <div><span>密钥</span><b id="foot-key">未配置</b></div>
    </div>
  </aside>
  <div class="content">
    <header class="topbar">
      <div>
        <p class="eyebrow">Managed operations</p>
        <h1 id="view-title">运营总览</h1>
      </div>
      <div class="top-actions">
        <select id="site-filter" aria-label="站点筛选"><option value="">全部站点</option></select>
        <label class="switch"><input type="checkbox" id="auto-refresh" checked><span>自动刷新</span></label>
        <details class="keybox" id="keybox">
          <summary>密钥</summary>
          <div class="keybox-pop">
            <p>密钥只保存在当前浏览器，通过 X-Admin-Key 请求头发送，不写入 URL 或日志。</p>
            <div class="row">
              <input id="adminKey" type="password" placeholder="管理员密钥" autocomplete="off">
              <button class="btn" id="load">加载</button>
            </div>
          </div>
        </details>
      </div>
    </header>
    <div class="status" id="status" role="status" aria-live="polite"></div>
    <main>
      <section class="view" id="view-overview">
        <div class="kpi-grid" id="overview-kpis"></div>
        <div id="overview-todo"></div>
        <div class="panel"><h2>站点速览 <small>点击站点名看完整表现</small></h2><div class="site-grid" id="overview-sites"></div></div>
      </section>
      <section class="view" id="view-sites">
        <div class="panel"><h2>站点表现明细</h2><div class="site-grid" id="sites-cards"></div></div>
      </section>
      <section class="view" id="view-queries">
        <div class="panel">
          <h2>Google 热门搜索词</h2>
          <div class="toolbar">
            <input type="search" id="query-search" placeholder="搜索关键词…">
            <div class="sort">
              <span style="font-size:12px;color:var(--ink3)">排序</span>
              <button class="sort-btn" data-sort="impressions">展示</button>
              <button class="sort-btn" data-sort="clicks">点击</button>
              <button class="sort-btn" data-sort="position">排名</button>
            </div>
          </div>
          <div class="table-wrap"><table><thead><tr><th>站点</th><th>搜索词</th><th>平均排名</th><th>展示</th><th>点击</th></tr></thead><tbody id="query-rows"></tbody></table></div>
        </div>
      </section>
      <section class="view" id="view-trend">
        <div class="panel">
          <h2>SEO / GEO 均分趋势</h2>
          <div class="toolbar">
            <select id="trend-range" aria-label="时间范围">
              <option value="7">最近 7 天</option>
              <option value="14" selected>最近 14 天</option>
              <option value="30">最近 30 天</option>
            </select>
          </div>
          <div class="trend-wrap" id="trend-chart"></div>
          <div class="trend-meta" id="trend-meta"></div>
        </div>
        <div class="panel">
          <h2>历史明细</h2>
          <div class="table-wrap"><table><thead><tr><th>日期</th><th>SEO / GEO 均分</th><th>线上站点</th><th>GEO 变化</th></tr></thead><tbody id="history-rows"></tbody></table></div>
        </div>
      </section>
      <section class="view" id="view-onboarding">
        <div id="onboarding-alerts"></div>
        <div class="panel"><h2>各站点上线状态</h2><div class="ob-grid" id="onboarding-cards"></div></div>
      </section>
      <section class="view" id="view-sources">
        <div class="panel"><h2>数据源接入状态</h2><div class="src-grid" id="source-cards"></div></div>
      </section>
      <section class="view" id="view-leads">
        <div class="toolbar">
          <input type="search" id="lead-search" placeholder="搜索姓名 / 邮箱 / 留言…">
          <span style="font-size:12.5px;color:var(--ink3)" id="leads-count-label"></span>
        </div>
        <div id="leads-cards"></div>
      </section>
      <section class="view" id="view-products">
        <div class="toolbar">
          <span style="font-size:12.5px;color:var(--ink3)" id="products-note"></span>
        </div>
        <div class="mgmt-grid" id="products-cards"></div>
      </section>
      <section class="view" id="view-articles">
        <div class="toolbar">
          <input type="search" id="article-search" placeholder="搜索标题 / 文件名…">
          <span style="font-size:12.5px;color:var(--ink3)" id="articles-count-label"></span>
        </div>
        <div id="articles-cards"></div>
      </section>
    </main>
  </div>
</div>
<script>
'use strict';
var escapeHtml = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
var pill = function (text, type) { return '<span class="pill ' + (type || '') + '">' + escapeHtml(text) + '</span>'; };
var waiting = function () { return pill('待接入', 'warn'); };
var number = function (value) { return value === null || value === undefined || value === '' ? '--' : String(value); };
var rounded = function (value) { return value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10; };
var pct = function (value) { return (value === null || value === undefined) ? '--' : (Math.round(Number(value) * 1000) / 10) + '%'; };

var state = { metrics: null, leads: null, leadsError: '', siteFilter: '', querySort: { key: 'impressions', dir: -1 }, querySearch: '', leadSearch: '', articleSearch: '', products: null, articles: null, repoInfo: '', view: 'overview' };
var VIEWS = { overview: '运营总览', sites: '站点表现', queries: '搜索词', trend: '趋势', onboarding: '上线流程', sources: '数据源', products: '产品管理', articles: '文章管理', leads: '询盘收件箱' };
var LEGACY_VIEWS = { metrics: 'overview' };

function $(id) { return document.getElementById(id); }
function setStatus(message, isError) {
  var node = $('status');
  if (!message) { node.className = 'status'; node.textContent = ''; return; }
  node.className = 'status show' + (isError ? ' error' : '');
  node.textContent = message;
}
function currentView() {
  var raw = (location.hash || '').replace('#', '');
  return VIEWS[raw] ? raw : (LEGACY_VIEWS[raw] || 'overview');
}
function setActiveView(view) {
  if (!VIEWS[view]) view = 'overview';
  state.view = view;
  var sections = document.querySelectorAll('.view');
  for (var i = 0; i < sections.length; i++) sections[i].classList.toggle('active', sections[i].id === 'view-' + view);
  var buttons = document.querySelectorAll('#nav button');
  for (var j = 0; j < buttons.length; j++) buttons[j].classList.toggle('active', buttons[j].dataset.view === view);
  $('view-title').textContent = VIEWS[view];
  if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
}
function siteList() {
  var sites = (state.metrics && state.metrics.latest && state.metrics.latest.sites) || [];
  return sites;
}
function filteredSites() {
  return siteList().filter(function (site) { return !state.siteFilter || site.site === state.siteFilter; });
}
function fillSiteFilter() {
  var select = $('site-filter');
  var current = state.siteFilter;
  var options = '<option value="">全部站点</option>';
  siteList().forEach(function (site) { options += '<option value="' + escapeHtml(site.site) + '">' + escapeHtml(site.site) + '</option>'; });
  select.innerHTML = options;
  select.value = current;
}

function kpiCard(label, value, note, trend) {
  var trendHtml = '';
  if (trend) {
    var cls = trend > 0 ? 'up' : (trend < 0 ? 'down' : '');
    var arrow = trend > 0 ? '▲' : (trend < 0 ? '▼' : '—');
    trendHtml = '<span class="' + cls + '">' + arrow + ' ' + Math.abs(trend) + '</span>';
  }
  return '<article class="kpi"><span>' + escapeHtml(label) + '</span><b>' + escapeHtml(value) + '</b><small>' + trendHtml + (note ? escapeHtml(note) : '') + '</small></article>';
}
function scoreBadgeClass(score) {
  var n = Number(score);
  if (isNaN(n)) return 'warn';
  return n >= 90 ? '' : (n >= 75 ? 'warn' : 'bad');
}
function googleSummary(site) {
  var g = site.google || {};
  if (g.status !== 'CONNECTED') return pill(g.status || '未接入', 'warn');
  return number(g.clicks) + ' 点击 / ' + number(g.impressions) + ' 展现 / ' + pct(g.ctr) + ' / 均排 ' + number(rounded(g.average_position));
}
function trafficSummary(site) {
  var t = site.traffic || {};
  if (t.status === 'CONNECTED') return number(t.sessions) + ' 访问 / ' + number(t.users) + ' 用户 / ' + number(t.pageviews) + ' 浏览';
  if (t.status === 'SEARCH_CONSOLE_CLICKS') return number(t.google_clicks) + ' Google 点击';
  return pill(t.status || '未配置', 'warn');
}
function indexingSummary(site) {
  var idx = site.indexing;
  if (!idx || (idx.indexed_urls === null || idx.indexed_urls === undefined)) return waiting();
  return number(idx.indexed_urls) + ' / ' + number(idx.submitted_urls) + ' 已提交';
}
function geoSummary(site) {
  var geo = site.geo || {};
  var changed = (geo.changed_files || []).length;
  if (changed) return pill(changed + ' 个文件变化', 'warn');
  if (geo.status === 'baseline') return pill('基线', 'good');
  return pill('无变化', 'good');
}
function siteCard(site, compact) {
  var online = site.monitor && site.monitor.ok === true;
  var topQueries = ((site.google || {}).top_queries || []).slice(0, 6);
  var queriesHtml = topQueries.length
    ? '<details><summary>该站热门搜索词（' + topQueries.length + '）</summary><ul class="mini-queries">' + topQueries.map(function (item) {
        return '<li><span>' + escapeHtml(item.query) + '</span><b>排 ' + number(rounded(item.position)) + ' · 展 ' + number(item.impressions) + ' · 点 ' + number(item.clicks) + '</b></li>';
      }).join('') + '</ul></details>'
    : '';
  var body = [
    ['Google 数据', googleSummary(site)],
    ['收录量', indexingSummary(site)],
    ['访问量', trafficSummary(site)],
    ['GEO 文件', geoSummary(site)],
    ['IndexNow', escapeHtml((site.indexnow || {}).status || '--')]
  ];
  return '<article class="site-card">' +
    '<div class="site-head">' +
      '<span class="score-badge ' + scoreBadgeClass(site.seo_score) + '">' + escapeHtml(site.seo_score ?? '--') + '</span>' +
      '<span class="site-name"><b>' + escapeHtml(site.site) + '</b><small>' + escapeHtml('评分 ' + number(site.seo_score) + ' / ' + number(site.seo_grade) + ' · ' + (online ? 'HTTP 拨测正常' : '拨测异常')) + '</small></span>' +
      pill(online ? '在线' : '异常', online ? 'good' : 'bad') +
    '</div>' +
    '<div class="site-body">' + body.map(function (row) {
      return '<div class="metric-row"><span>' + row[0] + '</span><b>' + row[1] + '</b></div>';
    }).join('') + '</div>' +
    (compact ? '' : queriesHtml) +
    '</article>';
}

function renderOverview() {
  var latest = state.metrics && state.metrics.latest;
  var history = (state.metrics && state.metrics.history) || [];
  if (!latest) {
    $('overview-kpis').innerHTML = kpiCard('状态', '暂无快照', '等待每日任务推送数据');
    $('overview-todo').innerHTML = '';
    $('overview-sites').innerHTML = '<div class="empty">等待数据推送，稍后自动刷新。</div>';
    return;
  }
  var network = latest.network || {};
  var sources = latest.data_sources || {};
  var prev = history.length >= 2 ? history[history.length - 2].network : null;
  var scoreTrend = prev && typeof network.seo_score_average === 'number' ? Math.round((network.seo_score_average - prev.seo_score_average) * 10) / 10 : 0;
  var leads = (state.leads && state.leads.leads) || [];
  var kpis = [
    kpiCard('SEO / GEO 均分', number(network.seo_score_average), '今日自动审计', scoreTrend),
    kpiCard('线上站点', (network.live_sites ?? '--') + ' / ' + (network.total_sites ?? '--'), 'HTTP 拨测'),
    kpiCard('Google 排名', sources.google_ranking && sources.google_ranking.connected ? '已接入' : '待授权', sources.google_ranking && sources.google_ranking.source || 'Search Console'),
    kpiCard('收录量', sources.indexed_pages && sources.indexed_pages.connected ? '已接入' : '待授权', sources.indexed_pages && sources.indexed_pages.source || 'Search Console'),
    kpiCard('访问量', sources.traffic && sources.traffic.connected ? '已接入' : '待授权', sources.traffic && sources.traffic.source || 'Analytics'),
    kpiCard('询盘累计', String(leads.length), '收件箱总数')
  ];
  $('overview-kpis').innerHTML = kpis.join('');

  var pending = (latest.onboarding && latest.onboarding.pending_confirmations) || [];
  var blocked = (latest.onboarding && latest.onboarding.blocked) || [];
  var todo = $('overview-todo');
  if (blocked.length) {
    todo.innerHTML = '<div class="todo-banner bad">⛔ ' + blocked.length + ' 个阻塞项需要处理：' + escapeHtml(blocked.map(function (item) { return item.site + '（' + item.stage + '）'; }).join('、')) + '</div>';
  } else if (pending.length) {
    todo.innerHTML = '<div class="todo-banner">⏳ ' + pending.length + ' 项待确认：' + escapeHtml(pending.map(function (item) { return item.site + '（' + item.stage + '）'; }).join('、')) + '</div>';
  } else {
    todo.innerHTML = '<div class="todo-banner ok">✓ 无待确认或阻塞事项，上线流程全部就绪。</div>';
  }

  $('overview-sites').innerHTML = filteredSites().length
    ? filteredSites().map(function (site) { return siteCard(site, true); }).join('')
    : '<div class="empty">当前筛选没有站点。</div>';
}

function renderSites() {
  var sites = filteredSites();
  $('sites-cards').innerHTML = sites.length
    ? sites.map(function (site) { return siteCard(site, false); }).join('')
    : '<div class="empty">当前筛选没有站点。</div>';
}

function renderQueries() {
  var rows = filteredSites().flatMap(function (site) {
    return ((site.google || {}).top_queries || []).map(function (item) {
      return { site: site.site, query: item.query, position: rounded(item.position), impressions: Number(item.impressions || 0), clicks: Number(item.clicks || 0) };
    });
  });
  var keyword = state.querySearch.trim().toLowerCase();
  if (keyword) rows = rows.filter(function (row) { return row.query.toLowerCase().indexOf(keyword) >= 0; });
  var key = state.querySort.key;
  rows.sort(function (a, b) {
    if (key === 'position') return (a.position === null ? 999 : a.position) - (b.position === null ? 999 : b.position);
    return (b[key] - a[key]) * (state.querySort.dir === -1 ? 1 : -1) * -1;
  });
  document.querySelectorAll('.sort-btn').forEach(function (button) {
    button.classList.toggle('active', button.dataset.sort === key);
  });
  $('query-rows').innerHTML = rows.length
    ? rows.map(function (row) {
        return '<tr><td>' + pill(row.site) + '</td><td>' + escapeHtml(row.query) + '</td><td>' + number(row.position) + '</td><td>' + number(row.impressions) + '</td><td>' + number(row.clicks) + '</td></tr>';
      }).join('')
    : '<tr><td colspan="5">等待 Google API 返回搜索词</td></tr>';
}

function sparkline(values, width, height) {
  if (!values.length) return '';
  var min = Math.min.apply(null, values);
  var max = Math.max.apply(null, values);
  if (min === max) { min -= 1; max += 1; }
  var pad = 8;
  var step = (width - pad * 2) / Math.max(values.length - 1, 1);
  var points = values.map(function (value, index) {
    var x = pad + index * step;
    var y = height - pad - ((value - min) / (max - min)) * (height - pad * 2);
    return Math.round(x * 10) / 10 + ',' + Math.round(y * 10) / 10;
  });
  var line = points.join(' ');
  var area = pad + ',' + (height - pad) + ' ' + line + ' ' + (width - pad) + ',' + (height - pad);
  var last = points[points.length - 1].split(',');
  return '<svg class="trend-svg" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none" role="img" aria-label="均分趋势">' +
    '<polygon points="' + area + '" fill="rgba(21,148,199,.14)" />' +
    '<polyline points="' + line + '" fill="none" stroke="#1594c7" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />' +
    '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="3.5" fill="#1594c7" />' +
    '</svg>';
}

function renderTrend() {
  var history = (state.metrics && state.metrics.history) || [];
  var range = Number($('trend-range').value) || 14;
  var slice = history.slice(-range);
  if (!slice.length) {
    $('trend-chart').innerHTML = '<div class="empty">暂无历史数据，趋势会在每日流水线运行后出现。</div>';
    $('trend-meta').innerHTML = '';
  } else {
    var values = slice.map(function (item) { return item.network ? item.network.seo_score_average : null; }).filter(function (value) { return value !== null && value !== undefined; });
    $('trend-chart').innerHTML = sparkline(values, 680, 190);
    var first = slice[0], last = slice[slice.length - 1];
    var delta = values.length >= 2 ? Math.round((values[values.length - 1] - values[0]) * 10) / 10 : 0;
    $('trend-meta').innerHTML = '<span>' + escapeHtml(first.date) + '</span><span>区间变化 ' + (delta > 0 ? '+' : '') + delta + ' 分</span><span>' + escapeHtml(last.date) + '</span>';
  }
  $('history-rows').innerHTML = slice.length
    ? slice.slice().reverse().map(function (item) {
        var net = item.network || {};
        return '<tr><td>' + escapeHtml(item.date) + '</td><td>' + escapeHtml(number(net.seo_score_average)) + '</td><td>' + escapeHtml((net.live_sites ?? '--') + ' / ' + (net.total_sites ?? '--')) + '</td><td>' + escapeHtml((net.geo_changed_files || []).length + ' 个') + '</td></tr>';
      }).join('')
    : '<tr><td colspan="4">暂无历史趋势</td></tr>';
}

function renderOnboarding() {
  var latest = state.metrics && state.metrics.latest;
  var data = (latest && latest.onboarding) || {};
  var pending = data.pending_confirmations || [];
  var blocked = data.blocked || [];
  var alerts = [];
  blocked.forEach(function (item) {
    alerts.push('<div class="ob-card blocked"><h3>' + escapeHtml(item.site) + ' ' + pill('阻塞', 'bad') + '</h3><p>' + escapeHtml(item.stage + '：' + (item.detail || '')) + '</p></div>');
  });
  pending.forEach(function (item) {
    alerts.push('<div class="ob-card alert"><h3>' + escapeHtml(item.site) + ' ' + pill('待确认', 'warn') + '</h3><p>' + escapeHtml(item.stage + '：' + (item.detail || '') + (item.confirm_id ? ' · 确认项 ' + item.confirm_id : '')) + '</p></div>');
  });
  $('onboarding-alerts').innerHTML = alerts.length ? '<div class="ob-grid" style="margin-bottom:14px">' + alerts.join('') + '</div>' : '';
  var cards = (data.sites || []).filter(function (site) { return !state.siteFilter || site.site === state.siteFilter; });
  $('onboarding-cards').innerHTML = cards.length
    ? cards.map(function (site) {
        var next = site.next ? site.next.id + ' · ' + site.next.status : '全部完成';
        var detail = site.next && site.next.detail ? site.next.detail : (site.live_url || site.domain || '');
        return '<div class="ob-card"><h3>' + escapeHtml(site.site) + ' ' + pill(site.ready ? '已就绪' : '进行中', site.ready ? 'good' : 'warn') + '</h3><p>下一阶段：' + escapeHtml(next) + '<br>' + escapeHtml(detail) + '</p></div>';
      }).join('')
    : '<div class="empty">暂无上线流程记录。</div>';
}

function renderSources() {
  var latest = state.metrics && state.metrics.latest;
  var sources = (latest && latest.data_sources) || {};
  var rows = [
    ['SEO / GEO 分数', sources.seo_score],
    ['GEO 文件变化', sources.geo_files],
    ['Google 排名', sources.google_ranking],
    ['收录量', sources.indexed_pages],
    ['访问量', sources.traffic]
  ];
  $('source-cards').innerHTML = rows.map(function (row) {
    var src = row[1] || {};
    return '<article class="src-card"><b>' + escapeHtml(row[0]) + '</b>' + pill(src.connected ? '已接入' : '待授权', src.connected ? 'good' : 'warn') + '<small>' + escapeHtml(src.source || '') + '</small></article>';
  }).join('');
}

function renderLeads() {
  var leads = (state.leads && state.leads.leads) || [];
  $('leads-badge').textContent = String(leads.length);
  var keyword = state.leadSearch.trim().toLowerCase();
  var filtered = leads.filter(function (lead) {
    if (state.siteFilter && lead.site !== state.siteFilter) return false;
    if (!keyword) return true;
    return [lead.name, lead.email, lead.message].some(function (field) { return String(field || '').toLowerCase().indexOf(keyword) >= 0; });
  });
  $('leads-count-label').textContent = '共 ' + filtered.length + ' 条' + (keyword || state.siteFilter ? '（总 ' + leads.length + ' 条）' : '');
  $('leads-cards').innerHTML = filtered.length
    ? filtered.map(function (lead) {
        var initial = String(lead.name || lead.email || '?').trim().charAt(0).toUpperCase() || '?';
        return '<article class="lead-card">' +
          '<div class="lead-top">' +
            '<span class="avatar">' + escapeHtml(initial) + '</span>' +
            '<span class="lead-who"><b>' + escapeHtml(lead.name || '未知联系人') + '</b><small>' + escapeHtml(lead.at || '') + ' · ' + escapeHtml(lead.site || '') + '</small></span>' +
            '<span class="lead-actions">' + pill(lead.email || '') +
              '<button class="btn ghost" data-copy="' + escapeHtml(lead.email || '') + '">复制邮箱</button>' +
              '<a class="btn" href="mailto:' + escapeHtml(lead.email || '') + '">回复</a>' +
            '</span>' +
          '</div>' +
          '<p class="lead-msg">' + escapeHtml(lead.message || '（无留言内容）') + '</p>' +
        '</article>';
      }).join('')
    : '<div class="empty">没有匹配的询盘。客户提交表单后会实时出现在这里。</div>';
}

function renderAll() {
  fillSiteFilter();
  renderOverview();
  renderSites();
  renderQueries();
  renderTrend();
  renderOnboarding();
  renderSources();
  renderLeads();
  renderProducts();
  renderArticles();
  var latest = state.metrics && state.metrics.latest;
  $('foot-date').textContent = latest ? latest.date : '--';
}

function productStatusPill(status) {
  if (status === 'active') return pill('在售', 'good');
  if (status === 'hidden') return pill('已下架', 'warn');
  if (status === 'discontinued') return pill('停产', 'bad');
  return pill(status || '未知', 'warn');
}
function articleStatusPill(status) {
  if (!status || status === 'draft' || status === 'published') return pill('已上架', 'good');
  return pill('已下架', 'warn');
}

function renderProducts() {
  var note = $('products-note');
  var wrap = $('products-cards');
  if (!state.products) { note.textContent = ''; wrap.innerHTML = '<div class="empty">加载中…</div>'; return; }
  if (state.products.enabled === false) {
    note.textContent = '';
    wrap.innerHTML = '<div class="empty">未启用：这个后台没有配置 GitHub 凭据（OPS_GH_TOKEN / OPS_GH_REPO），产品上下架不可用。</div>';
    return;
  }
  if (state.products.error) { note.textContent = ''; wrap.innerHTML = '<div class="empty">读取失败：' + escapeHtml(state.products.error) + '</div>'; return; }
  var products = state.products.products || [];
  note.textContent = (state.repoInfo ? '仓库 ' + state.repoInfo + ' · ' : '') + '共 ' + products.length + ' 个产品 · 下架后约 5–8 分钟自动从网站消失';
  wrap.innerHTML = products.length ? products.map(function (p) {
    var online = p.status === 'active';
    return '<article class="mgmt-card">' +
      '<div class="mgmt-main"><b>' + escapeHtml(p.name || p.sku) + '</b>' + productStatusPill(p.status) + '</div>' +
      '<small>' + escapeHtml(p.sku) + (p.image ? ' · ' + escapeHtml(p.image) : '') + '</small>' +
      '<div class="mgmt-actions">' +
        (online
          ? '<button class="btn ghost" data-kind="product" data-sku="' + escapeHtml(p.sku) + '" data-target="hidden">下架</button>'
          : '<button class="btn" data-kind="product" data-sku="' + escapeHtml(p.sku) + '" data-target="active">上架</button>') +
      '</div>' +
    '</article>';
  }).join('') : '<div class="empty">还没有产品。</div>';
}

function renderArticles() {
  var label = $('articles-count-label');
  var wrap = $('articles-cards');
  if (!state.articles) { label.textContent = ''; wrap.innerHTML = '<div class="empty">加载中…</div>'; return; }
  if (state.articles.enabled === false) {
    label.textContent = '';
    wrap.innerHTML = '<div class="empty">未启用：这个后台没有配置 GitHub 凭据（OPS_GH_TOKEN / OPS_GH_REPO），文章上下架不可用。</div>';
    return;
  }
  if (state.articles.error) { label.textContent = ''; wrap.innerHTML = '<div class="empty">读取失败：' + escapeHtml(state.articles.error) + '</div>'; return; }
  var keyword = state.articleSearch.trim().toLowerCase();
  var all = state.articles.articles || [];
  var filtered = all.filter(function (a) {
    if (state.siteFilter && a.site !== state.siteFilter) return false;
    if (!keyword) return true;
    return [a.title, a.file, a.site].some(function (field) { return String(field || '').toLowerCase().indexOf(keyword) >= 0; });
  });
  label.textContent = '共 ' + filtered.length + ' 篇' + (keyword || state.siteFilter ? '（总 ' + all.length + ' 篇）' : '');
  wrap.innerHTML = filtered.length ? filtered.map(function (a) {
    var online = !a.status || a.status === 'draft' || a.status === 'published';
    return '<article class="mgmt-card">' +
      '<div class="mgmt-main"><b>' + escapeHtml(a.title || a.file) + '</b>' + articleStatusPill(a.status) + '</div>' +
      '<small>' + escapeHtml(a.site) + ' / ' + escapeHtml(a.file) + '</small>' +
      '<div class="mgmt-actions">' +
        (online
          ? '<button class="btn ghost" data-kind="article" data-site="' + escapeHtml(a.site) + '" data-file="' + escapeHtml(a.file) + '" data-target="paused">下架</button>'
          : '<button class="btn" data-kind="article" data-site="' + escapeHtml(a.site) + '" data-file="' + escapeHtml(a.file) + '" data-target="draft">上架</button>') +
      '</div>' +
    '</article>';
  }).join('') : '<div class="empty">没有匹配的文章。</div>';
}

async function repoToggle(payload) {
  var key = sessionStorage.getItem('siteFactoryOpsKey') || '';
  var response = await fetch(payload.endpoint, {
    method: 'POST',
    headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload.body),
  });
  var data = await response.json().catch(function () { return {}; });
  if (!response.ok) throw new Error(data.error || '操作失败');
  return data;
}

async function loadAll() {
  var key = sessionStorage.getItem('siteFactoryOpsKey') || $('adminKey').value;
  if (!key) { setStatus('请先在右上角“密钥”里输入管理员密钥。', true); return; }
  sessionStorage.setItem('siteFactoryOpsKey', key);
  $('foot-key').textContent = '已配置';
  var button = $('load');
  button.disabled = true;
  setStatus('加载数据中…');
  try {
    var headers = { 'X-Admin-Key': key };
    var metricsResponse = await fetch('/api/metrics', { headers: headers });
    var metrics = await metricsResponse.json();
    if (!metricsResponse.ok) throw new Error(metrics.error || '加载失败');
    var leadsResponse = await fetch('/api/leads', { headers: headers });
    var leads = await leadsResponse.json();
    if (!leadsResponse.ok) { state.leads = null; state.leadsError = leads.error || '询盘加载失败'; }
    else { state.leads = leads; state.leadsError = ''; }
    try {
      var productsResponse = await fetch('/api/admin/products', { headers: headers });
      var products = await productsResponse.json();
      state.products = productsResponse.ok ? products : { enabled: false };
      var articlesResponse = await fetch('/api/admin/articles', { headers: headers });
      var articles = await articlesResponse.json();
      state.articles = articlesResponse.ok ? articles : { enabled: false };
      state.repoInfo = (state.products && state.products.repo) || '';
    } catch (error) {
      state.products = { enabled: false };
      state.articles = { enabled: false };
    }
    state.metrics = metrics;
    renderAll();
    setStatus(state.leadsError ? '数据已更新，但询盘读取失败：' + state.leadsError : '数据已更新 · ' + new Date().toLocaleTimeString('zh-CN'));
    if (!enabled && !key) setStatus('未配置 OPS_ADMIN_KEY。', true);
  } catch (error) {
    setStatus(error.message || '加载失败', true);
  }
  button.disabled = false;
}

document.querySelectorAll('#nav button').forEach(function (button) {
  button.addEventListener('click', function () { setActiveView(button.dataset.view); });
});
window.addEventListener('hashchange', function () { setActiveView(currentView()); });
$('site-filter').addEventListener('change', function (event) {
  state.siteFilter = event.target.value;
  renderAll();
});
$('query-search').addEventListener('input', function (event) { state.querySearch = event.target.value; renderQueries(); });
$('lead-search').addEventListener('input', function (event) { state.leadSearch = event.target.value; renderLeads(); });
$('article-search').addEventListener('input', function (event) { state.articleSearch = event.target.value; renderArticles(); });
$('trend-range').addEventListener('change', renderTrend);

async function handleRepoToggle(event) {
  var button = event.target.closest('button[data-kind]');
  if (!button) return;
  var kind = button.dataset.kind;
  var target = button.dataset.target;
  var label = kind === 'product'
    ? (target === 'active' ? '上架产品 ' + button.dataset.sku : '下架产品 ' + button.dataset.sku)
    : (target === 'draft' ? '上架文章 ' + button.dataset.file : '下架文章 ' + button.dataset.file);
  if (!window.confirm('确定' + label + '？提交后网站会自动重建，约 5–8 分钟生效。')) return;
  button.disabled = true;
  setStatus('提交中…');
  try {
    var result = await repoToggle({
      endpoint: kind === 'product' ? '/api/admin/products' : '/api/admin/articles',
      body: kind === 'product'
        ? { sku: button.dataset.sku, status: target }
        : { site: button.dataset.site, file: button.dataset.file, status: target },
    });
    if (result.changed === false) setStatus('状态没有变化。');
    else {
      setStatus(result.note + (result.commitUrl ? ' · ' + result.commitUrl : ''));
      var key = sessionStorage.getItem('siteFactoryOpsKey') || '';
      var headers = { 'X-Admin-Key': key };
      var productsResponse = await fetch('/api/admin/products', { headers: headers });
      state.products = productsResponse.ok ? await productsResponse.json() : { enabled: false };
      var articlesResponse = await fetch('/api/admin/articles', { headers: headers });
      state.articles = articlesResponse.ok ? await articlesResponse.json() : { enabled: false };
      renderProducts();
      renderArticles();
    }
  } catch (error) {
    setStatus(error.message || '操作失败', true);
  }
  button.disabled = false;
}
$('products-cards').addEventListener('click', handleRepoToggle);
$('articles-cards').addEventListener('click', handleRepoToggle);
document.querySelectorAll('.sort-btn').forEach(function (button) {
  button.addEventListener('click', function () {
    var key = button.dataset.sort;
    if (state.querySort.key === key) state.querySort.dir *= -1;
    else state.querySort = { key: key, dir: -1 };
    renderQueries();
  });
});
$('leads-cards').addEventListener('click', function (event) {
  var button = event.target.closest('button[data-copy]');
  if (!button) return;
  var value = button.dataset.copy;
  var done = function () { setStatus('已复制：' + value); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value).then(done);
  else {
    var input = document.createElement('textarea');
    input.value = value;
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
    done();
  }
});
$('load').addEventListener('click', loadAll);
$('keybox').addEventListener('toggle', function () {
  if (this.open) $('adminKey').value = sessionStorage.getItem('siteFactoryOpsKey') || '';
});
setInterval(function () {
  if ($('auto-refresh').checked && (state.metrics || sessionStorage.getItem('siteFactoryOpsKey'))) loadAll();
}, 60000);

setActiveView(currentView());
var savedKey = sessionStorage.getItem('siteFactoryOpsKey');
if (savedKey) { $('adminKey').value = savedKey; $('foot-key').textContent = '已配置'; loadAll(); }
else setStatus(enabled ? '输入右上角“密钥”里的管理员密钥后加载数据。' : '未配置 OPS_ADMIN_KEY。', !enabled ? true : false);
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

// 供测试导入的纯函数（worker 运行时不用）
export { parseClientProducts, setProductStatusInYaml, parseArticleMeta, setArticleStatusInMarkdown };
