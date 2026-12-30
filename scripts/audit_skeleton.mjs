#!/usr/bin/env node
/**
 * Skeleton audit — verifies every homepage follows the site-factory skeleton contract:
 *   1. Hero block (first screen): data-skeleton="hero" with a real H1 + primary CTA
 *      and a real hero visual image (hero-bg <img> / background-image / data-hero-image).
 *   2. Trust strip (second screen): data-skeleton="trust-strip" with cards for
 *      lead_time, capacity/scale, certification and response.
 *   3. Order: hero appears before the trust strip.
 * When baseDir is given, the hero image file is checked on disk (exists, inside the site
 * folder, >= 1KB), so a broken or placeholder background fails the audit.
 *
 *   node scripts/audit_skeleton.mjs --site mbr-es-mx --json
 *   node scripts/audit_skeleton.mjs --all --dir dist --json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./lib/site_factory_core.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

export const REQUIRED_FACTS = ["lead_time", "certification", "response"];
export const CAPACITY_FACTS = ["capacity", "capacity_scale", "installed_base", "production_capacity"];
export const HERO_IMAGE_MIN_BYTES = 1024;

function stripTags(fragment) {
  return String(fragment || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** Find the hero main visual inside the hero block only: data-hero-image → CSS .hero url() → <img> in hero → inline url(). */
export function extractHeroImage(text, heroIndex = 0) {
  const source = String(text || "");
  const rest = source.slice(heroIndex);
  const stops = [
    rest.search(/data-skeleton=["']trust-strip["']/i),
    rest.indexOf("<!-- SKELETON:TRUST_STRIP"),
    rest.indexOf("<section"),
  ].filter((idx) => idx > 0);
  const slice = rest.slice(0, stops.length ? Math.min(...stops) : 8000);
  const explicit = /<[^>]*\bdata-hero-image=["']([^"']+)["']/i.exec(slice);
  if (explicit) return { src: explicit[1], via: "data-hero-image" };
  const styleBlocks = source.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || [];
  for (const block of styleBlocks) {
    const css = block.replace(/^<style[^>]*>/i, "").replace(/<\/style>$/i, "");
    const heroRule = /(?:^|[}\s,])\.hero\s*\{([^}]*)\}/i.exec(css);
    if (!heroRule) continue;
    const url = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(heroRule[1]);
    if (url && !/^(none|linear-gradient)/i.test(url[1].trim())) return { src: url[1].trim(), via: "css-background" };
  }
  const img = /<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(slice);
  if (img) return { src: img[1], via: "img" };
  const inline = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(slice);
  if (inline) return { src: inline[1].trim(), via: "inline-background" };
  return null;
}

export function auditHeroImage(html, { heroIndex = 0, baseDir } = {}) {
  const found = extractHeroImage(html, heroIndex);
  const remediation = "首屏放一张真实主视觉底图（产品/工厂/应用场景，建议 ≥1600px 宽 JPG/WebP），用 <img class=\"hero-bg\" src=\"img/...\"> 或 background-image 引用；scaffold_site.mjs 用 --hero-image 指定并复制进 sites/<site>/img/";
  if (!found) {
    return { ok: false, detail: "首屏 hero 缺少主视觉底图（未发现 <img> / background-image / data-hero-image）", remediation };
  }
  const src = String(found.src || "").trim();
  const remote = /^(https?:)?\/\//i.test(src) || /^data:/i.test(src);
  if (!baseDir || remote) {
    return {
      ok: true,
      detail: `主视觉底图: ${src}（来源 ${found.via}${remote ? "，远程地址未校验文件" : "，未校验文件存在"}）`,
      remediation,
    };
  }
  const base = path.resolve(baseDir);
  const clean = decodeURIComponent(src.replace(/[?#].*$/, ""));
  const abs = path.resolve(base, clean);
  const inside = abs === base || abs.startsWith(base + path.sep);
  if (!inside) {
    return { ok: false, detail: `主视觉底图路径越出站点目录: ${src}`, remediation };
  }
  let size = 0;
  let reason = "";
  try {
    const stat = fs.statSync(abs);
    if (stat.isFile()) size = stat.size;
    else reason = "不是文件";
  } catch {
    reason = "文件不存在";
  }
  if (!reason && size < HERO_IMAGE_MIN_BYTES) reason = `文件过小（${size} 字节 < ${HERO_IMAGE_MIN_BYTES}）`;
  if (reason) return { ok: false, detail: `主视觉底图不可用: ${src}（${reason}）`, remediation };
  return { ok: true, detail: `主视觉底图: ${src}（${found.via}，${Math.round(size / 1024)} KB）`, remediation };
}

export function auditSkeletonHtml(html, { site = "unknown", baseDir } = {}) {
  const text = String(html || "");
  const checks = [];
  const add = (id, ok, detail, remediation) => checks.push({ id, ok, detail, ...(ok ? {} : { remediation }) });

  const heroMatch = /data-skeleton=["']hero["']/i.exec(text);
  add("skeleton.hero_block", Boolean(heroMatch), heroMatch ? "存在首屏 hero 区块" : "缺少 data-skeleton=\"hero\" 区块",
    "在模板首屏容器加 data-skeleton=\"hero\"");
  if (heroMatch) {
    const heroSlice = text.slice(heroMatch.index, heroMatch.index + 6000);
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(heroSlice);
    const h1Text = h1 ? stripTags(h1[1]) : "";
    add("skeleton.hero_h1", h1Text.length >= 20, h1Text ? `H1: ${h1Text.slice(0, 80)}` : "hero 内没有 H1",
      "首屏 H1 写清产品 + 应用场景/工况，长度 >= 20 字符");
    const primaryCta = /<a\b[^>]*class=["'][^"']*btn[^"']*primary[^"']*["'][^>]*>[\s\S]*?<\/a>/i.test(heroSlice);
    add("skeleton.hero_primary_cta", primaryCta, primaryCta ? "hero 包含主 CTA" : "hero 缺少主 CTA 按钮（class 含 btn + primary）",
      "首屏放一个视觉主 CTA（询盘/报价），文案写清下一步动作");
    const visual = auditHeroImage(text, { heroIndex: heroMatch.index, baseDir });
    add("skeleton.hero_visual_image", visual.ok, visual.detail, visual.remediation);
  }

  const stripMatch = /data-skeleton=["']trust-strip["']/i.exec(text);
  add("skeleton.trust_strip", Boolean(stripMatch), stripMatch ? "存在第二屏关键事实条" : "缺少 data-skeleton=\"trust-strip\" 区块",
    "在 hero 下方加关键事实条（由 content/site-facts.yaml 渲染）");
  const facts = [];
  if (stripMatch) {
    const stripSlice = text.slice(stripMatch.index, stripMatch.index + 4000);
    const cardRe = /data-fact=["']([a-z0-9_]+)["'][^>]*>\s*<b[^>]*>([\s\S]*?)<\/b>\s*<span[^>]*>([\s\S]*?)<\/span>/gi;
    let m;
    while ((m = cardRe.exec(stripSlice))) {
      facts.push({ key: m[1].toLowerCase(), value: stripTags(m[2]), label: stripTags(m[3]) });
    }
    const keys = new Set(facts.map((f) => f.key));
    const missing = REQUIRED_FACTS.filter((k) => !keys.has(k));
    if (!CAPACITY_FACTS.some((k) => keys.has(k))) missing.push("capacity");
    add("skeleton.trust_facts_complete", missing.length === 0 && facts.length >= 3,
      `事实卡 ${facts.length} 张: ${facts.map((f) => `${f.key}=${f.value}`).join(" | ") || "无"}`,
      `补齐缺失事实: ${missing.join(", ")}（写入 content/site-facts.yaml 的 trust_strip）`);
    const emptyValue = facts.filter((f) => !f.value || !f.label);
    add("skeleton.trust_values_nonempty", facts.length > 0 && emptyValue.length === 0,
      emptyValue.length ? `空值卡片: ${emptyValue.map((f) => f.key).join(", ")}` : "所有事实卡都有主值与说明",
      "每张事实卡保留 value（短数值）和 label（买家视角说明）");
    add("skeleton.hero_before_strip", Boolean(heroMatch) && heroMatch.index < stripMatch.index,
      heroMatch && heroMatch.index < stripMatch.index ? "hero 在事实条之前（第二屏顺序正确）" : "事实条出现在 hero 之前",
      "首屏 hero 之后紧跟事实条");
  }

  // ---- 设计质量门禁（design.*）：防止「模板味/排版事故」再次上线 ----
  const pageLang = (/<html\b[^>]*\blang=["']([^"']+)["']/i.exec(text)?.[1] || "").toLowerCase();
  const factsTooLong = facts.filter((f) => f.value.length > 24);
  add("design.trust_values_compact", factsTooLong.length === 0,
    factsTooLong.length ? `事实值过长（>24 字符）: ${factsTooLong.map((f) => `${f.key}="${f.value}"`).join(" | ")}` : "事实条主值都是短数值（<=24 字符）",
    "把长句子拆开：value 只留短数值（如 '3 млн комплектов'），说明写 label；构建器会自动降字号但应尽量避免");

  const catalogImgs = [];
  const prodStarts = [];
  for (const m of text.matchAll(/<div class="prod\b[^>]*>/gi)) prodStarts.push(m.index);
  for (let i = 0; i < prodStarts.length; i += 1) {
    const chunk = text.slice(prodStarts[i], prodStarts[i + 1] ?? prodStarts[i] + 4000);
    const img = /<div class="ph[^"]*">\s*<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(chunk);
    if (img) catalogImgs.push(img[1].trim());
  }
  if (catalogImgs.length >= 2) {
    const unique = new Set(catalogImgs).size;
    const hero = extractHeroImage(text);
    const heroSrc = hero ? String(hero.src || "").replace(/^\.\//, "") : "";
    const heroReused = heroSrc && catalogImgs.some((src) => src.replace(/^\.\//, "") === heroSrc);
    add("design.catalog_images_varied", unique >= 2 && !heroReused,
      unique >= 2
        ? `产品卡使用 ${unique} 张不同图片/共 ${catalogImgs.length} 张卡${heroReused ? "；但复用了首屏主视觉图" : ""}`
        : `产品卡 ${catalogImgs.length} 张全部使用同一张图（${catalogImgs[0]}）${heroReused ? "，且就是首屏主视觉" : ""}`,
      "每款产品应有独立产品图（大模型审片/启发式分配），找不到时用其它厂区/场景图轮换，禁止全部回退到头图或首屏图");
  } else {
    add("design.catalog_images_varied", true, "产品卡未渲染图片（占位模板或少于 2 张卡），跳过图片多样性检查");
  }

  if (pageLang && !pageLang.startsWith("zh") && !pageLang.startsWith("ja")) {
    const withoutStyle = text
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<div class="demo-badge"[^>]*>[\s\S]*?<\/div>/gi, " ")
      .replace(/<script(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<a\b[^>]*>\s*[\u4e00-\u9fff]+\s*<\/a>/gi, " ");
    const cjkMatch = /[\u4e00-\u9fff][\u4e00-\u9fff\s，。、；：（）()·\-—]{0,24}/.exec(withoutStyle);
    add("design.no_source_language_leak", !cjkMatch,
      cjkMatch ? `页面（含 JSON-LD/alt）残留中文: "${cjkMatch[0].slice(0, 40)}"` : `页面语言 ${pageLang}，未发现中文残留`,
      "对外语站清掉中文字符串：公司名用品牌/拉丁公司名，产品/规格/JSON-LD 全部本地化（这是硬伤，会被母语买家立刻识破）");
  } else {
    add("design.no_source_language_leak", true, "中文页面或未声明 lang，跳过语言残留检查");
  }

  const failures = checks.filter((c) => !c.ok);
  return { site, ok: failures.length === 0, checks, failures };
}

function listSites(root, dirName) {
  const dir = path.join(root, dirName);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()
      && !entry.name.startsWith(".")
      && fs.existsSync(path.join(dir, entry.name, "index.html")))
    .map((entry) => entry.name)
    .sort();
}

function main() {
  const args = parseArgs(process.argv.slice(2), ["json", "all", "help"]);
  if (args.help) {
    console.log("用法: node scripts/audit_skeleton.mjs (--site <id> | --all) [--dir sites|dist] [--path <html>] [--json]");
    process.exit(0);
  }
  const root = path.resolve(args.root || DEFAULT_ROOT);
  const dirName = args.dir || "sites";
  const asJson = Boolean(args.json);
  const targets = [];
  if (args.path) targets.push({ site: args.site || path.basename(path.dirname(args.path)), file: path.resolve(args.path) });
  else {
    const sites = args.all ? listSites(root, dirName) : (args.site ? [args.site] : []);
    if (!sites.length) {
      console.error("请指定 --site <id> 或 --all");
      process.exit(1);
    }
    for (const site of sites) targets.push({ site, file: path.join(root, dirName, site, "index.html") });
  }
  const results = [];
  for (const target of targets) {
    if (!fs.existsSync(target.file)) {
      results.push({ site: target.site, path: target.file, ok: false, checks: [], failures: [{ id: "skeleton.file", detail: "文件不存在" }] });
      continue;
    }
    const result = auditSkeletonHtml(fs.readFileSync(target.file, "utf8"), { site: target.site, baseDir: path.dirname(target.file) });
    results.push({ ...result, path: target.file });
  }
  const ok = results.every((r) => r.ok);
  const payload = { ok, dir: dirName, results };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    for (const r of results) {
      console.log(`${r.ok ? "✓" : "✗"} ${r.site} (${r.path})`);
      for (const check of r.checks) console.log(`  [${check.ok ? "PASS" : "FAIL"}] ${check.id} — ${check.detail}`);
    }
  }
  process.exit(ok ? 0 : 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
