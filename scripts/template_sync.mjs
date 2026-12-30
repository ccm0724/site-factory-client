#!/usr/bin/env node
/**
 * template_sync.mjs — 客户仓模板自愈：把公开模板仓的最新受管文件同步进当前仓库并触发重建
 *
 * 解决的问题：以前模板升级（新版式、新设计系统、脚本修复）只能靠客户去开通页点一次「重跑」才下发；
 * 现在客户仓自带 .github/workflows/template-sync.yml（每周自动 + 可手动 dispatch），本脚本对比
 * 模板仓 .template-manifest.json 列出的受管文件，有差异就整批提交并触发 client-setup 重新生成发布，
 * 客户不需要做任何操作。
 *
 * 受管范围：仅 .template-manifest.json 的 files（scripts/、pipelines/、content/industry-skeletons/ 等）。
 * 永不触碰客户自己的东西：client.config.yaml、content/materials/**、content/drafts/**、sites/**、state/**。
 *
 * 用法：
 *   node scripts/template_sync.mjs            # 同步 + 提交 + 推送 + 触发 client-setup
 *   node scripts/template_sync.mjs --dry-run  # 只打印会同步哪些文件，不写不提交
 * 环境变量：GH_TOKEN / GITHUB_TOKEN（Actions 自动注入）、GITHUB_REPOSITORY（owner/repo）、
 *           TEMPLATE_REPO（默认 ccm0724/site-factory-client）、TEMPLATE_BRANCH（默认 main）
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_REPO_DEFAULT = "ccm0724/site-factory-client";
export const TEMPLATE_BRANCH_DEFAULT = "main";

/** 纯函数（可单测）：对比模板仓与本地仓库的 tree blob sha，返回需要同步的受管文件（已排序，scripts/lib 优先） */
export function diffManagedFiles(manifestFiles, templateTree, localTree) {
  const libRank = (p) => (p.startsWith("scripts/lib/") ? 0 : 1);
  return [...new Set(manifestFiles || [])]
    .filter((p) => typeof p === "string" && templateTree.has(p) && localTree.get(p) !== templateTree.get(p))
    .sort((a, b) => libRank(a) - libRank(b) || a.localeCompare(b));
}

export function treeToShaMap(treeData) {
  const map = new Map();
  for (const entry of (treeData && Array.isArray(treeData.tree) ? treeData.tree : [])) {
    if (entry && entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
      map.set(entry.path, entry.sha);
    }
  }
  return map;
}

export function buildCommitMessage(changed) {
  const shown = changed.slice(0, 6).join("、") + (changed.length > 6 ? ` 等 ${changed.length} 个` : "");
  return `chore: 自动同步最新站点模板（${shown}）`;
}

function apiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "site-factory-template-sync",
  };
}

async function ghJson(url, headers, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${url.replace("https://api.github.com", "")}`);
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}

export async function syncTemplate({ root = process.cwd(), token, repoFull, templateRepo = TEMPLATE_REPO_DEFAULT, branch = TEMPLATE_BRANCH_DEFAULT, dryRun = false, log = console.log } = {}) {
  if (!token) throw new Error("缺少 GH_TOKEN/GITHUB_TOKEN");
  if (!repoFull || !/^[^/]+\/[^/]+$/.test(repoFull)) throw new Error("缺少 GITHUB_REPOSITORY（owner/repo）");
  if (repoFull.toLowerCase() === templateRepo.toLowerCase()) {
    log("当前仓库就是公开模板仓本身，跳过同步。");
    return { status: "skipped", reason: "template-repo", changed: [] };
  }
  const headers = apiHeaders(token);

  const manifestRes = await fetch(`https://raw.githubusercontent.com/${templateRepo}/${TEMPLATE_BRANCH_DEFAULT}/.template-manifest.json`, {
    headers: { "user-agent": "site-factory-template-sync" },
  });
  if (!manifestRes.ok) throw new Error(`读取模板清单失败：HTTP ${manifestRes.status}`);
  const manifest = await manifestRes.json().catch(() => null);
  const files = manifest && Array.isArray(manifest.files) ? manifest.files : [];
  if (!files.length) throw new Error("模板清单里没有受管文件");

  const [tTreeData, lTreeData] = await Promise.all([
    ghJson(`https://api.github.com/repos/${templateRepo}/git/trees/${TEMPLATE_BRANCH_DEFAULT}?recursive=1`, headers),
    ghJson(`https://api.github.com/repos/${repoFull}/git/trees/${encodeURIComponent(branch)}?recursive=1`, headers),
  ]);
  if (tTreeData?.truncated || lTreeData?.truncated) throw new Error("仓库文件过多被截断，无法对比");
  const changed = diffManagedFiles(files, treeToShaMap(tTreeData), treeToShaMap(lTreeData));
  if (!changed.length) {
    log("模板已是最新，无需同步。");
    return { status: "up-to-date", changed: [] };
  }
  log(`发现 ${changed.length} 个受管文件有更新：${changed.join("、")}`);
  if (dryRun) return { status: "dry-run", changed };

  // 1) 写入本地并提交推送（git 已被 actions/checkout 配置好持久化凭据）
  for (const rel of changed) {
    if (rel.includes("..") || path.isAbsolute(rel)) throw new Error(`非法模板路径：${rel}`);
    const raw = await fetch(`https://raw.githubusercontent.com/${templateRepo}/${TEMPLATE_BRANCH_DEFAULT}/${rel}`, {
      headers: { "user-agent": "site-factory-template-sync" },
    });
    if (!raw.ok) throw new Error(`拉取模板文件失败：${rel}（HTTP ${raw.status}）`);
    const text = await raw.text();
    const dest = path.join(root, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, text, "utf8");
  }
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" });
  git(["add", "--", ...changed]);
  const staged = git(["diff", "--cached", "--name-only"]).trim();
  if (!staged) {
    log("工作区内容与模板仓一致（无实际变更），跳过提交。");
    return { status: "up-to-date", changed: [] };
  }
  git(["-c", "user.name=site-factory-bot", "-c", "user.email=site-factory-bot@users.noreply.github.com", "commit", "-m", buildCommitMessage(changed)]);
  git(["push", "origin", `HEAD:${branch}`]);
  log(`已提交并推送到 ${branch}。`);

  // 2) 触发重建发布（只有已完成首次初始化的仓库才触发；未初始化的由开通页流程负责）
  if (!existsSync(path.join(root, "state/setup_complete.json"))) {
    log("仓库尚未完成首次初始化：只同步模板，不触发重建（开通时会自动用最新模板）。");
    return { status: "synced-not-dispatched", changed };
  }
  const res = await fetch(`https://api.github.com/repos/${repoFull}/actions/workflows/client-setup.yml/dispatches`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: branch }),
  });
  if (res.status !== 204 && !res.ok) {
    throw new Error(`模板已同步，但触发 client-setup 失败（HTTP ${res.status}）：请到 Actions 手动运行「client setup」`);
  }
  log("已触发 client-setup：约 5–8 分钟后网站按最新模板重新生成并发布。");
  return { status: "synced-and-dispatched", changed };
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  const repoFull = process.env.GITHUB_REPOSITORY || "";
  const templateRepo = process.env.TEMPLATE_REPO || TEMPLATE_REPO_DEFAULT;
  const branch = process.env.TEMPLATE_BRANCH || TEMPLATE_BRANCH_DEFAULT;
  try {
    const result = await syncTemplate({ root: process.cwd(), token, repoFull, templateRepo, branch, dryRun });
    console.log(`[template_sync] ${result.status}${result.changed?.length ? `（${result.changed.length} 个文件）` : ""}`);
  } catch (error) {
    console.error(`[template_sync] 失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
