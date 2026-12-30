#!/usr/bin/env node
/**
 * 首次使用 · 资料采集与企业画像（intake_profile）
 *
 * 把「用户上传的资料 + 用户提供的官网」拆解成建站可用的三类输入：
 *   1) 文本资料（md/txt/html/csv + docx/xlsx/pptx 纯文字版）→ 画像候选（每条附证据、待用户确认）
 *   2) 图片素材（本地图片 + 官网 og:image / hero / 产品 / 工厂 / logo）→ content/materials/assets/ + manifest.json
 *   3) 首屏主视觉建议（横版、≥1200×480、≥16KB，优先 og:image / hero / 工厂产线）→ 供 scaffold --hero-image auto 直接使用
 *
 * 用法：
 *   node scripts/intake_profile.mjs --url https://www.example.com [--url ...] [--site <id>] \
 *     [--materials content/materials] [--max-pages 6] [--max-images 24] [--timeout 15000] \
 *     [--offline] [--allow-local] [--apply] [--json]
 *
 * 规则：
 *   - 所有输出都标 `requires_confirmation: true` / 证据来源；不自动把候选写进 profile.yaml（除非显式 --apply，只写 brand_assets）。
 *   - 官网只抓同源页面（默认 ≤6 页，优先 about/product/contact/quality 等链接）；单图 ≤6MB；拒绝内网/本机地址（除非 --allow-local）。
 *   - 不绕过登录、验证码、付费墙；抓不到就提示用户上传资料。
 *   - 不编造任何事实：hero 候选不达标时 `hero: null` 并给出补图问题。
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { parseArgs } from "./lib/site_factory_core.mjs";
import { extractPdfText, extractPdfJpegs } from "./lib/pdf_text.mjs";
import { extractTrustDraft } from "./lib/trust_intake.mjs";
import { curateAssetsWithVision } from "./lib/vision_assets.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const ASSETS_SUBDIR = "content/materials/assets";
export const MATERIALS_SUBDIR = "content/materials";
export const HERO_MIN_WIDTH = 1200;
export const HERO_MIN_HEIGHT = 480;
export const HERO_MIN_BYTES = 16 * 1024;
export const MAX_ASSET_BYTES = 6 * 1024 * 1024;

export const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"]);
export const TEXT_EXTS = new Set([".md", ".txt", ".html", ".htm", ".csv", ".tsv", ".json", ".xml", ".yml", ".yaml"]);
export const DOC_EXTS = new Set([".docx", ".xlsx", ".pptx", ".pdf", ".doc", ".xls", ".ppt"]);
const IGNORED_MATERIAL_NAMES = new Set(["如何上传资料.txt", "README.md", "readme.md", ".gitkeep", ".DS_Store"]);
const IMAGE_FILE_RE = /\.(jpe?g|png|webp|gif|avif|svg|ico)$/i;
const USER_AGENT = "site-factory-intake/1.0 (+asset collection for user-provided business)";

/* ------------------------------------------------------------------ */
/* URL guard                                                           */
/* ------------------------------------------------------------------ */

/** Only public http(s) hosts; localhost/private ranges are refused unless allowLocal. */
export function assertFetchableUrl(raw, { allowLocal = false } = {}) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw new Error(`URL 格式错误: ${raw}`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`只支持 http/https URL: ${raw}`);
  if (!allowLocal) {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isPrivate =
      host === "localhost" || host === "::1" || host === "0.0.0.0" || host === "127.0.0.1" ||
      host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.") ||
      host.startsWith("169.254.") || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost");
    if (isPrivate) {
      throw new Error(`拒绝抓取内网/本机地址 ${url.hostname}（如确需本地测试，加 --allow-local）`);
    }
  }
  return url.href;
}

/* ------------------------------------------------------------------ */
/* Image sniffing (no dependencies)                                    */
/* ------------------------------------------------------------------ */

export function imageInfo(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length < 12) return null;
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: "png", mime: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.toString("latin1", 0, 4) === "GIF8" && buf.length >= 10) {
    return { format: "gif", mime: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG (scan for SOFn segment)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset += 1; continue; }
      let marker = buf[offset + 1];
      while (marker === 0xff && offset + 2 < buf.length) { offset += 1; marker = buf[offset + 1]; }
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const len = buf.readUInt16BE(offset);
      if (len < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 < buf.length) {
        return {
          format: "jpg", mime: "image/jpeg",
          height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5),
        };
      }
      offset += len;
    }
    return { format: "jpg", mime: "image/jpeg", width: 0, height: 0 };
  }
  // WebP
  if (buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const chunk = buf.toString("latin1", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: "webp", mime: "image/webp", width, height };
    }
    if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return {
        format: "webp", mime: "image/webp",
        width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { format: "webp", mime: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return { format: "webp", mime: "image/webp", width: 0, height: 0 };
  }
  // AVIF (ISO BMFF: look for ispe box)
  if (buf.length >= 16 && buf.toString("latin1", 4, 8) === "ftyp") {
    const brand = buf.toString("latin1", 8, 12);
    if (brand === "avif" || brand === "avis") {
      const idx = buf.indexOf("ispe", 8);
      if (idx >= 0 && idx + 16 <= buf.length) {
        return { format: "avif", mime: "image/avif", width: buf.readUInt32BE(idx + 8), height: buf.readUInt32BE(idx + 12) };
      }
      return { format: "avif", mime: "image/avif", width: 0, height: 0 };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* HTML parsing                                                        */
/* ------------------------------------------------------------------ */

export function decodeEntities(input) {
  const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };
  return String(input ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return m; }
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      try { return String.fromCodePoint(Number(dec)); } catch { return m; }
    })
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

export function parseAttributes(tag) {
  const attrs = {};
  const body = String(tag)
    .replace(/^<\s*[a-zA-Z][a-zA-Z0-9:-]*/, "")
    .replace(/\/?>$/, "");
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(body))) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

export function stripHtml(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<template\b[\s\S]*?<\/template>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

/** Largest URL from a srcset attribute (descriptor width or density). */
export function parseSrcset(srcset, baseUrl) {
  const out = [];
  for (const part of String(srcset || "").split(",")) {
    const bits = part.trim().split(/\s+/);
    if (!bits[0]) continue;
    const descriptor = bits[1] || "";
    const width = /^(\d+)w$/i.exec(descriptor);
    const density = /^([\d.]+)x$/i.exec(descriptor);
    try {
      const url = new URL(bits[0], baseUrl).href;
      if (!/^https?:/i.test(url)) continue;
      out.push({ url, width: width ? Number(width[1]) : 0, density: density ? Number(density[1]) : 1 });
    } catch {
      // ignore malformed candidate
    }
  }
  out.sort((a, b) => (b.width - a.width) || (b.density - a.density));
  return out;
}

function resolveHttpUrl(raw, baseUrl) {
  if (!raw) return null;
  const cleaned = decodeEntities(String(raw).trim());
  if (!cleaned || /^(data:|blob:|javascript:|mailto:|tel:)/i.test(cleaned)) return null;
  try {
    const url = new URL(cleaned, baseUrl);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function looksLikeSvg(url) {
  return /\.svg(?:$|[?#])/i.test(url);
}

/**
 * Extract text, meta, links, contact info and image candidates from one HTML page.
 * Image candidates carry `source` (og / twitter / img / srcset / css / preload) + `hint` (class/id/alt) for role guessing.
 */
export function extractPage(html, pageUrl) {
  const source = String(html ?? "");
  const baseHref = /<base\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(source)?.[1];
  const baseUrl = resolveHttpUrl(baseHref, pageUrl) || pageUrl;
  const htmlTag = /<html\b[^>]*>/i.exec(source)?.[0] || "";
  const lang = parseAttributes(htmlTag).lang || "";
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] || "").replace(/\s+/g, " ").trim();
  const meta = {};
  for (const tag of source.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = parseAttributes(tag);
    const key = (attrs.property || attrs.name || attrs.itemprop || "").toLowerCase();
    if (key && attrs.content !== undefined) meta[key] = decodeEntities(attrs.content).trim();
  }
  const links = [];
  const seenLinks = new Set();
  for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseAttributes(`<a ${match[1]}>`);
    const href = resolveHttpUrl(attrs.href, baseUrl);
    if (!href) continue;
    const anchor = { url: href, text: stripHtml(match[2]).slice(0, 120), rel: attrs.rel || "" };
    if (!seenLinks.has(href)) { seenLinks.add(href); links.push(anchor); }
  }
  const images = [];
  const seenImages = new Set();
  const addImage = (raw, sourceKind, extra = {}) => {
    const url = resolveHttpUrl(raw, baseUrl);
    if (!url || looksLikeSvg(url) || seenImages.has(url)) return;
    seenImages.add(url);
    images.push({
      url, source: sourceKind,
      alt: String(extra.alt || "").replace(/\s+/g, " ").trim().slice(0, 200),
      hint: String(extra.hint || "").slice(0, 160),
    });
  };

  // og:image / twitter:image first (strongest hero signal)
  for (const key of ["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"]) {
    if (meta[key]) addImage(meta[key], "og", { alt: meta["og:image:alt"] || meta["twitter:image:alt"] || meta.description || "" });
  }
  // <link rel="preload" as="image" href> and icons
  const icons = [];
  for (const tag of source.match(/<link\b[^>]*>/gi) || []) {
    const attrs = parseAttributes(tag);
    const rel = String(attrs.rel || "").toLowerCase();
    const href = resolveHttpUrl(attrs.href || attrs.imagesrcset, baseUrl);
    if (!href) continue;
    if (rel.includes("preload") && String(attrs.as || "").toLowerCase() === "image") addImage(href, "preload");
    if (rel.includes("icon") && !rel.includes("apple-touch-icon-precomposed")) icons.push({ url: href, rel });
  }
  // <img> and <source>
  for (const match of source.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const tag = match[0];
    const attrs = parseAttributes(tag);
    // 附近容器（轮播/横幅区）的 class/id 往往比图片自身更能说明用途：banImg / swiper-slide / banner …
    const before = source.slice(Math.max(0, match.index - 600), match.index);
    const nearTokens = [];
    for (const m of before.matchAll(/<(?:div|section|ul|li|figure|a)\b[^>]*?(?:class|id)\s*=\s*["']([^"']+)["']/gi)) {
      nearTokens.push(m[1]);
    }
    const nearHint = nearTokens.slice(-2).join(" ");
    const hint = [attrs.class, attrs.id, attrs.alt, nearHint].filter(Boolean).join(" ").slice(0, 240);
    const srcsetBest = parseSrcset(attrs.srcset || attrs["data-srcset"], baseUrl)[0]?.url;
    const lazy = attrs["data-src"] || attrs["data-original"] || attrs["data-lazy-src"] || attrs["data-lazy"];
    const primary = attrs.src && !/^data:/i.test(attrs.src) ? attrs.src : "";
    const chosen = attrs.srcset || attrs["data-srcset"] ? srcsetBest : lazy || primary;
    for (const candidate of [chosen, lazy, primary]) {
      if (candidate) addImage(candidate, "img", { alt: attrs.alt || "", hint });
    }
  }
  // inline background-image:url(...)
  for (const tag of source.match(/<[a-z0-9]+\b[^>]*\bstyle\s*=\s*["'][^"']*url\([^"']*["'][^>]*>/gi) || []) {
    const attrs = parseAttributes(tag);
    const hint = [attrs.class, attrs.id].filter(Boolean).join(" ");
    for (const match of String(attrs.style || "").matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
      addImage(match[1], "css", { hint });
    }
  }

  const text = stripHtml(source);
  const emailSet = new Set();
  for (const match of source.matchAll(/href=["']mailto:([^"'?]+)/gi)) emailSet.add(decodeURIComponent(match[1]).trim());
  for (const match of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) emailSet.add(match[0]);
  const phones = [];
  for (const match of source.matchAll(/href=["']tel:([^"']+)/gi)) {
    const phone = decodeURIComponent(match[1]).replace(/\s+/g, " ").trim();
    if (phone && !phones.includes(phone)) phones.push(phone);
  }
  const canonical = resolveHttpUrl(/<link\b[^>]*rel=["']canonical["'][^>]*>/i.exec(source)?.[0]?.match(/href=["']([^"']+)/i)?.[1], baseUrl);

  return {
    url: pageUrl,
    title,
    description: meta.description || meta["og:description"] || "",
    siteName: meta["og:site_name"] || "",
    ogImage: meta["og:image"] || "",
    themeColor: meta["theme-color"] || "",
    lang,
    canonical,
    text,
    links,
    images,
    icons,
    emails: [...emailSet].filter((item) => item.length <= 120),
    phones,
    meta,
  };
}

/* ------------------------------------------------------------------ */
/* Asset roles / hero selection                                        */
/* ------------------------------------------------------------------ */

export function classifyRole({ filename = "", alt = "", hint = "", source = "", width = 0, height = 0 } = {}) {
  const s = `${filename} ${alt} ${hint}`.toLowerCase();
  const ratio = width && height ? width / height : 0;
  const text = `${alt} ${hint} ${filename}`.toLowerCase();
  if (/favicon|(^|[\s_\-\/.])(icon|ico|arrow|btn|button|sprite|qrcode|qr[-_]?code|share|wechat|weixin|weibo|douyin|play|close|search|menu|loading|spacer|pixel)([\s_\-\/.]|$)/.test(filename.toLowerCase())) return "icon";
  if (/(^|[^a-z])logo([^a-z]|$)|brand[-_]?mark|site[-_]?logo|公司标志|商标/.test(text) && !/banner/.test(text)) return "logo";
  if (width && height && width <= 420 && height <= 420 && ratio >= 0.6 && ratio <= 1.8 && !alt && source !== "og") return "logo";
  if (/certificat|certificad|certificado|chung[-_ ]?nhan|chứng nhận|证书|award|iso[-_ ]?\d/.test(s)) return "certificate";
  // 首屏/轮播大图常见命名：banImg / swiper / slider / carousel / focus / banner / hero / cover …
  if (source === "og" || /hero|banner|banimg|ban[-_]?img|cover|slide|swiper|slider|carousel|jssor|flexslider|main[-_]?visual|key[-_]?visual|主视觉|首屏|轮播|焦点|\bkv\b/.test(s)) return "hero";
  if (/factory|plant\b|planta|f[aá]brica|workshop|production|producci[oó]n|manufactur|facility|aerial|drone|产线|车间|工厂|厂区|航拍|nha[-_ ]?may|nhà máy|xưởng|warehouse|almac[eé]n|kho b[aã]i|showroom/.test(s)) return "factory";
  if (/product|producto|produit|san[-_ ]?pham|sản phẩm|sku|cpimg|product[-_]?img|membrane|membrana|màng|pump|bomba|bơm|valve|v[aá]lvula|filter|filtro|lọc|设备|产品|catalog/.test(s)) return "product";
  if (ratio >= 1.4 && width >= 1200) return "scene";
  if (width && height && width <= 400 && height <= 400) return "logo";
  return "other";
}

export function scoreAsset(asset) {
  let score = 0;
  const ratio = asset.width && asset.height ? asset.width / asset.height : 0;
  if (asset.origin === "website") score += 1;
  if (asset.source === "og") score += 6;
  if (asset.role === "hero") score += 5;
  else if (asset.role === "factory") score += 3;
  else if (asset.role === "scene") score += 2;
  else if (asset.role === "product") score += 1;
  else if (asset.role === "icon") score -= 12;
  else if (asset.role === "logo") score -= 8;
  else if (asset.role === "certificate") score -= 4;
  if (asset.width >= 1920) score += 3;
  else if (asset.width >= 1600) score += 2;
  else if (asset.width >= 1200) score += 1;
  if (ratio >= 1.4 && ratio <= 2.4) score += 2;
  else if (ratio >= 1.2 && ratio <= 3) score += 1;
  if (asset.bytes >= 40 * 1024 && asset.bytes <= 1500 * 1024) score += 2;
  if (asset.alt) score += 1;
  if (/factory|plant|planta|f[aá]brica|production|产线|车间|工厂|nhà máy|nha[-_ ]?may/.test(`${asset.alt || ""} ${asset.filename || asset.file || ""}`.toLowerCase())) score += 2;
  // 大模型视觉审片结果优先于启发式：直接以 hero_score 拉开差距
  if (asset.vision && typeof asset.vision.hero_score === "number") {
    let visionScore = asset.vision.hero_score;
    if (asset.vision.embedded_text && asset.vision.text_script && asset.vision.text_script !== "none") visionScore -= 2;
    if (asset.vision.has_people) visionScore -= 0.5;
    if (asset.vision.usable === false) visionScore -= 8;
    score = Math.round(visionScore * 10) + score * 0.01;
  }
  return score;
}

export function heroEligible(asset) {
  if (!asset) return { ok: false, reason: "无素材" };
  if (!["jpg", "png", "webp"].includes(String(asset.format || "").toLowerCase())) {
    return { ok: false, reason: `格式 ${asset.format || "?"} 不适合做首屏大图（需 JPG/PNG/WebP）` };
  }
  if (!asset.width || !asset.height) return { ok: false, reason: "无法读取宽高" };
  if (asset.width < HERO_MIN_WIDTH || asset.height < HERO_MIN_HEIGHT) {
    return { ok: false, reason: `尺寸 ${asset.width}×${asset.height} 小于 ${HERO_MIN_WIDTH}×${HERO_MIN_HEIGHT}` };
  }
  const ratio = asset.width / asset.height;
  if (ratio < 1.2 || ratio > 3.2) return { ok: false, reason: `宽高比 ${ratio.toFixed(2)} 不适合首屏横幅（需 1.2–3.2）` };
  if (asset.bytes < HERO_MIN_BYTES) return { ok: false, reason: `文件过小（${asset.bytes}B < ${HERO_MIN_BYTES}B）` };
  if (["logo", "certificate", "icon"].includes(asset.role)) return { ok: false, reason: `角色为 ${asset.role}` };
  if (asset.vision && asset.vision.usable === false) return { ok: false, reason: `大模型审片判定不可用（${asset.vision.role}）` };
  return { ok: true };
}

export function pickHeroAsset(assets = []) {
  const eligible = [];
  let rejected = 0;
  for (const asset of assets) {
    if (heroEligible(asset).ok) eligible.push(asset);
    else rejected += 1;
  }
  // 有视觉审片结果时按 hero_score 排序；没有则回退到启发式分数
  eligible.sort((a, b) => (scoreAsset(b) - scoreAsset(a)) || (b.width - a.width) || String(a.file).localeCompare(String(b.file)));
  const seen = new Set();
  const candidates = [];
  for (const asset of eligible) {
    if (candidates.length >= 5) break;
    if (seen.has(asset.sha256)) continue;
    seen.add(asset.sha256);
    candidates.push({
      asset_id: asset.id,
      file: asset.file,
      origin: asset.origin,
      source_url: asset.source_url || null,
      page_url: asset.page_url || asset.source_file || null,
      width: asset.width,
      height: asset.height,
      bytes: asset.bytes,
      format: asset.format,
      sha256: asset.sha256,
      role: asset.role,
      score: scoreAsset(asset),
      ...(asset.vision ? { vision: asset.vision } : {}),
    });
  }
  return { hero: candidates[0] || null, candidates, rejected_count: rejected };
}

/* ------------------------------------------------------------------ */
/* OOXML (docx / xlsx / pptx) text extraction via stdlib zlib          */
/* ------------------------------------------------------------------ */

export function extractZipEntries(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (buf.length < 22) throw new Error("不是有效的 ZIP/OOXML 文件（文件过小）");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP/OOXML 文件（找不到 EOCD）");
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < total; i += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;
    if (compressedSize > 20 * 1024 * 1024 || uncompressedSize > 30 * 1024 * 1024) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(raw); } catch { continue; }
    } else continue;
    entries.set(name, data);
  }
  return entries;
}

function xmlToText(xml) {
  return decodeEntities(
    String(xml || "")
      .replace(/<\/(?:w|a):p>/g, "\n")
      .replace(/<\/(?:w|a):tc>/g, "\t")
      .replace(/<\/(?:w|a):tr>/g, "\n")
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  ).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function xlsxText(entries) {
  const shared = [];
  const sharedXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  for (const si of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const texts = [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeEntities(m[1]));
    shared.push(texts.join(""));
  }
  const sheetNames = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  const chunks = [];
  for (const name of sheetNames) {
    const xml = entries.get(name).toString("utf8");
    const rows = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = parseAttributes(`<c ${cell[1]}>`);
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cell[2])?.[1] || "";
        if (attrs.t === "s") cells.push(shared[Number(raw)] ?? "");
        else if (attrs.t === "inlineStr") cells.push([...cell[2].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeEntities(m[1])).join(""));
        else cells.push(decodeEntities(raw));
      }
      if (cells.some((value) => value !== "")) rows.push(cells.join("\t"));
    }
    if (rows.length) chunks.push(`# ${path.posix.basename(name)}\n${rows.join("\n")}`);
  }
  return chunks.join("\n\n");
}

/** Extract plain text from docx/xlsx/pptx (pure Node). PDF/legacy Office are reported as unsupported. */
export function extractDocumentText(filename, buffer) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  if (ext === ".docx") {
    const entries = extractZipEntries(buffer);
    const xml = entries.get("word/document.xml")?.toString("utf8");
    if (!xml) throw new Error("docx 缺少 word/document.xml");
    return { supported: true, text: xmlToText(xml) };
  }
  if (ext === ".pptx") {
    const entries = extractZipEntries(buffer);
    const slides = [...entries.keys()]
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
    const text = slides.map((name, index) => `# slide ${index + 1}\n${xmlToText(entries.get(name).toString("utf8"))}`).join("\n\n");
    return { supported: true, text };
  }
  if (ext === ".xlsx") {
    const entries = extractZipEntries(buffer);
    return { supported: true, text: xlsxText(entries) };
  }
  if (ext === ".pdf") {
    const extracted = extractPdfText(buffer);
    if (extracted.hasText) return { supported: true, text: extracted.text };
    return {
      supported: false,
      text: "",
      note: "PDF 里没有可抽取的文字（可能是扫描件/图片版，或字体未带文字映射）；请另存为 PPTX/Word 或把关键参数贴进 content/materials/ 的 .md 文件",
    };
  }
  if ([".doc", ".xls", ".ppt"].includes(ext)) {
    return { supported: false, text: "", note: `旧版 Office 格式 ${ext} 无法直接拆解，请另存为 ${ext}x 或 .txt` };
  }
  return { supported: false, text: "", note: "未知文档格式" };
}

/**
 * Extract embedded raster images from docx/pptx (OOXML media) and JPEG images embedded in PDF
 * so product photos / hero banners inside a customer's PPTX/PDF become candidate assets. Pure stdlib.
 */
export const DOC_IMAGE_LIMIT = 24;
export function extractDocumentImages(filename, buffer) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  if (ext === ".pdf") {
    try {
      return extractPdfJpegs(buffer, {
        limit: DOC_IMAGE_LIMIT,
        filter: (data) => {
          if (data.length < 8 * 1024 || data.length > MAX_ASSET_BYTES) return false;
          const info = imageInfo(data);
          return Boolean(info && info.width >= 320 && info.height >= 200);
        },
      })
        .map((image) => ({ name: image.name, buffer: image.buffer, info: imageInfo(image.buffer) }))
        .filter((image) => image.info && image.info.width && image.info.height);
    } catch {
      return [];
    }
  }
  const prefix = ext === ".pptx" ? "ppt/media/" : ext === ".docx" ? "word/media/" : "";
  if (!prefix) return [];
  let entries;
  try {
    entries = extractZipEntries(buffer);
  } catch {
    return [];
  }
  const out = [];
  for (const [name, data] of entries) {
    if (!name.startsWith(prefix)) continue;
    const imageExt = path.posix.extname(name).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".webp"].includes(imageExt)) continue;
    if (data.length < 8 * 1024 || data.length > MAX_ASSET_BYTES) continue;
    const info = imageInfo(data);
    if (!info || !info.width || !info.height) continue;
    if (info.width < 320 || info.height < 200) continue;
    out.push({ name: path.posix.basename(name), buffer: data, info });
    if (out.length >= DOC_IMAGE_LIMIT) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Candidate extraction (always evidence-backed, never auto-applied)   */
/* ------------------------------------------------------------------ */

function findSentences(text, pattern, limit = 3) {
  const out = [];
  const clean = String(text || "").replace(/\s+/g, " ");
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  let match;
  while ((match = re.exec(clean)) && out.length < limit) {
    const start = Math.max(0, match.index - 40);
    const snippet = clean.slice(start, Math.min(clean.length, match.index + match[0].length + 60)).trim();
    if (!out.includes(snippet)) out.push(snippet);
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

const CERT_RE = /\bISO\s?(?:9001|14001|45001|13485|22000|50001)(?:\s*:\s*\d{4})?\b/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const LEAD_TIME_RE = /(?:lead[\s-]*time|delivery[\s-]*time|plazo\s+de\s+entrega|tiempo\s+de\s+entrega|thời\s+gian\s+giao\s+hàng|giao\s+hàng\s+trong)[^.\n]{0,70}/gi;
const MOQ_RE = /(?:MOQ|minimum\s+order(?:\s+quantity)?|pedido\s+m[ií]nimo|số\s+lượng\s+tối\s+thiểu)[^.\n]{0,60}/gi;
const FOUNDED_RE = /(?:\bsince\b|\bdesde\b|established|est\.?|thành\s+lập|founded|成立)[^.\n]{0,24}\b(19|20)\d{2}\b/gi;
const YEARS_RE = /(\d{1,3})\s*\+?\s*(?:años?|years?|năm)\s*(?:de\s+|of\s+|kinh\s+)?(?:experiencia|experience|kinh\s+nghiệm)/gi;

/**
 * Extract candidate facts from crawled pages / uploaded docs.
 * Every candidate is a hint with evidence; `requires_confirmation: true` — never written to profile.yaml automatically.
 */
export function extractProfileCandidates({ pages = [], docs = [] } = {}) {
  const found = new Map();
  const add = (field, value, evidence, confidence = "medium") => {
    const cleanValue = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!cleanValue) return;
    const key = `${field}::${cleanValue.toLowerCase()}`;
    if (!found.has(key)) found.set(key, { field, value: cleanValue, evidence: [], confidence, requires_confirmation: true });
    const entry = found.get(key);
    if (evidence && !entry.evidence.includes(evidence)) entry.evidence.push(evidence);
  };
  const scanText = (text, evidence) => {
    for (const match of String(text || "").matchAll(CERT_RE)) add("company.certifications_hint", match[0].replace(/\s+/g, " ").toUpperCase(), evidence, "high");
    for (const match of String(text || "").matchAll(EMAIL_RE)) add("contacts.email_hint", match[0], evidence, "high");
    for (const snippet of findSentences(text, LEAD_TIME_RE)) add("export_facts.lead_time_hint", snippet, evidence, "low");
    for (const snippet of findSentences(text, MOQ_RE)) add("export_facts.moq_hint", snippet, evidence, "low");
    for (const snippet of findSentences(text, FOUNDED_RE)) add("company.founded_hint", snippet, evidence, "low");
    for (const match of String(text || "").matchAll(YEARS_RE)) add("company.years_hint", match[1], evidence, "medium");
  };
  for (const page of pages) {
    if (page.siteName) add("company.name_hint", page.siteName, page.url, "medium");
    else if (page.title) add("company.website_title", page.title, page.url, "low");
    for (const email of page.emails || []) add("contacts.email_hint", email, page.url, "high");
    for (const phone of page.phones || []) add("contacts.phone_hint", phone, page.url, "high");
    scanText(page.text, page.url);
  }
  for (const doc of docs) scanText(doc.text, doc.path);
  return [...found.values()].sort((a, b) => a.field.localeCompare(b.field) || a.value.localeCompare(b.value));
}

/* ------------------------------------------------------------------ */
/* Filesystem scanning                                                 */
/* ------------------------------------------------------------------ */

function sanitizeBase(value, fallback = "asset") {
  const cleaned = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function extFromFormat(format) {
  return format === "jpeg" ? "jpg" : format;
}

async function walkFiles(dir, baseDir, skipDirNames = new Set(["assets"])) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirNames.has(entry.name)) continue;
      out.push(...await walkFiles(abs, baseDir, skipDirNames));
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, abs).split(path.sep).join("/"));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

async function fetchBuffer(url, { fetchImpl, timeoutMs, maxBytes, headers = {} }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { redirect: "follow", headers: { "user-agent": USER_AGENT, ...headers }, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared && declared > maxBytes) throw new Error(`响应过大（${declared} 字节 > ${maxBytes}）`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`响应过大（${buf.length} 字节 > ${maxBytes}）`);
    return { buffer: buf, contentType: res.headers.get("content-type") || "", finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

const PAGE_PRIORITY_RE = /(about|nosotros|empresa|qui[eé]nes|company|profile|perfil|gioi[-_ ]?thieu|giới thiệu|product|producto|produit|san[-_ ]?pham|sản phẩm|contact|contacto|contacte|li[eê]n[-_ ]?he|liên hệ|certificat|certificado|chung[-_ ]?nhan|chứng nhận|quality|calidad|chat[-_ ]?luong|factory|planta|nha[-_ ]?may|nhà máy|solution|soluci[oó]n|capabilit|nang[-_ ]?luc)/i;
const SKIP_EXT_RE = /\.(?:jpg|jpeg|png|gif|webp|avif|svg|ico|pdf|zip|rar|7z|mp4|mp3|css|js|json|xml|docx?|xlsx?|pptx?)(?:$|[?#])/i;

/**
 * Crawl a company website (same origin only) for text + image candidates.
 * Errors are captured per page (returned in `errors`); only invalid URLs throw.
 */
export async function crawlWebsite(startUrl, {
  fetchImpl = globalThis.fetch,
  maxPages = 6,
  timeoutMs = 15000,
  allowLocal = false,
  log = null,
} = {}) {
  const start = assertFetchableUrl(startUrl, { allowLocal });
  const origin = new URL(start).origin;
  const queue = [{ url: start, priority: 0 }];
  const queued = new Set([start]);
  const pages = [];
  const images = new Map();
  const errors = [];
  while (queue.length && pages.length < maxPages) {
    queue.sort((a, b) => a.priority - b.priority);
    const job = queue.shift();
    let html = "";
    let finalUrl = job.url;
    try {
      const fetched = await fetchBuffer(job.url, {
        fetchImpl, timeoutMs, maxBytes: 2.5 * 1024 * 1024,
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      finalUrl = fetched.finalUrl;
      const ct = fetched.contentType.toLowerCase();
      if (ct && !ct.includes("html") && !ct.includes("xml")) {
        errors.push({ url: job.url, error: `非 HTML 内容（${ct.split(";")[0]}）` });
        continue;
      }
      html = fetched.buffer.toString("utf8");
    } catch (error) {
      errors.push({ url: job.url, error: error?.message || String(error) });
      if (job.url === start) break;
      continue;
    }
    const page = extractPage(html, finalUrl);
    pages.push(page);
    if (log) log(`  · 已解析 ${finalUrl}（${page.title || "无标题"}，候选图片 ${page.images.length}）`);
    for (const image of page.images) {
      if (!/^https?:/.test(image.url)) continue;
      let host = "";
      try { host = new URL(image.url).hostname; } catch { continue; }
      const publicHost = !/^(localhost|127\.|10\.|192\.168\.|0\.0\.0\.0$|\[?::1\]?$)/i.test(host);
      if (host === new URL(origin).hostname || publicHost || allowLocal) {
        if (!images.has(image.url)) images.set(image.url, { ...image, page_url: page.url, page_index: pages.length - 1 });
      }
    }
    for (const link of page.links) {
      if (pages.length + queue.length >= maxPages + 4) break;
      let parsed;
      try { parsed = new URL(link.url); } catch { continue; }
      if (parsed.origin !== origin) continue;
      if (SKIP_EXT_RE.test(parsed.pathname)) continue;
      parsed.hash = "";
      const normalized = parsed.href;
      if (queued.has(normalized)) continue;
      queued.add(normalized);
      const priority = PAGE_PRIORITY_RE.test(`${parsed.pathname} ${link.text}`) ? 0 : 1;
      queue.push({ url: normalized, priority });
    }
  }
  const sortedImages = [...images.values()].sort((a, b) => {
    const rank = (img) => (img.source === "og" ? 0 : 1);
    return rank(a) - rank(b) || a.page_index - b.page_index;
  });
  return {
    start_url: start,
    origin,
    pages: pages.map((page) => ({
      url: page.url, title: page.title, description: page.description, lang: page.lang,
      siteName: page.siteName, ogImage: page.ogImage, themeColor: page.themeColor,
      text: page.text, chars: page.text.length, emails: page.emails, phones: page.phones,
    })),
    images: sortedImages,
    errors,
  };
}

/* ------------------------------------------------------------------ */
/* Intake orchestration                                                */
/* ------------------------------------------------------------------ */

export function buildIntakeQuestions({ profile = {}, hero = null, assets = [], themeColor = "", hasWebsite = false, hasEmailCandidate = false } = {}) {
  const brand = profile?.brand_assets || {};
  const questions = [];
  const ask = (field, priority, question) => questions.push({ field, priority, question });
  if (!hero && !brand.hero_image) {
    ask("brand_assets.hero_image", "critical", `官网/上传资料中没有找到适合首屏的横版主视觉（需 ≥${HERO_MIN_WIDTH}×${HERO_MIN_HEIGHT}、JPG/PNG/WebP、≥16KB）；请上传真实工厂/产线/产品/场景大图（建议 ≥1600px 宽）`);
  }
  const roles = new Set(assets.map((item) => item.role));
  if (!brand.logo && !roles.has("logo")) {
    ask("brand_assets.logo", "recommended", "请提供公司 Logo（清晰 PNG/SVG；官网或上传资料里也未识别到）");
  }
  if (!brand.theme_color && !themeColor) {
    ask("brand_assets.theme_color", "recommended", "请确认品牌主色（#RRGGBB，用于按钮/强调色；官网 meta theme-color 也未提供）");
  }
  if (!brand.photo_library?.length && !["product", "factory", "scene"].some((role) => roles.has(role))) {
    ask("brand_assets.photo_library", "recommended", "请提供产品/工厂/应用场景实拍图（至少 3 张，用于产品卡、案例与首屏备选；禁止用网图冒充）");
  }
  if (!brand.visual_tone) {
    ask("brand_assets.visual_tone", "recommended", "请确认品牌视觉风格与语气（如：专业工程 / 高性价比工厂 / 高端定制）");
  }
  if (!profile?.contacts && !hasEmailCandidate) {
    ask("contacts", "critical", "请提供询盘接收邮箱/WhatsApp 及响应时区（官网与资料中未识别到邮箱）");
  }
  if (!hasWebsite && !brand.official_website) {
    ask("brand_assets.official_website", "recommended", "请提供企业官网 URL（用于补充文案、图片素材与品牌信号）");
  }
  return questions;
}

/**
 * First-run collection: local uploads under content/materials/** + one or more company websites.
 * Writes content/materials/assets/* + manifest.json + state/intake_report.json; returns the report.
 */
export async function collectIntake({
  root = DEFAULT_ROOT,
  urls = [],
  site = null,
  materialsDir = MATERIALS_SUBDIR,
  maxPages = 6,
  maxImages = 24,
  timeoutMs = 15000,
  offline = false,
  allowLocal = false,
  fetchImpl = globalThis.fetch,
  log = null,
  env = process.env,
  visionAsk = null,
  enableVision = true,
} = {}) {
  const assetsDir = path.join(root, ASSETS_SUBDIR);
  const stateDir = path.join(root, "state");
  await fs.mkdir(assetsDir, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  const manifestPath = path.join(assetsDir, "manifest.json");

  let manifest = { version: 1, assets: [] };
  try {
    const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (parsed && Array.isArray(parsed.assets)) manifest = parsed;
  } catch {
    // fresh manifest
  }
  const assets = [...manifest.assets];
  const byHash = new Map(assets.filter((item) => item.sha256).map((item) => [item.sha256, item]));
  const usedNames = new Set(assets.map((item) => item.file));
  const warnings = [];
  const filesInventory = [];
  const docsForCandidates = [];
  const pagesForReport = [];
  const themeColors = [];
  const websites = [];

  const uniqueFileName = async (base, format) => {
    const ext = format === "jpeg" ? "jpg" : format;
    const stem = sanitizeBase(base);
    let name = `${stem}.${ext}`;
    let index = 2;
    let exists = true;
    while (exists) {
      exists = usedNames.has(name);
      if (!exists) {
        exists = await fs.access(path.join(assetsDir, name)).then(() => true, () => false);
      }
      if (exists) {
        name = `${stem}-${index}.${ext}`;
        index += 1;
      }
    }
    usedNames.add(name);
    return name;
  };

  const storeAsset = async ({ buffer, info, desiredBase, origin, source, sourceUrl = null, pageUrl = null, sourceFile = null, alt = "", hint = "", filename = "" }) => {
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    const existing = byHash.get(sha256);
    if (existing) {
      if (pageUrl && existing.page_url && existing.page_url !== pageUrl && !(existing.found_on || []).includes(pageUrl)) {
        existing.found_on = [...(existing.found_on || []), pageUrl];
      }
      return existing;
    }
    const format = extFromFormat(info.format);
    const file = await uniqueFileName(desiredBase, format);
    await fs.writeFile(path.join(assetsDir, file), buffer);
    const role = classifyRole({ filename, alt, hint, source, width: info.width, height: info.height });
    const asset = {
      id: `asset-${String(assets.length + 1).padStart(3, "0")}-${sha256.slice(0, 8)}`,
      file,
      origin,
      source,
      source_url: sourceUrl,
      page_url: pageUrl,
      source_file: sourceFile,
      alt: alt || "",
      role,
      width: info.width,
      height: info.height,
      bytes: buffer.length,
      format,
      mime: info.mime,
      sha256,
      score: 0,
      found_on: pageUrl ? [pageUrl] : [],
    };
    asset.score = scoreAsset(asset);
    assets.push(asset);
    byHash.set(sha256, asset);
    return asset;
  };

  // ---- 1) Local uploads ----
  const materialsAbs = path.join(root, materialsDir);
  const relFiles = await walkFiles(materialsAbs, materialsAbs);
  const localFiles = relFiles.filter((rel) => !IGNORED_MATERIAL_NAMES.has(path.posix.basename(rel)));
  if (log && localFiles.length) log(`[intake] 扫描上传资料 ${localFiles.length} 个文件（${materialsDir}/）`);
  for (const rel of localFiles) {
    const abs = path.join(materialsAbs, ...rel.split("/"));
    const ext = path.extname(rel).toLowerCase();
    const stat = await fs.stat(abs);
    const displayPath = `${materialsDir.replace(/\/$/, "")}/${rel}`;
    if (IMAGE_EXTS.has(ext)) {
      if (stat.size > MAX_ASSET_BYTES) {
        warnings.push(`图片过大已跳过（>${Math.round(MAX_ASSET_BYTES / 1024 / 1024)}MB）：${displayPath}`);
        filesInventory.push({ path: displayPath, kind: "image", format: ext.slice(1), bytes: stat.size, skipped: true });
        continue;
      }
      const buffer = await fs.readFile(abs);
      const info = imageInfo(buffer);
      if (!info || !info.width || !info.height) {
        warnings.push(`无法识别图片尺寸，已跳过：${displayPath}`);
        filesInventory.push({ path: displayPath, kind: "image", format: ext.slice(1), bytes: stat.size, skipped: true });
        continue;
      }
      const base = path.posix.basename(rel, ext);
      const asset = await storeAsset({
        buffer, info, desiredBase: `upload-${base}`, origin: "upload", source: "upload",
        sourceFile: displayPath, filename: rel, alt: base.replace(/[-_]+/g, " "),
      });
      filesInventory.push({
        path: displayPath, kind: "image", format: info.format, width: info.width, height: info.height,
        bytes: buffer.length, role: asset.role, asset_file: asset.file, characters: 0,
      });
      continue;
    }
    if (TEXT_EXTS.has(ext)) {
      const buffer = await fs.readFile(abs);
      const raw = buffer.subarray(0, 2 * 1024 * 1024).toString("utf8");
      const text = [".html", ".htm"].includes(ext) ? extractPage(raw, `file:///${rel}`).text : raw.replace(/^\uFEFF/, "");
      filesInventory.push({ path: displayPath, kind: "text", format: ext.slice(1), bytes: stat.size, characters: text.length });
      docsForCandidates.push({ path: displayPath, text });
      continue;
    }
    if (DOC_EXTS.has(ext)) {
      if (stat.size > 15 * 1024 * 1024) {
        warnings.push(`文档过大已跳过（>15MB）：${displayPath}`);
        filesInventory.push({ path: displayPath, kind: "document", format: ext.slice(1), bytes: stat.size, characters: 0, skipped: true });
        continue;
      }
      const buffer = await fs.readFile(abs);
      try {
        const extracted = extractDocumentText(rel, buffer);
        let docImages = 0;
        if (ext === ".pptx" || ext === ".docx" || ext === ".pdf") {
          const stem = path.posix.basename(rel, ext);
          for (const [imgIndex, image] of extractDocumentImages(rel, buffer).entries()) {
            await storeAsset({
              buffer: image.buffer,
              info: image.info,
              desiredBase: `doc-${stem}-${imgIndex + 1}`,
              origin: "upload",
              source: ext.slice(1),
              sourceFile: displayPath,
              filename: image.name,
              alt: "",
            });
            docImages += 1;
          }
        }
        filesInventory.push({
          path: displayPath, kind: "document", format: ext.slice(1), bytes: stat.size,
          characters: extracted.text.length, supported: extracted.supported,
          ...(docImages ? { images: docImages } : {}),
          ...(extracted.note ? { note: extracted.note } : {}),
        });
        if (!extracted.supported && extracted.note) warnings.push(`${displayPath}：${extracted.note}`);
        if (extracted.text) docsForCandidates.push({ path: displayPath, text: extracted.text });
      } catch (error) {
        warnings.push(`文档解析失败：${displayPath}（${error.message}）`);
        filesInventory.push({ path: displayPath, kind: "document", format: ext.slice(1), bytes: stat.size, characters: 0, supported: false });
      }
      continue;
    }
    filesInventory.push({ path: displayPath, kind: "other", format: ext.replace(/^\./, "") || "unknown", bytes: stat.size, characters: 0 });
  }

  // ---- 2) Website crawl + image download ----
  if (offline) {
    if (urls.length) warnings.push("--offline 模式已忽略 --url（未访问网络）");
  } else {
    for (const rawUrl of urls) {
      const start = assertFetchableUrl(rawUrl, { allowLocal });
      const sourceSite = { start_url: start, status: "ok", pages: [], pages_found: 0, images_found: 0, images_downloaded: 0, errors: [] };
      if (log) log(`[intake] 采集官网 ${start}`);
      let crawl;
      try {
        crawl = await crawlWebsite(start, { fetchImpl, maxPages, timeoutMs, allowLocal, log });
      } catch (error) {
        sourceSite.status = "error";
        sourceSite.errors.push({ url: start, error: error.message });
        websites.push(sourceSite);
        warnings.push(`官网采集失败 ${start}：${error.message}`);
        continue;
      }
      sourceSite.pages_found = crawl.pages.length;
      sourceSite.errors = crawl.errors;
      sourceSite.pages = crawl.pages.map((page) => ({
        url: page.url, title: page.title, chars: page.chars, lang: page.lang, images_hint: page.ogImage ? 1 : 0,
      }));
      for (const page of crawl.pages) {
        pagesForReport.push(page);
        if (page.themeColor && !themeColors.includes(page.themeColor)) themeColors.push(page.themeColor);
      }
      if (!crawl.pages.length) {
        sourceSite.status = "error";
        warnings.push(`官网 ${start} 未能抓取到任何页面（${crawl.errors[0]?.error || "无响应"}）；可改用上传资料方式`);
        websites.push(sourceSite);
        continue;
      }
      sourceSite.images_found = crawl.images.length;
      const beforeCount = assets.length;
      for (const image of crawl.images) {
        if (assets.length - beforeCount >= maxImages) break;
        try {
          assertFetchableUrl(image.url, { allowLocal });
          const fetched = await fetchBuffer(image.url, {
            fetchImpl, timeoutMs: Math.min(timeoutMs, 10000), maxBytes: MAX_ASSET_BYTES,
            headers: { accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5", referer: image.page_url || start },
          });
          if (!/^image\//i.test(fetched.contentType) && !IMAGE_FILE_RE.test(new URL(image.url).pathname)) {
            continue;
          }
          const info = imageInfo(fetched.buffer);
          if (!info || !info.width || !info.height) continue;
          if (fetched.buffer.length < 512) continue; // tracking pixel
          const urlPath = new URL(image.url).pathname;
          const rawBase = decodeURIComponent(path.posix.basename(urlPath, path.posix.extname(urlPath))) || "image";
          const base = image.source === "og"
            ? (/^og[-_]/i.test(rawBase) ? rawBase : `og-${rawBase}`)
            : `web-${rawBase}`;
          const asset = await storeAsset({
            buffer: fetched.buffer, info, desiredBase: base, origin: "website", source: image.source,
            sourceUrl: image.url, pageUrl: image.page_url || start, filename: rawBase,
            alt: image.alt, hint: image.hint,
          });
          if (!asset.site_urls) asset.site_urls = [];
          if (!asset.site_urls.includes(start)) asset.site_urls.push(start);
          if (!asset.found_on.includes(start)) asset.found_on.push(start);
        } catch (error) {
          sourceSite.errors.push({ url: image.url, error: `图片下载失败：${error.message}` });
        }
      }
      sourceSite.images_downloaded = assets.length - beforeCount;
      websites.push(sourceSite);
      if (log) log(`  · 完成：页面 ${crawl.pages.length}，候选图片 ${crawl.images.length}，入库 ${sourceSite.images_downloaded}`);
    }
  }

  // ---- 3) Finalize manifest / hero / candidates / questions ----
  for (const asset of assets) {
    asset.role = asset.role || classifyRole({ filename: asset.file, alt: asset.alt, source: asset.source, width: asset.width, height: asset.height });
    asset.score = scoreAsset(asset);
  }
  assets.sort((a, b) => (b.score - a.score) || (b.width - a.width) || String(a.file).localeCompare(String(b.file)));

  // 大模型视觉审片（可选）：挑真正适合首屏的厂区/场景图（排除带外文标语的围栏照等），
  // 并把产品图匹配到具体 SKU。无 Key/失败自动跳过，启发式规则兜底。
  let curation = { ok: false, status: "skipped", reason: "enableVision=false" };
  if (enableVision && assets.length) {
    let products = [];
    try {
      const raw = JSON.parse(await fs.readFile(path.join(root, "state", "vision_products.json"), "utf8"));
      if (Array.isArray(raw)) products = raw.filter((p) => p && p.sku && p.name);
    } catch { /* 没有产品清单：只做主视觉审片 */ }
    if (!products.length) {
      try {
        const profileText = await fs.readFile(path.join(root, "content", "profile.yaml"), "utf8");
        const profileDoc = parseDocument(profileText).toJS() || {};
        const keys = profileDoc?.positioning?.key_products;
        if (Array.isArray(keys)) {
          products = keys.map((name, idx) => ({ sku: `p${idx + 1}`, name: String(name || "") })).filter((p) => p.name);
        }
      } catch { /* 没有 profile 时只做主视觉审片 */ }
    }
    try {
      curation = await curateAssetsWithVision({
        root, assets, products, site: site || "", lang: env?.SITE_LANG || "", env, ask: visionAsk, fetchImpl, log,
      });
    } catch (error) {
      curation = { ok: false, status: "failed", reason: `视觉审片异常：${String(error?.message || error).slice(0, 140)}` };
    }
    if (curation && curation.status && curation.status !== "ok") {
      warnings.push(`大模型素材审片未生效（${curation.reason || curation.status}），已回退启发式选图`);
    }
  }
  for (const asset of assets) {
    asset.score = scoreAsset(asset);
  }
  assets.sort((a, b) => (b.score - a.score) || (b.width - a.width) || String(a.file).localeCompare(String(b.file)));
  manifest = { version: 1, generated_at: new Date().toISOString(), assets };
  if (curation && curation.ok) {
    manifest.curation = {
      version: 1, status: "ok", model: curation.model,
      best_hero: curation.curation?.best_hero || null,
      products: curation.curation?.products || [],
    };
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const heroPick = pickHeroAsset(assets);
  const logo = assets.find((item) => item.role === "logo" && /^image\//.test(item.mime || "")) || null;
  const themeColor = themeColors[0] || "";
  const candidates = extractProfileCandidates({ pages: pagesForReport, docs: docsForCandidates });
  // 信任台账草稿：从同一批官网页面 / 上传文档 / 素材里按规则抽取（只留有原文出处或文件出处的候选）
  const trustDraft = extractTrustDraft({
    pages: pagesForReport,
    docs: docsForCandidates,
    assets,
    files: filesInventory,
    websiteUrls: websites.filter((item) => item.status === "ok").map((item) => item.start_url),
  });

  let profile = {};
  try {
    const profileText = await fs.readFile(path.join(root, "content", "profile.yaml"), "utf8");
    profile = parseDocument(profileText).toJS() || {};
  } catch {
    profile = {};
  }
  const questions = buildIntakeQuestions({
    profile, hero: heroPick.hero, assets, themeColor,
    hasWebsite: websites.some((item) => item.status === "ok"),
    hasEmailCandidate: candidates.some((item) => item.field === "contacts.email_hint"),
  });

  const byRole = {};
  for (const asset of assets) byRole[asset.role] = (byRole[asset.role] || 0) + 1;
  const textChars = docsForCandidates.reduce((sum, doc) => sum + doc.text.length, 0) + pagesForReport.reduce((sum, page) => sum + page.chars, 0);
  const siteArg = site ? ` --site ${site}` : "";
  const heroArg = heroPick.hero
    ? `--assets-from ${ASSETS_SUBDIR} --hero-image img/${heroPick.hero.file}`
    : "--hero-image img/<你的主视觉图>";

  const report = {
    version: 1,
    generated_at: new Date().toISOString(),
    site: site || null,
    offline: Boolean(offline),
    sources: {
      websites,
      files: filesInventory,
      assets_manifest: `${ASSETS_SUBDIR}/manifest.json`,
    },
    totals: {
      websites: websites.length,
      pages: pagesForReport.length,
      material_files: filesInventory.length,
      text_chars: textChars,
      assets: assets.length,
      hero_candidates: heroPick.candidates.length,
    },
    assets: {
      total: assets.length,
      by_role: byRole,
      manifest: `${ASSETS_SUBDIR}/manifest.json`,
      warnings,
    },
    curation: curation && curation.status ? {
      status: curation.status,
      ...(curation.model ? { model: curation.model } : {}),
      ...(curation.reason ? { reason: curation.reason } : {}),
      ...(curation.ok ? {
        hero: curation.curation?.best_hero || null,
        products: curation.curation?.products || [],
      } : {}),
    } : { status: "skipped" },
    hero: heroPick.hero
      ? {
        ...heroPick.hero,
        suggested_arg: `img/${heroPick.hero.file}`,
        next_command: `node scripts/scaffold_site.mjs${siteArg} ... --assets-from ${ASSETS_SUBDIR} --hero-image img/${heroPick.hero.file}`,
      }
      : null,
    hero_candidates: heroPick.candidates,
    profile_candidates: candidates,
    trust_draft: trustDraft,
    brand_hints: {
      logo_file: logo?.file || null,
      theme_color: themeColor || "",
      official_website: websites.find((item) => item.status === "ok")?.start_url || "",
    },
    questions,
    warnings,
    next_steps: [
      "逐条确认 profile_candidates（state/intake_report.json）后手工写入 content/profile.yaml，或让 LLM 基于证据补全",
      "如需把官网/资料里识别到的品牌素材写入画像：node scripts/intake_profile.mjs ... --apply（只写 content/profile.yaml 的 brand_assets）",
      heroPick.hero
        ? `生成站点骨架时用 --hero-image auto --assets-from ${ASSETS_SUBDIR}（自动选用 ${heroPick.hero.file}）`
        : "上传 ≥1600px 宽的横版主视觉实拍图到 content/materials/ 后重跑本脚本（或用 --hero-image img/<file> 指定）",
    ],
  };

  const reportPath = path.join(stateDir, "intake_report.json");
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  const texts = {
    pages: pagesForReport.map((page) => ({ source: page.url, text: page.text || "" })),
    docs: docsForCandidates.map((doc) => ({ source: doc.path, text: doc.text || "" })),
  };
  return { report, reportPath, manifestPath, assets, profile, texts };
}

/* ------------------------------------------------------------------ */
/* --apply: write brand_assets into content/profile.yaml (comment-safe) */
/* ------------------------------------------------------------------ */

/**
 * Merge `brand_assets` into content/profile.yaml using yaml's Document API
 * (keeps existing comments and all other sections untouched).
 */
export async function applyBrandAssets(root, report, assets = report.assets_list || []) {
  const profilePath = path.join(root, "content", "profile.yaml");
  let text = "version: 1\n";
  try {
    text = await fs.readFile(profilePath, "utf8");
  } catch {
    // create new profile file
  }
  const doc = parseDocument(text, { keepSourceTokens: true });
  const current = doc.toJS() || {};
  const hero = report.hero || null;
  const brand = report.brand_hints || {};
  const photoRoles = new Set(["hero", "factory", "product", "scene"]);
  const photos = (assets || [])
    .filter((asset) => photoRoles.has(asset.role))
    .slice(0, 24)
    .map((asset) => `${ASSETS_SUBDIR}/${asset.file}`);
  const next = {
    ...(current.brand_assets || {}),
    ...(brand.official_website ? { official_website: brand.official_website } : {}),
    ...(brand.logo_file ? { logo: `${ASSETS_SUBDIR}/${brand.logo_file}` } : {}),
    ...(brand.theme_color ? { theme_color: brand.theme_color } : {}),
    ...(hero ? {
      hero_image: `${ASSETS_SUBDIR}/${hero.file}`,
      hero_source_url: hero.source_url || null,
      hero_page_url: hero.page_url || null,
      hero_dimensions: `${hero.width}x${hero.height}`,
    } : {}),
    ...(photos.length ? { photo_library: photos } : {}),
    updated_from: "scripts/intake_profile.mjs",
    updated_at: report.generated_at,
  };
  for (const key of Object.keys(next)) {
    if (next[key] === null || next[key] === undefined || next[key] === "") delete next[key];
  }
  if (doc.contents === null) doc.contents = doc.createNode({});
  doc.set("brand_assets", next);
  // lineWidth: 0 禁止折叠长值成多行——Python 管线的 lib_yaml.py 只认单行标量（同 onboard_intake）
  await fs.writeFile(profilePath, doc.toString({ lineWidth: 0 }), "utf8");
  return { file: "content/profile.yaml", brand_assets: next };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseIntakeCli(argv) {
  const urls = [];
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i];
    if (part === "--url") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("缺少参数值: --url");
      urls.push(value);
      i += 1;
    } else if (part.startsWith("--url=")) {
      urls.push(part.slice("--url=".length));
    } else {
      rest.push(part);
    }
  }
  const args = parseArgs(rest, ["json", "help", "offline", "allow-local", "apply"]);
  return { urls, args };
}

export function formatIntakeSummary(report) {
  const lines = [];
  lines.push(`[首次资料采集] 官网 ${report.totals.websites} 个 / 资料 ${report.totals.material_files} 份 / 文本 ${report.totals.text_chars} 字 / 素材 ${report.totals.assets} 张`);
  for (const site of report.sources.websites || []) {
    const errors = (site.errors || []).length;
    lines.push(`  · 官网 ${site.start_url} → 页面 ${site.pages_found}，候选图片 ${site.images_found}，入库 ${site.images_downloaded}${errors ? `，问题 ${errors} 条` : ""}`);
  }
  for (const file of report.sources.files || []) {
    if (file.kind === "image") lines.push(`  · 图片 ${file.path}（${file.width}×${file.height}，${Math.round((file.bytes || 0) / 1024)}KB，角色 ${file.role || "?"}）`);
    else if (file.kind === "document") lines.push(`  · 文档 ${file.path}（${file.characters || 0} 字${file.supported === false ? "，未抽取文字" : ""}）`);
    else lines.push(`  · 文本 ${file.path}（${file.characters || 0} 字）`);
  }
  const roles = Object.entries(report.assets.by_role || {}).map(([role, count]) => `${role} ${count}`).join(" / ") || "无";
  lines.push(`  · 素材入库 → ${report.assets.manifest}（${roles}）`);
  if (report.hero) {
    lines.push(`  · 首屏主视觉建议：${report.hero.file}（${report.hero.width}×${report.hero.height}，${Math.round(report.hero.bytes / 1024)}KB，${report.hero.origin}${report.hero.source_url ? ` ← ${report.hero.source_url}` : ""}）`);
  } else {
    lines.push("  ! 未找到适合首屏的主视觉（需 ≥1200×480、JPG/PNG/WebP、≥16KB）；请上传真实横版大图");
  }
  if (report.profile_candidates?.length) {
    lines.push(`  · 画像候选 ${report.profile_candidates.length} 条（均需人工确认，未写入画像）：`);
    for (const item of report.profile_candidates.slice(0, 10)) {
      lines.push(`      - ${item.field}: ${item.value.slice(0, 90)}${item.value.length > 90 ? "…" : ""}`);
    }
  }
  if (report.questions?.length) {
    lines.push(`  · 待补充信息 ${report.questions.length} 项：`);
    for (const q of report.questions.slice(0, 8)) lines.push(`      [${q.priority}] ${q.question}`);
  }
  for (const warning of report.warnings || []) lines.push(`  ! ${warning}`);
  if (report.applied) lines.push(`  · 已写入 brand_assets → ${report.applied.file}`);
  lines.push("下一步：");
  for (const step of report.next_steps || []) lines.push(`  - ${step}`);
  return lines.join("\n");
}

async function main() {
  let parsed;
  try {
    parsed = parseIntakeCli(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误：${error.message}`);
    process.exit(1);
  }
  const { urls, args } = parsed;
  if (args.help) {
    console.log([
      "用法: node scripts/intake_profile.mjs [--url <官网>]... [选项]",
      "  --url <url>            企业官网（可重复；只抓同源页面，默认 ≤6 页，优先 about/product/contact/quality）",
      "  --site <id>            关联站点 id（仅写入报告/建议命令，不自动改站点配置）",
      "  --materials <dir>      上传资料目录（默认 content/materials）",
      "  --max-pages <n>        每个官网最多抓取页面数（默认 6）",
      "  --max-images <n>       每个官网最多下载图片数（默认 24）",
      "  --timeout <ms>         单请求超时（默认 15000）",
      "  --offline              不访问网络，只拆解 content/materials/ 里的上传资料",
      "  --allow-local          允许抓取 localhost/内网地址（仅本地测试用）",
      "  --apply                把识别到的 brand_assets（logo/主视觉/主色/图片库/官网）合并写入 content/profile.yaml",
      "  --json                 输出 state/intake_report.json 内容",
      "",
      "支持资料：md/txt/html/csv/tsv/json/xml/yml + docx/xlsx/pptx/pdf（纯文字抽取；PDF 支持文字版）+ 图片 jpg/png/webp/gif/avif；旧版 Office 会提示另存为新格式。",
      "输出：content/materials/assets/* + manifest.json、state/intake_report.json",
    ].join("\n"));
    return;
  }
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  if (args.root && !(await fs.access(path.join(root, "content")).then(() => true, () => false))) {
    console.error(`--root 无效：${root} 缺少 content/ 目录`);
    process.exit(1);
  }
  const log = args.json ? null : (line) => console.log(line);
  const { report, assets } = await collectIntake({
    root,
    urls,
    site: args.site || null,
    materialsDir: args.materials || MATERIALS_SUBDIR,
    maxPages: args["max-pages"] ? Number(args["max-pages"]) : 6,
    maxImages: args["max-images"] ? Number(args["max-images"]) : 24,
    timeoutMs: args.timeout ? Number(args.timeout) : 15000,
    offline: Boolean(args.offline),
    allowLocal: Boolean(args["allow-local"]),
    log,
  });
  if (args.apply) {
    const applied = await applyBrandAssets(root, report, assets);
    report.applied = applied;
    await fs.writeFile(path.join(root, "state", "intake_report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatIntakeSummary(report));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[intake_profile] 失败：${error.message}`);
    process.exit(1);
  });
}
