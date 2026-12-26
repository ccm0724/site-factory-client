#!/usr/bin/env node
/**
 * trust_intake.mjs — 把「官网 / 上传资料」自动变成信任台账（content/site-facts.yaml → sites.<id>.trust）
 *
 * 输入：
 *   state/intake_report.json（intake_profile.mjs 产出，含 trust_draft：官网页面 + 上传文档 + 素材清单）
 *   client.config.yaml（客户自己填的所在地/邮箱/电话/认证名/可选 trust 块）
 *   content/materials/（证书扫描件 → sites/<id>/docs/，工厂视频 → sites/<id>/video/，工厂照片 → sites/<id>/img/）
 *
 * 行为：
 *   - 只填有出处 / 有文件的值，不猜不编；已存在的手工值优先，自动写入的字段记在 trust.intake_auto，可随资料更新刷新
 *   - 不改 last_verified：必须人工核对后运行 --confirm 才写核验日期（清 noindex / 过 live 闸门的最后一步）
 *   - 输出缺项清单（与 pipelines/lib_trust.evaluate_trust 的必填口径一致）+ state/trust_report.json
 *
 * 用法：
 *   node scripts/trust_intake.mjs --site acme-mx [--write] [--json]
 *   node scripts/trust_intake.mjs --site acme-mx --confirm      # 缺项为空时写入 last_verified=今天
 *   node scripts/trust_intake.mjs --site acme-mx --report state/intake_report.json --config client.config.yaml
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parseArgs } from "./lib/site_factory_core.mjs";
import {
  extractTrustDraft,
  missingTrustFields,
  trustLedgerFromDraft,
  upsertTrustBlock,
} from "./lib/trust_intake.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const text = (value) => (value === undefined || value === null ? "" : String(value).trim());
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function ymd(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function listSiteFiles(siteDir) {
  const out = new Set();
  const walk = async (dir, prefix = "") => {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      else out.add(rel);
    }
  };
  await walk(siteDir);
  return out;
}

async function loadJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function loadYaml(file) {
  try {
    return parseYaml(await fs.readFile(file, "utf8")) || {};
  } catch {
    return {};
  }
}

function loadFallbackDraft(manifest) {
  const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
  return { assets, draft: extractTrustDraft({ assets }) };
}

/**
 * Run the intake → trust ledger pipeline for one site.
 * `write` persists site-facts.yaml + copies scans/videos; `confirm` also stamps last_verified when nothing is missing.
 */
export async function runTrustIntake({
  root = DEFAULT_ROOT,
  siteId,
  reportPath = "state/intake_report.json",
  configPath = "client.config.yaml",
  write = false,
  confirm = false,
  now = new Date(),
} = {}) {
  const sid = text(siteId);
  if (!SITE_ID_RE.test(sid)) {
    throw new Error("--site 需要合法的站点代号（小写字母/数字/连字符，3–40 位，例如 acme-mx）");
  }
  const factsPath = path.join(root, "content", "site-facts.yaml");
  let factsText = "";
  try {
    factsText = await fs.readFile(factsPath, "utf8");
  } catch {
    throw new Error("找不到 content/site-facts.yaml：请先运行 scaffold_site.mjs 或 client_setup.mjs 生成站点骨架");
  }
  let facts = {};
  try {
    facts = parseYaml(factsText) || {};
  } catch (error) {
    throw new Error(`content/site-facts.yaml 解析失败：${String(error?.message || error).slice(0, 160)}`);
  }
  if (!isPlainObject(facts?.sites?.[sid])) {
    throw new Error(`content/site-facts.yaml 里没有 sites.${sid} 数据块（先运行 scaffold_site.mjs）`);
  }
  const existingTrust = isPlainObject(facts.sites[sid].trust) ? facts.sites[sid].trust : {};

  // ---- draft: from intake report, or degrade to the asset manifest only ----
  const report = await loadJson(path.join(root, reportPath));
  let draft = isPlainObject(report?.trust_draft) ? report.trust_draft : null;
  let source = draft ? reportPath : "";
  if (!draft) {
    const manifest = await loadJson(path.join(root, "content", "materials", "assets", "manifest.json"));
    const fallback = loadFallbackDraft(manifest);
    draft = fallback.draft;
    source = fallback.assets.length
      ? "content/materials/assets/manifest.json（仅素材：还没跑过 intake_profile，官网/文档信息未采集）"
      : "空（未找到 state/intake_report.json 与素材清单）";
  }

  // ---- client config (allows client-entered facts + optional `trust:` block) ----
  let config = await loadYaml(path.join(root, configPath));
  if (!isPlainObject(config)) config = {};
  if (config.website_url === undefined && report?.brand_hints?.official_website) {
    config = { ...config, website_url: report.brand_hints.official_website };
  }

  const built = trustLedgerFromDraft(draft, { config, existing: existingTrust, siteId: sid });
  const trust = built.trust;
  const persist = Boolean(write || confirm);
  const siteDir = path.join(root, "sites", sid);

  // ---- copy scan / video / factory photos into sites/<id>/ ----
  const copied = [];
  const copyErrors = [];
  const planned = new Set();
  for (const copy of built.copies) {
    const fromAbs = path.join(root, ...copy.from.split("/"));
    const toAbs = path.join(root, "sites", sid, ...copy.to.split("/"));
    planned.add(copy.to);
    if (!persist) continue;
    try {
      const src = await fs.stat(fromAbs);
      if (!src.isFile()) continue;
      let need = true;
      try {
        const cur = await fs.stat(toAbs);
        need = cur.size !== src.size;
      } catch {
        need = true;
      }
      if (!need) continue;
      await fs.mkdir(path.dirname(toAbs), { recursive: true });
      await fs.copyFile(fromAbs, toAbs);
      copied.push({ kind: copy.kind, to: copy.to });
    } catch (error) {
      copyErrors.push(`${copy.kind === "scan" ? "证书扫描件" : copy.kind === "video" ? "工厂视频" : "工厂照片"} ${copy.from} 复制失败：${String(error?.message || error).slice(0, 120)}`);
    }
  }

  const diskFiles = await listSiteFiles(siteDir);
  const fileExists = (rel) => {
    const clean = String(rel || "").replace(/^\/+/, "");
    return diskFiles.has(clean) || planned.has(clean);
  };
  let missing = missingTrustFields(trust, { fileExists });

  // ---- --confirm: human verification gate ----
  let confirmed = false;
  let error = "";
  if (confirm) {
    const blockers = missing.filter((item) => item.key !== "last_verified");
    if (blockers.length) {
      error = "还有缺项，不能标记核验通过（先把下面这些补齐，再运行 --confirm）";
      missing = blockers;
    } else {
      trust.last_verified = ymd(now);
      confirmed = true;
      missing = missingTrustFields(trust, { fileExists });
    }
  }

  // ---- persist ----
  let written = false;
  if (persist && !error) {
    const nextText = upsertTrustBlock(factsText, sid, trust);
    await fs.writeFile(factsPath, nextText, "utf8");
    written = true;
    const stateDir = path.join(root, "state");
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(
      path.join(stateDir, "trust_report.json"),
      `${JSON.stringify({
        version: 1,
        generated_at: now.toISOString(),
        site: sid,
        source,
        auto_paths: built.autoPaths,
        manual_paths: built.manualPaths,
        copied,
        copy_errors: copyErrors,
        confirmed,
        last_verified: text(trust.last_verified),
        missing,
      }, null, 2)}\n`,
      "utf8",
    );
  }

  return {
    ok: !error,
    error,
    site: sid,
    source,
    written,
    confirmed,
    last_verified: text(trust.last_verified),
    auto_paths: built.autoPaths,
    manual_paths: built.manualPaths,
    copies: built.copies.map((copy) => ({ kind: copy.kind, to: copy.to })),
    copied,
    copy_errors: copyErrors,
    missing,
    trust,
  };
}

export function formatTrustReport(result) {
  const lines = [];
  const sid = result.site || "<site>";
  lines.push(`信任台账（${sid}）`);
  lines.push(`  资料源：${result.source || "（无）"}`);
  const auto = result.auto_paths || [];
  lines.push(auto.length ? `  自动填入 ${auto.length} 项：${auto.join("、")}` : "  自动填入：0 项（资料里没识别到新的可信字段）");
  const manual = result.manual_paths || [];
  if (manual.length) lines.push(`  保留人工值 ${manual.length} 项：${manual.slice(0, 8).join("、")}${manual.length > 8 ? " 等" : ""}`);
  if (result.copied?.length) lines.push(`  文件归档：${result.copied.map((item) => item.to).join("、")}`);
  else if (result.copies?.length) lines.push(`  待归档文件：${result.copies.map((item) => item.to).join("、")}（加 --write 后复制到 sites/${sid}/）`);
  for (const message of result.copy_errors || []) lines.push(`  ! ${message}`);
  if (result.error) {
    lines.push(`  ✗ ${result.error}`);
  }
  if (result.missing?.length) {
    lines.push(`  还缺 ${result.missing.length} 项：`);
    for (const item of result.missing) lines.push(`    - ${item.key} — ${item.label}`);
    lines.push(`  下一步：补齐后运行 node scripts/trust_intake.mjs --site ${sid} --confirm`);
  } else if (result.confirmed) {
    lines.push(`  ✓ 台账齐全，已写入核验日期 last_verified=${result.last_verified}`);
  } else if (result.ok) {
    lines.push(`  ✓ 必填项已齐；人工核对后运行 node scripts/trust_intake.mjs --site ${sid} --confirm 写入核验日期（preview 站解除 noindex）`);
  }
  if (!result.written) lines.push("  （预演模式：未写入任何文件；加 --write 才会写入 content/site-facts.yaml 并归档文件）");
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ["write", "confirm", "json", "help"]);
  if (args.help) {
    console.log([
      "用法: node scripts/trust_intake.mjs --site <id> [--write] [--confirm] [--json]",
      "      --write     把起草结果写进 content/site-facts.yaml 的 trust:，并归档证书扫描件/工厂视频/照片",
      "      --confirm   缺项为空时写入 last_verified=今天（核验动作；preview 站由此解除 noindex）",
      "      --report    默认 state/intake_report.json（intake_profile.mjs 产出）",
      "      --config    默认 client.config.yaml（客户填的所在地/邮箱/电话/认证名；可选 trust: 块）",
      "      --root      仓库根目录（默认脚本上一级）",
    ].join("\n"));
    return;
  }
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  const result = await runTrustIntake({
    root,
    siteId: args.site,
    reportPath: args.report || "state/intake_report.json",
    configPath: args.config || "client.config.yaml",
    write: Boolean(args.write),
    confirm: Boolean(args.confirm),
  });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatTrustReport(result));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`✗ 信任台账生成失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
