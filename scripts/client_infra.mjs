#!/usr/bin/env node
/**
 * client_infra.mjs — 客户站基础设施自动开通（Cloudflare Pages 项目 + Workers KV + 运营后台 Worker）
 *
 * 由「客户站一键初始化」工作流调用，需要环境变量：
 *   CLOUDFLARE_API_TOKEN   具备 Pages:Edit、Workers Scripts:Edit、Account Settings:Read（开通页一键授权时 KV 权限可省：
 *                          命名空间已在授权现场用 OAuth 令牌预建，Secret CF_KV_NAMESPACE_ID 传入 ID；手工 Token 建议仍勾 Workers KV Storage:Edit）
 *   CLOUDFLARE_ACCOUNT_ID
 *   OPS_ADMIN_KEY          自己生成的后台管理密钥（≥16 位，同步写入 Worker Secret）
 *
 * 输出：
 *   - 写入 ops/worker/wrangler.client.toml（部署配置）
 *   - 部署 Worker（name = <site.project>-ops）
 *   - 写 state/infra.json（ops_base_url / pages_project / kv id 等，供后续脚本读取）
 */
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const CF_API = "https://api.cloudflare.com/client/v4";

function parseCli(argv) {
  const args = { root: DEFAULT_ROOT, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") args.root = path.resolve(argv[++i] || ".");
    else if (argv[i] === "--json") args.json = true;
  }
  return args;
}

function logLine(msg) {
  console.log(`[infra] ${msg}`);
}

async function cfFetch(token, method, apiPath, body) {
  const res = await fetch(`${CF_API}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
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
      "请重新创建 API Token：My Profile → API Tokens → Create Token → Custom token，" +
      "权限勾选 Account → Cloudflare Pages:Edit、Workers Scripts:Edit、Workers KV Storage:Edit、Account Settings:Read，Account Resources 选当前账号。"
    );
  }
  return `${action}失败（${detail}）`;
}

function sanitizeSubdomain(project) {
  let base = String(project || "site").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9]/.test(base)) base = `s-${base}`;
  return base.slice(0, 28).replace(/-+$/g, "") || "site-factory";
}

export async function setupInfra({ root = DEFAULT_ROOT, env = process.env } = {}) {
  const token = String(env.CLOUDFLARE_API_TOKEN || "").trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const adminKey = String(env.OPS_ADMIN_KEY || "").trim();
  const missing = [];
  if (!token) missing.push("CLOUDFLARE_API_TOKEN");
  if (!accountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (!adminKey) missing.push("OPS_ADMIN_KEY");
  if (missing.length) throw new Error(`缺少环境变量/Secret：${missing.join("、")}`);

  const configPath = path.join(root, "client.config.yaml");
  let cfg;
  try {
    cfg = parseYaml(await fs.readFile(configPath, "utf8")) || {};
  } catch {
    throw new Error("找不到或无法解析 client.config.yaml");
  }
  const siteId = String(cfg?.site?.id || "").trim();
  const project = String(cfg?.site?.project || "").trim();
  if (!siteId || !project) throw new Error("client.config.yaml 缺少 site.id 或 site.project");

  logLine(`账号 ${accountId} / 站点 ${siteId} / Pages 项目 ${project}`);

  // 1) Pages project
  let pagesCheck = await cfFetch(token, "GET", `/accounts/${accountId}/pages/projects/${project}`);
  if (!pagesCheck.ok) {
    if (pagesCheck.status === 404) {
      const created = await cfFetch(token, "POST", `/accounts/${accountId}/pages/projects`, {
        name: project,
        production_branch: "main",
      });
      if (!created.ok) throw new Error(explainCfError("创建 Cloudflare Pages 项目", created));
      logLine(`已创建 Pages 项目：${project}`);
    } else {
      throw new Error(explainCfError("检查 Cloudflare Pages 项目", pagesCheck));
    }
  } else {
    logLine(`Pages 项目已存在：${project}`);
  }

  // 2) KV namespace for ops backend
  // 开通页「一键授权」已在授权现场用 OAuth 令牌预建好命名空间，通过仓库 Secret CF_KV_NAMESPACE_ID 传入 ID
  // （自动授权的长期 Token 可能没有 KV 权限——部分账号的 KV 权限组实测配不上；手工 Token 方式没有该 Secret 时仍走下面的自建逻辑）。
  const presetKvId = String(process.env.CF_KV_NAMESPACE_ID || "").trim();
  let kvId = "";
  if (presetKvId) {
    kvId = presetKvId;
    logLine(`使用授权时预建的 KV 命名空间：${presetKvId.slice(0, 8)}…`);
  } else {
    const kvTitle = `${project}-ops`;
    const kvList = await cfFetch(token, "GET", `/accounts/${accountId}/storage/kv/namespaces?per_page=100`);
    if (!kvList.ok) throw new Error(explainCfError("读取 Workers KV 列表", kvList));
    const foundKv = (kvList.data.result || []).find((item) => item.title === kvTitle);
    if (foundKv) {
      kvId = foundKv.id;
      logLine(`KV 命名空间已存在：${kvTitle}`);
    } else {
      const createdKv = await cfFetch(token, "POST", `/accounts/${accountId}/storage/kv/namespaces`, { title: kvTitle });
      if (!createdKv.ok) throw new Error(explainCfError("创建 Workers KV 命名空间", createdKv));
      kvId = createdKv.data.result.id;
      logLine(`已创建 KV 命名空间：${kvTitle}`);
    }
  }

  // 3) workers.dev subdomain (account-level)
  // 开通页「一键授权」已在授权现场用 OAuth 令牌预建好子域，通过仓库 Secret CF_WORKERS_SUBDOMAIN 传入名字
  // （自动授权的长期 Token 在部分账号怎么换组都拿不到账户级子域权限；手工 Token / 老仓库没有该 Secret 时仍走下面的自建逻辑）。
  const presetSubdomain = String(process.env.CF_WORKERS_SUBDOMAIN || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  let subdomain = "";
  if (presetSubdomain) {
    subdomain = presetSubdomain;
    logLine(`使用授权时预建的 workers.dev 子域：${presetSubdomain}`);
  } else {
    const sub = await cfFetch(token, "GET", `/accounts/${accountId}/workers/subdomain`);
    if (sub.ok && sub.data?.result?.subdomain) {
      subdomain = sub.data.result.subdomain;
    } else {
      const candidate = sanitizeSubdomain(project);
      const attempts = [candidate, `${candidate}-${Math.floor(1000 + Math.random() * 9000)}`];
      let lastErr = null;
      for (const name of attempts) {
        const put = await cfFetch(token, "PUT", `/accounts/${accountId}/workers/subdomain`, { subdomain: name });
        if (put.ok && put.data?.result?.subdomain) {
          subdomain = put.data.result.subdomain;
          break;
        }
        lastErr = put;
      }
    if (!subdomain) {
      // 子域是账户级设置（PUT 要 Workers Admin / Workers Scripts Write 组），自动 Token 在部分账号
      // 拿不到——但它只影响运营后台访问地址，不影响网站本体（Pages）。降级为警告继续建站。
      logLine(
        "⚠️ workers.dev 子域不可用（Token 缺账户级子域权限，官方要求「Workers Admin」或「Workers Scripts Write」组）" +
          "——运营后台将跳过部署，网站照常上线。补齐方式：手工建一个模板「Edit Cloudflare Workers」的 Token 重跑。",
      );
    }
      logLine(`已开通 workers.dev 子域：${subdomain}`);
    }
  }

  // 4) write wrangler config and deploy worker
  const workerName = `${project}-ops`.slice(0, 58).replace(/-+$/g, "");
  const wranglerPath = path.join(root, "ops", "worker", "wrangler.client.toml");
  const wranglerToml = [
    `name = "${workerName}"`,
    `main = "worker.js"`,
    `compatibility_date = "2026-12-16"`,
    ``,
    `[[kv_namespaces]]`,
    `binding = "LEADS"`,
    `id = "${kvId}"`,
    ``,
  ].join("\n");
  await fs.mkdir(path.dirname(wranglerPath), { recursive: true });
  await fs.writeFile(wranglerPath, wranglerToml, "utf8");
  logLine(`部署运营后台 Worker：${workerName}`);

  // 运营后台是可选基础设施：部署需要「Workers Scripts Write / Admin」权限，部分账号的自动 Token
  // 只有读权限（授权环节已实测并记录）——失败时跳过而不是中断建站，网站（Pages）照常上线；
  // 询盘后台/产品上下架暂时缺失，用户改手工 Token 重跑 client-setup 即可补齐。
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const deploy = spawnSync(npx, ["--yes", "wrangler", "deploy", "--config", "ops/worker/wrangler.client.toml"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      WRANGLER_SEND_METRICS: "false",
    },
    timeout: 240000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const opsDeployed = deploy.status === 0;
  if (!opsDeployed) {
    const detail = ((deploy.stderr || "") + "\n" + (deploy.stdout || "")).trim().split(/\r?\n/).filter(Boolean).slice(-6).join("\n");
    logLine("⚠️ 运营后台 Worker 部署失败（Token 缺 Workers Scripts 写权限或网络问题）——跳过，网站照常上线");
    for (const line of detail.split("\n")) logLine(`   ｜ ${line}`);
    logLine("   补齐方式：手工建一个模板「Edit Cloudflare Workers」的 Token（加 Pages/KV 编辑权限）重跑 client-setup");
  }

  let opsBase = "";
  if (opsDeployed) {
    // 5) worker secret OPS_ADMIN_KEY (so the confirm page API uses the same key)
    const secretRes = await cfFetch(token, "PUT", `/accounts/${accountId}/workers/scripts/${workerName}/secrets`, {
      name: "OPS_ADMIN_KEY",
      text: adminKey,
      type: "secret_text",
    });
    if (!secretRes.ok) throw new Error(explainCfError("写入 Worker 管理密钥", secretRes));
    logLine("已写入 Worker 管理密钥");

    // 5b) 后台「产品/文章上下架」凭据（老客户仓没有这两个 Secret 时安静跳过，后台对应功能自动隐藏）
    const ghToken = String(process.env.OPS_GH_TOKEN || "").trim();
    const ghRepo = String(process.env.OPS_GH_REPO || "").trim();
    if (ghToken && ghRepo) {
      for (const [name, textValue] of [
        ["OPS_GH_TOKEN", ghToken],
        ["OPS_GH_REPO", ghRepo],
      ]) {
        const put = await cfFetch(token, "PUT", `/accounts/${accountId}/workers/scripts/${workerName}/secrets`, {
          name,
          text: textValue,
          type: "secret_text",
        });
        if (!put.ok) throw new Error(explainCfError(`写入 Worker 密钥 ${name}`, put));
      }
      logLine("已写入 Worker GitHub 凭据（后台可上下架产品/文章）");
    } else {
      logLine("未配置 OPS_GH_TOKEN/OPS_GH_REPO：跳过（后台上下架功能不启用）");
    }

    opsBase = subdomain ? `https://${workerName}.${subdomain}.workers.dev` : "";
  } else {
    logLine("未部署运营后台：网站询盘表单暂不接入后台（不影响页面展示与建站完成）");
  }

  const pagesUrl = `https://${project}.pages.dev`;
  const infra = {
    version: 1,
    site: siteId,
    pages_project: project,
    pages_url: pagesUrl,
    worker_name: opsDeployed ? workerName : "",
    workers_dev_subdomain: subdomain,
    ops_base_url: opsBase,
    ops_deploy_ok: opsDeployed,
    kv_namespace_id: kvId,
    updated_at: new Date().toISOString(),
  };
  await fs.mkdir(path.join(root, "state"), { recursive: true });
  await fs.writeFile(path.join(root, "state", "infra.json"), JSON.stringify(infra, null, 2) + "\n", "utf8");
  logLine(opsDeployed ? `完成：网站地址 ${pagesUrl} ｜ 运营后台 ${opsBase}/admin` : `完成：网站地址 ${pagesUrl}（运营后台未部署，网站功能正常）`);
  return infra;
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  try {
    const infra = await setupInfra({ root: args.root });
    if (args.json) console.log(JSON.stringify({ ok: true, ...infra }, null, 2));
  } catch (error) {
    console.error(`✗ ${error?.message || error}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
