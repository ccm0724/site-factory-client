/**
 * vision_assets.mjs — 大模型视觉审片（素材解析智能化）
 *
 * 把官网/上传资料里抓到的候选图片交给多模态模型判断：
 *   1) 每张图是什么（工厂实景 / 白底产品图 / 带大字的横幅 / 证书 / logo / 人物 / 截图…）
 *   2) 图上是否压了外文标语（尤其是中文横幅、围栏标语——放到外语站非常违和）
 *   3) 首屏主视觉适配分（0-10）：真实厂区/产线/航拍/应用场景得分高，带大字/拼图/低清扣分
 *   4) 产品图匹配：每款产品挑最像的图（只从真实产品/设备图里挑，不拿 logo/证书/横幅凑数）
 *
 * 无 Key / 调用失败 / 输出非法 → 返回 { ok:false, status:"skipped"|"failed"|"rejected" }，
 * 调用方回退到启发式规则（不阻塞建站）。审片结果写入 manifest 资产字段与 state/asset_curation.json。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { extractJson, geminiChat, resolveGeminiConfig } from "./gemini.mjs";

export const VISION_VERSION = 1;
const DEFAULT_MODEL = "gem-4-neon";
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 2.6 * 1024 * 1024;
const ALLOWED_ROLES = new Set([
  "factory_scene", "product_cutout", "product_scene", "banner_with_text",
  "certificate", "logo", "portrait", "document", "screenshot", "other",
]);
const PRODUCT_IMAGE_ROLES = new Set(["product_cutout", "product_scene"]);

function clean(value) {
  return value === null || value === undefined ? "" : String(value).replace(/\s+/g, " ").trim();
}

function parseImageInfo(buffer) {
  if (!buffer || buffer.length < 16) return null;
  const b = buffer;
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.slice(0, 4).toString("ascii") === "RIFF" && b.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

/** 从资产清单里挑出送审候选：按启发式分排序、去重、限制数量与单图体积。 */
export function selectVisionCandidates(assets = [], { maxImages = MAX_IMAGES, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const sorted = [...(assets || [])]
    .filter((a) => a && a.file && ["jpg", "jpeg", "png", "webp"].includes(String(a.format || "").toLowerCase()))
    .filter((a) => (a.width || 0) >= 300 && (a.height || 0) >= 240)
    .sort((a, b) => ((b.score || 0) - (a.score || 0)) || ((b.width || 0) - (a.width || 0)) || String(a.file).localeCompare(String(b.file)));
  const seen = new Set();
  const picked = [];
  const skipped = [];
  for (const asset of sorted) {
    if (picked.length >= maxImages) break;
    const hash = asset.sha256 || asset.file;
    if (seen.has(hash)) continue;
    seen.add(hash);
    if ((asset.bytes || 0) > maxBytes) { skipped.push({ file: asset.file, reason: "too_large" }); continue; }
    picked.push(asset);
  }
  return { picked, skipped };
}

export function buildVisionMessages({ assets = [], products = [], site = "", lang = "", root = "" } = {}) {
  const productLines = (products || []).map((p, i) => `${i + 1}. sku=${p.sku || `p${i + 1}`} name="${clean(p.name)}"${p.tag ? ` tag="${clean(p.tag)}"` : ""}${Array.isArray(p.bullets) && p.bullets.length ? ` specs="${clean(p.bullets.slice(0, 2).join("; ")).slice(0, 140)}"` : ""}`).join("\n") || "(none)";
  const system = [
    "You are a meticulous art director and asset curator for B2B manufacturer websites.",
    "You inspect candidate images from a company's official website/uploads and decide which are trustworthy, on-brand and usable.",
    "Be strict about images with embedded foreign-language slogans, watermarks, collages, or low visual quality.",
    "Return ONLY valid JSON matching the requested schema. No markdown fences, no commentary.",
  ].join(" ");
  const metaLines = assets.map((a, i) => {
    const parts = [`Image #${i}: file=${a.file}`, `${a.width}x${a.height}`];
    if (a.source) parts.push(`source=${a.source}`);
    if (a.hint) parts.push(`dom_hint="${clean(a.hint).slice(0, 90)}"`);
    if (a.alt) parts.push(`alt="${clean(a.alt).slice(0, 90)}"`);
    return parts.join(" | ");
  }).join("\n");
  const text = `Curate image assets for a B2B manufacturer landing site.
Site: ${site || "(unspecified)"} | target language: ${lang || "(unspecified)"}
Products:
${productLines}

You will see ${assets.length} candidate images (each preceded by its metadata line). For EACH image return:
- role: one of "factory_scene" (real factory/workshop/production line/aerial plant/site view), "product_cutout" (single product isolated on clean/white background), "product_scene" (product/equipment in use or installed at a site), "banner_with_text" (marketing banner dominated by large slogan/text), "certificate", "logo", "portrait", "document", "screenshot", "other"
- usable: boolean; false for logos, certificates, icons, maps, screenshots, watermarks, heavy collages, tiny/blurry images or anything unsuitable on a foreign-language corporate site
- hero_score: 0-10 suitability as the FIRST-SCREEN hero background for this manufacturer. Real factory exterior/interior, aerial plant, production line, or clean application scene with space for text scores 7-10. Images with large embedded signage/slogans (especially Chinese characters or a language different from the target language), fences covered with slogans, stock-like people, collages or cluttered compositions score 0-3. Product cutouts score at most 4.
- embedded_text: boolean, true if visible text/signage/logo overlay is a prominent part of the image
- text_script: "none" | "zh" (Chinese characters visible) | "latin" | "cyrillic" | "arabic" | "other"
- has_people: boolean
- watermark: boolean
- note: <= 140 characters, concrete visual description and why it is/ isn't suitable

Then choose:
- best_hero: { "index": <image index>, "reason": "..." } — must be the single best usable image for the hero (if none is usable use null)
- product_images: for EVERY product listed above, { "sku": "...", "index": <image index or null>, "confidence": 0-1, "note": "..." } — only pick images that clearly show/depict that product: role must be "product_cutout" or "product_scene". Never pick factory_scene / logo / certificate / banner / document; never assign the same image index to two different SKUs. Use null when nothing matches.

Return JSON schema:
{"images":[{"index":0,"role":"factory_scene","usable":true,"hero_score":8,"embedded_text":false,"text_script":"none","has_people":false,"watermark":false,"note":"..."}],"best_hero":{"index":0,"reason":"..."},"product_images":[{"sku":"...","index":0,"confidence":0.7,"note":"..."}]}

Metadata of candidates:
${metaLines}`;
  return [
    { role: "system", content: system },
    { role: "user", content: text },
  ];
}

export function validateVisionResult(parsed, { assets = [], products = [] } = {}) {
  const errors = [];
  if (!parsed || typeof parsed !== "object") return { ok: false, errors: ["输出不是对象"] };
  const rawImages = Array.isArray(parsed.images) ? parsed.images : [];
  const byIndex = new Map();
  for (const item of rawImages) {
    if (!item || typeof item !== "object") continue;
    const index = Number(item.index);
    if (!Number.isInteger(index) || index < 0 || index >= assets.length) continue;
    if (byIndex.has(index)) continue;
    const role = ALLOWED_ROLES.has(String(item.role || "")) ? String(item.role) : "other";
    const heroScore = Math.max(0, Math.min(10, Number(item.hero_score) || 0));
    const script = ["none", "zh", "latin", "cyrillic", "arabic", "other"].includes(String(item.text_script || ""))
      ? String(item.text_script) : "other";
    byIndex.set(index, {
      index,
      role,
      usable: item.usable !== false && !["logo", "certificate", "document", "screenshot"].includes(role),
      hero_score: heroScore,
      embedded_text: Boolean(item.embedded_text),
      text_script: script,
      has_people: Boolean(item.has_people),
      watermark: Boolean(item.watermark),
      note: clean(item.note).slice(0, 160),
    });
  }
  if (!byIndex.size) errors.push("images 为空或索引非法");
  const images = [...byIndex.values()].sort((a, b) => a.index - b.index);

  // best hero: explicit index if valid & usable, otherwise highest hero_score usable image
  let bestHero = null;
  const bh = parsed.best_hero;
  if (bh && Number.isInteger(Number(bh.index)) && byIndex.has(Number(bh.index))) {
    const candidate = byIndex.get(Number(bh.index));
    if (candidate.usable && !["logo", "certificate", "document", "screenshot", "portrait"].includes(candidate.role)) {
      bestHero = { index: candidate.index, score: candidate.hero_score, reason: clean(bh.reason).slice(0, 160) };
    }
  }
  if (!bestHero) {
    const ranked = images.filter((img) => img.usable && !["logo", "certificate", "document", "screenshot", "portrait"].includes(img.role))
      .sort((a, b) => b.hero_score - a.hero_score || a.index - b.index);
    if (ranked.length) bestHero = { index: ranked[0].index, score: ranked[0].hero_score, reason: "fallback: highest hero_score usable image" };
  }

  // product mapping: dedupe image indexes across SKUs, ignore unusable/unsuitable images
  const usedIndexes = new Set();
  const productImages = [];
  const rawProducts = Array.isArray(parsed.product_images) ? parsed.product_images : [];
  const productBySku = new Map((products || []).map((p) => [String(p.sku || ""), p]));
  for (const item of rawProducts) {
    if (!item || typeof item !== "object") continue;
    const sku = clean(item.sku);
    if (!sku || (productBySku.size && !productBySku.has(sku))) continue;
    const idx = item.index === null || item.index === undefined || item.index === "" ? NaN : Number(item.index);
    if (!Number.isInteger(idx) || !byIndex.has(idx)) {
      productImages.push({ sku, index: null, confidence: 0, note: clean(item.note).slice(0, 120) });
      continue;
    }
    const img = byIndex.get(idx);
    if (!img.usable || !PRODUCT_IMAGE_ROLES.has(img.role) || usedIndexes.has(idx)) {
      productImages.push({ sku, index: null, confidence: 0, note: clean(item.note).slice(0, 120) || "image unsuitable or already assigned" });
      continue;
    }
    usedIndexes.add(idx);
    const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
    productImages.push({ sku, index: idx, confidence, note: clean(item.note).slice(0, 120) });
  }
  return { ok: errors.length === 0, errors, images, bestHero, productImages };
}

export function applyCurationToAssets(assets = [], validated, { assetsForVision = assets } = {}) {
  const fileByIndex = (idx) => assetsForVision[idx]?.file || null;
  // iterate assetsForVision index => annotate matching asset object in assets
  for (let i = 0; i < assetsForVision.length; i += 1) {
    const asset = assetsForVision[i];
    const info = validated.images.find((img) => img.index === i);
    if (!info) continue;
    asset.vision = {
      role: info.role,
      usable: info.usable,
      hero_score: info.hero_score,
      embedded_text: info.embedded_text,
      text_script: info.text_script,
      has_people: info.has_people,
      watermark: info.watermark,
      note: info.note,
    };
  }
  const bestHeroFile = validated.bestHero ? fileByIndex(validated.bestHero.index) : null;
  for (const asset of assets) {
    if (asset.vision) delete asset.vision.hero_pick;
  }
  if (bestHeroFile) {
    for (const asset of assets) {
      if (asset.file === bestHeroFile && asset.vision) {
        asset.vision.hero_pick = true;
      }
    }
  }
  const products = validated.productImages.map((item) => ({
    sku: item.sku,
    file: item.index === null ? null : fileByIndex(item.index),
    confidence: item.confidence,
    note: item.note,
  }));
  return { bestHeroFile, products };
}

export async function curateAssetsWithVision({
  root = "",
  assets = [],
  products = [],
  site = "",
  lang = "",
  env = process.env,
  ask = null,
  fetchImpl = globalThis.fetch,
  log = null,
  maxImages = MAX_IMAGES,
  assetsDir = "",
} = {}) {
  if (!ask && String(env.ASSET_VISION || "").trim().toLowerCase() === "0") {
    return { ok: false, status: "skipped", reason: "ASSET_VISION=0（已关闭大模型审片）" };
  }
  let config = null;
  if (!ask) {
    config = await resolveGeminiConfig(env);
    if (!config.ok) return { ok: false, status: "skipped", reason: "未配置 XINGHE_API_KEY（跳过视觉审片，使用启发式选图）" };
  }
  const { picked, skipped } = selectVisionCandidates(assets, { maxImages });
  if (!picked.length) return { ok: false, status: "skipped", reason: "没有可送审的图片候选" };
  const dir = assetsDir || path.join(root, "content", "materials", "assets");
  const content = [];
  const sent = [];
  for (let i = 0; i < picked.length; i += 1) {
    const asset = picked[i];
    let buffer;
    try {
      buffer = await fs.readFile(path.join(dir, asset.file));
    } catch {
      continue;
    }
    if (buffer.length > MAX_IMAGE_BYTES) { skipped.push({ file: asset.file, reason: "too_large" }); continue; }
    const mime = parseImageInfo(buffer);
    if (!mime) { skipped.push({ file: asset.file, reason: "unsupported" }); continue; }
    sent.push(asset);
    content.push({ type: "text", text: `Image #${sent.length - 1}: ${asset.file} (${asset.width}x${asset.height}, ${Math.round(buffer.length / 1024)} KB)` });
    content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${buffer.toString("base64")}` } });
  }
  if (!sent.length) return { ok: false, status: "skipped", reason: "候选图片都无法读取" };
  // Rebuild the text prompt for the actually-sent subset (indices must match content order).
  const messages = buildVisionMessages({ assets: sent, products, site, lang });
  const userMsg = messages[messages.length - 1];
  userMsg.content = [
    { type: "text", text: userMsg.content },
    ...content,
  ];
  let response;
  try {
    if (ask) {
      response = await ask(messages);
    } else {
      const model = clean(env.XINGHE_VISION_MODEL) || DEFAULT_MODEL;
      response = await geminiChat({
        messages,
        config: { ...config, model },
        fetchImpl,
        maxTokens: 4096,
        temperature: 0.15,
        timeoutMs: 180000,
      });
    }
  } catch (error) {
    const reason = `视觉审片调用失败：${String(error?.message || error).slice(0, 180)}`;
    if (log) log(`[vision] ${reason}`);
    return { ok: false, status: "failed", reason };
  }
  const rawText = typeof response === "string" ? response : response?.content;
  let parsed;
  try {
    parsed = typeof rawText === "object" && rawText !== null ? rawText : extractJson(rawText);
  } catch (error) {
    return { ok: false, status: "rejected", reason: `视觉审片输出不是合法 JSON：${String(error?.message || error).slice(0, 120)}` };
  }
  const validated = validateVisionResult(parsed, { assets: sent, products });
  if (!validated.ok) {
    return { ok: false, status: "rejected", reason: `视觉审片输出校验未通过：${validated.errors.join("；")}` };
  }
  const applied = applyCurationToAssets(assets, validated, { assetsForVision: sent });
  const curation = {
    version: VISION_VERSION,
    status: "ok",
    at: new Date().toISOString(),
    model: ask ? "injected" : (clean(env.XINGHE_VISION_MODEL) || DEFAULT_MODEL),
    site: site || null,
    lang: lang || null,
    images: validated.images.map((img) => ({ ...img, file: sent[img.index]?.file || null })).filter((img) => img.file),
    best_hero: validated.bestHero ? {
      file: sent[validated.bestHero.index]?.file || null,
      score: validated.bestHero.score,
      reason: validated.bestHero.reason,
    } : null,
    products: applied.products,
    skipped: skipped.length ? skipped : undefined,
  };
  if (root) {
    try {
      await fs.mkdir(path.join(root, "state"), { recursive: true });
      await fs.writeFile(path.join(root, "state", "asset_curation.json"), JSON.stringify(curation, null, 2) + "\n", "utf8");
    } catch { /* 记录失败不影响建站 */ }
  }
  if (log) log(`[vision] 审片完成：送审 ${sent.length} 张，主视觉 ${curation.best_hero?.file || "无"}（${curation.best_hero?.score ?? "-"} 分），产品图匹配 ${applied.products.filter((p) => p.file).length}/${products.length}`);
  return {
    ok: true,
    status: "ok",
    model: curation.model,
    curation,
    bestHeroFile: applied.bestHeroFile,
    products: applied.products,
  };
}
