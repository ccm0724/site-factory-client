#!/usr/bin/env node
/**
 * Industry skeleton scaffolder — creates a new site template from a YAML industry skeleton.
 *
 *   node scripts/scaffold_site.mjs --list-industries [--json]   # 列出行业骨架、适用行业、默认 layout
 *   node scripts/scaffold_site.mjs \
 *     --site acme-mx --name "Acme Industrial" --domain www.acme.example --lang es-MX \
 *     --industry industrial-equipment|logistics-manufacturing|oem-odm-manufacturing|auto --sector "<industry text>" \
 *     --brand "ACME" \
 *     --product "bombas industriales" --market "plantas de agua en México" \
 *     --origin "Monterrey, México" --years 12 \
 *     --lead-time "15–30 días" --capacity "300+ plantas" \
 *     --certification "ISO 9001" --response "24 h" \
 *     [--layout hero,trust_strip,catalog,faq,contact] [--hero-image img/banner1.jpg] \
 *     [--primary "#127bbf"] [--email export@acme.example] [--phone "+52 ..."] \
 *     [--assets-from content/materials/assets] [--force] [--json] [--fill-missing]
 *
 * The homepage architecture is NOT hardcoded: each skeleton YAML declares `layout`
 * (ordered subset of hero / trust_strip / catalog / services / industries / process /
 * advantages / faq / contact) and must cover hero + trust_strip + contact. `--industry auto`
 * matches skeleton `keywords` against --sector/--product/--market/--name and refuses to guess
 * when nothing matches (it lists the available skeletons instead).
 *
 * Hard constraints: every scaffolded homepage renders a real hero background image
 * (`<img class="hero-bg"...>` + data-hero-image). `--hero-image img/<file>` reads from
 * --assets-from (default content/materials/assets) or sites/<site>/img/. `--hero-image auto`
 * uses `state/intake_report.json` hero (harvested from user uploads / official website by
 * scripts/intake_profile.mjs), copies images from content/materials/assets/ (images only,
 * never manifest.json) and records provenance in state/site_assets.json. A missing or tiny
 * (<1KB) image aborts generation, and audit_skeleton.mjs re-checks it.
 *
 * Writes:
 *   sites/<site>/index.html          (passes scripts/audit_skeleton.mjs)
 *   sites/<site>/img/*               (copied from --assets-from when present)
 *   content/site-facts.yaml          (trust strip facts + evidence entry)
 *   sites.config.yaml                (site block via onboarding core)
 *   state/onboarding.json            (initial onboarding plan for the site)
 *
 * Facts (lead time / capacity / certification / response) are mandatory by default: the
 * generator refuses to invent factory claims. With --fill-missing, missing facts use the
 * skeleton's neutral fallback wording (no made-up numbers/certificates), are recorded in
 * site-facts.yaml with needs_review + evidence source, and reported in warnings.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  initOnboarding,
  normalizeDomain,
  parseArgs,
  registerSiteConfig,
  validateSiteId,
} from "./lib/site_factory_core.mjs";
import {
  SUPPORTED_LANGS,
  anchorsFor,
  isRtl,
  timezoneFor,
} from "./lib/languages.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
export const FACT_KEYS = ["lead_time", "capacity", "certification", "response"];
export const SUPPORTED_SECTIONS = [
  "hero", "trust_strip", "catalog", "services", "industries", "process", "advantages", "faq", "contact",
];
export const DEFAULT_LAYOUT = ["hero", "trust_strip", "catalog", "advantages", "faq", "contact"];
export const REQUIRED_LAYOUT_SECTIONS = ["hero", "trust_strip", "contact"];

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

export function fillPlaceholders(template, params, { escape = true } = {}) {
  const output = String(template ?? "").replace(/\{(\w+)\}/g, (match, key) => {
    if (!(key in params)) return match;
    return escape ? escapeHtml(params[key]) : String(params[key]);
  });
  const leftover = output.match(/\{[a-z][a-z0-9_]*\}/i);
  if (leftover) throw new Error(`行业骨架存在未填充占位符: ${leftover[0]}`);
  return output;
}

function stripTags(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

export async function loadIndustrySkeleton(root, industry) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(industry || ""))) {
    throw new Error(`非法行业 id: ${industry}`);
  }
  const file = path.join(root, "content", "industry-skeletons", `${industry}.yaml`);
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw new Error(`找不到行业骨架: content/industry-skeletons/${industry}.yaml`);
  }
  const skeleton = parseYaml(text);
  if (!skeleton || typeof skeleton !== "object" || !skeleton.locales) {
    throw new Error(`行业骨架格式错误: ${file}`);
  }
  return { skeleton, file };
}

/** Fold case/accents so "Logística" == "logistica" and "máy bơm" == "may bom". */
export function normalizeText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const IMAGE_ASSET_RE = /\.(jpe?g|png|webp|gif|avif|svg|ico)$/i;

/** Copy only image files from an asset directory (never manifests/JSON) into a site's img/. */
export async function copyImageAssets(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !IMAGE_ASSET_RE.test(entry.name)) continue;
    await fs.copyFile(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    copied += 1;
  }
  return copied;
}

/** Hero visual is mandatory: only allow a file under img/ (no traversal, no remote URL). */
export function normalizeHeroImage(value) {
  const rel = String(value ?? "").trim().replace(/\\/g, "/").replace(/^\.?\//, "");
  if (!/^img\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rel)) {
    throw new Error(`--hero-image 必须是 img/ 目录下的相对路径（如 img/banner1.jpg），收到: ${value || "(空)"}`);
  }
  return rel;
}

export const HERO_IMAGE_MIN_BYTES = 1024;

export function auditHeroImageBytes(size) {
  return Number.isFinite(size) && size >= HERO_IMAGE_MIN_BYTES;
}

/** List all industry skeletons with their layout + matching metadata (for `--list-industries` and auto routing). */
export async function listIndustrySkeletons(root = DEFAULT_ROOT) {
  const dir = path.join(root, "content", "industry-skeletons");
  let files;
  try {
    files = (await fs.readdir(dir)).filter((name) => name.endsWith(".yaml")).sort();
  } catch {
    return [];
  }
  const skeletons = [];
  for (const file of files) {
    try {
      const skeleton = parseYaml(await fs.readFile(path.join(dir, file), "utf8"));
      if (!skeleton?.id || !skeleton.locales) continue;
      const firstLocale = skeleton.locales[Object.keys(skeleton.locales)[0]];
      skeletons.push({
        id: skeleton.id,
        name: skeleton.name || skeleton.id,
        description: skeleton.description || "",
        pick_when: skeleton.pick_when || "",
        keywords: Array.isArray(skeleton.keywords) ? skeleton.keywords : [],
        supported_langs: skeleton.supported_langs || [],
        layout: resolveLayout(skeleton, firstLocale),
        file: `content/industry-skeletons/${file}`,
      });
    } catch {
      // Skip malformed skeletons here; loadIndustrySkeleton reports details when that id is selected.
    }
  }
  return skeletons;
}

/** Score skeletons by keyword hits; returns the best match or null (no silent default). */
export function matchIndustry(skeletons, query) {
  const haystack = normalizeText(query);
  if (!haystack) return null;
  const padded = ` ${haystack} `;
  let best = null;
  for (const skeleton of skeletons || []) {
    let score = 0;
    const hits = [];
    for (const keyword of skeleton.keywords || []) {
      const needle = normalizeText(keyword);
      if (!needle || !padded.includes(` ${needle} `)) continue;
      score += needle.includes(" ") ? 3 : 1;
      hits.push(String(keyword));
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { industry: skeleton.id, name: skeleton.name, score, hits };
    }
  }
  return best;
}

export function sectionHasData(locale, type) {
  const sections = locale?.sections || {};
  switch (type) {
    case "hero":
      return Boolean(locale?.hero_title && locale?.hero_text && locale?.cta_primary && locale?.cta_secondary);
    case "trust_strip":
      return true;
    case "catalog":
      return Boolean(sections.products);
    case "services":
      return Boolean(sections.services && Array.isArray(locale?.services) && locale.services.length);
    case "industries":
      return Boolean(sections.industries && Array.isArray(locale?.industries) && locale.industries.length);
    case "process":
      return Boolean(sections.process && Array.isArray(locale?.process) && locale.process.length);
    case "advantages":
      return Boolean(sections.advantages && Array.isArray(locale?.advantages) && locale.advantages.length);
    case "faq":
      return Boolean(sections.faq && Array.isArray(locale?.faq) && locale.faq.length);
    case "contact":
      return Boolean(sections.contact && locale?.form);
    default:
      return false;
  }
}

/** Skeleton layout (or a per-site override) → validated ordered section list. */
export function resolveLayout(skeleton, locale, override) {
  const layout = override ?? skeleton?.layout ?? DEFAULT_LAYOUT;
  if (!Array.isArray(layout) || !layout.length) throw new Error("layout 必须是非空区块数组");
  const seen = new Set();
  for (const type of layout) {
    if (!SUPPORTED_SECTIONS.includes(type)) {
      throw new Error(`不支持的区块类型: ${type}（可选: ${SUPPORTED_SECTIONS.join(", ")}）`);
    }
    if (seen.has(type)) throw new Error(`layout 中区块重复: ${type}`);
    seen.add(type);
    if (!sectionHasData(locale, type)) {
      throw new Error(`行业骨架 ${skeleton?.id || "?"} 缺少区块 ${type} 的文案数据（检查 locale.sections.${type} 与 locale.${type}）`);
    }
  }
  for (const required of REQUIRED_LAYOUT_SECTIONS) {
    if (!seen.has(required)) throw new Error(`layout 必须包含 ${required} 区块（骨架审计与询盘转化依赖它）`);
  }
  return [...layout];
}

export function renderFactCards(facts, labels) {
  return FACT_KEYS.map((key) => {
    const label = labels?.[key] || key;
    return `      <div class="stat rv" data-fact="${key}"><b>${escapeHtml(facts[key])}</b><span>${escapeHtml(label)}</span></div>`;
  }).join("\n");
}

/**
 * Resolve the four trust-strip facts.
 *   strict (default): every fact is required — refuse to invent claims.
 *   auto (--fill-missing): missing facts use the skeleton's neutral fallback copy
 *   (no invented numbers/certificates), and are returned as `filled` so callers can
 *   flag them for review in site-facts.yaml and warnings.
 */
export function resolveFacts({ facts = {}, locale = {}, params = {}, mode = "strict" } = {}) {
  const resolved = {};
  const filled = [];
  const labelOverrides = {};
  for (const key of FACT_KEYS) {
    const provided = String(facts[key] ?? "").trim();
    if (provided) {
      resolved[key] = provided;
      continue;
    }
    const fallback = locale?.fact_fallbacks?.[key];
    const fallbackValue = String(fallback?.value ?? "").trim();
    const fallbackLabel = String(fallback?.label ?? "").trim();
    if (mode !== "auto" || !fallbackValue || !fallbackLabel) {
      const hint = mode === "auto"
        ? "（该语言骨架也没有可用的中性补位文案）"
        : "；如确实暂时没有，可加 --fill-missing 使用中性补位措辞（会写入 needs_review）";
      throw new Error(`缺少事实数据 ${key}（--${key.replace("_", "-")}）：禁止编造交期/产能/认证/响应承诺${hint}`);
    }
    resolved[key] = fillPlaceholders(fallbackValue, params);
    labelOverrides[key] = fillPlaceholders(fallbackLabel, params);
    filled.push({ key, value: resolved[key], label: labelOverrides[key] });
  }
  return { facts: resolved, filled, labelOverrides };
}

function renderCss(primary, accent) {
  return `
  :root{--deep:#0b2239;--deep2:#123a5c;--primary:${primary};--accent:${accent};
    --ink:#1a2f45;--soft:#5b7188;--line:#e1eaf2;--bg:#f7fafc;--white:#fff;--radius:14px;
    --shadow:0 6px 24px rgba(11,34,57,.08)}
  *{margin:0;padding:0;box-sizing:border-box}
  html{scroll-behavior:smooth}
  body{font-family:"Segoe UI","Helvetica Neue",Arial,sans-serif;background:var(--bg);color:var(--ink);line-height:1.7}
  .wrap{max-width:1120px;margin:0 auto;padding:0 24px}
  a{color:var(--primary)}
  header.nav{background:var(--white);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:50;box-shadow:0 2px 10px rgba(11,34,57,.05)}
  .nav .wrap{display:flex;align-items:center;justify-content:space-between;padding:14px 24px;flex-wrap:wrap;gap:10px}
  .logo{display:flex;align-items:center;gap:12px;text-decoration:none;color:var(--deep)}
  .logo .mark{width:42px;height:42px;border-radius:10px;background:linear-gradient(135deg,var(--primary),var(--deep2));color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:16px}
  .logo b{font-size:18px;line-height:1.2}
  .logo small{display:block;font-size:11px;color:var(--soft);font-weight:400}
  nav.menu{display:flex;gap:24px;flex-wrap:wrap;align-items:center}
  nav.menu a{text-decoration:none;color:var(--ink);font-size:15px;font-weight:500}
  nav.menu a:hover{color:var(--primary)}
  .nav-cta{background:var(--accent);color:#fff !important;padding:9px 20px;border-radius:999px;font-weight:600}
  .hero{background:var(--deep);color:#fff;padding:86px 0 96px;position:relative;overflow:hidden}
  .hero .hero-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:0}
  .hero::before{content:"";position:absolute;inset:0;z-index:1;background:linear-gradient(105deg,rgba(11,34,57,.96),rgba(18,58,92,.86) 52%,rgba(18,120,190,.5))}
  .hero .wrap{position:relative;z-index:2}
  .hero .kicker{display:inline-block;border:1px solid rgba(255,255,255,.38);background:rgba(255,255,255,.12);padding:5px 15px;border-radius:999px;font-size:13px;letter-spacing:1px;margin-bottom:18px}
  .hero h1{font-size:38px;line-height:1.25;max-width:760px;margin-bottom:16px}
  .hero p{color:#c9def0;max-width:640px;font-size:17px;margin-bottom:30px}
  .hero .btns{display:flex;gap:14px;flex-wrap:wrap}
  .btn{display:inline-block;text-decoration:none;padding:13px 28px;border-radius:999px;font-weight:600;font-size:15px}
  .btn-primary{background:var(--accent);color:#fff}
  .btn-ghost{border:1.5px solid rgba(255,255,255,.55);color:#fff}
  .stats{margin-top:-44px;position:relative;z-index:2}
  .stats .wrap{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:18px}
  .stat{background:var(--white);border-radius:var(--radius);box-shadow:var(--shadow);padding:22px;text-align:center;border:1px solid var(--line)}
  .stat b{display:block;font-size:28px;color:var(--deep)}
  .stat span{font-size:13.5px;color:var(--soft)}
  section{padding:64px 0}
  .sec-head{text-align:center;margin-bottom:38px}
  .sec-head .kicker{display:inline-block;font-size:12.5px;letter-spacing:2px;color:var(--primary);background:rgba(18,120,190,.1);padding:5px 14px;border-radius:999px;margin-bottom:10px}
  .sec-head h2{font-size:29px;color:var(--deep)}
  .sec-head p{color:var(--soft);max-width:640px;margin:8px auto 0}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:22px}
  .prod{background:var(--white);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;box-shadow:var(--shadow)}
  .prod .ph{height:190px;display:flex;align-items:center;justify-content:center;background:#0b0f14;padding:14px}
  .prod .ph img{max-width:100%;max-height:100%;object-fit:contain}
  .prod .bd{padding:20px 22px 24px}
  .prod h3{font-size:17px;color:var(--deep);margin-bottom:6px}
  .prod .tag{display:inline-block;font-size:12px;background:rgba(18,120,190,.1);color:var(--deep2);border-radius:999px;padding:2px 11px;margin-bottom:10px}
  .prod ul{list-style:none;font-size:13.5px;color:var(--soft)}
  .prod ul li{padding:3px 0 3px 20px;position:relative}
  .prod ul li::before{content:"▸";position:absolute;left:2px;color:var(--primary)}
  .prod .more{display:inline-block;margin-top:12px;color:var(--primary);font-weight:600;font-size:14px;text-decoration:none}
  .tech-sec{background:linear-gradient(180deg,#eef5fb,#f7fafc)}
  .faq-sec .faq{max-width:820px;margin:0 auto}
  .faq details{background:var(--white);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);margin-bottom:12px;overflow:hidden}
  .faq summary{cursor:pointer;padding:16px 20px;font-weight:600;list-style:none;display:flex;justify-content:space-between;gap:12px}
  .faq summary::-webkit-details-marker{display:none}
  .faq summary::after{content:"+";font-size:20px;color:var(--primary)}
  .faq details[open] summary::after{display:none}
  .faq .ans{padding:0 20px 16px;font-size:14.5px;color:var(--soft)}
  .contact{display:grid;grid-template-columns:1fr 1.2fr;gap:32px;align-items:start}
  @media(max-width:820px){.contact{grid-template-columns:1fr}}
  .cinfo{background:linear-gradient(135deg,var(--deep),var(--deep2));border-radius:var(--radius);color:#fff;padding:30px}
  .cinfo h3{font-size:20px;margin-bottom:12px}
  .cinfo p{color:#c9def0;font-size:14.5px;margin-bottom:8px}
  .cinfo .hl{color:#fff;font-weight:600}
  .cinfo a{color:#fff}
  form{background:var(--white);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:28px}
  label{display:block;font-size:13.5px;font-weight:600;margin:14px 0 6px;color:var(--deep)}
  input,textarea{width:100%;padding:11px 14px;border:1.5px solid var(--line);border-radius:10px;font-size:14.5px;font-family:inherit;background:#fbfdfe}
  input:focus,textarea:focus{outline:none;border-color:var(--primary)}
  .submit{margin-top:18px;width:100%;background:var(--accent);color:#fff;border:none;padding:14px;border-radius:999px;font-size:16px;font-weight:700;cursor:pointer}
  .note{font-size:12px;color:var(--soft);margin-top:10px;text-align:center}
  footer{background:var(--deep);color:#9db9cf;padding:34px 0;font-size:13.5px;text-align:center}
  footer .wrap p{margin:4px 0}
  .stats.stats-inline{margin-top:0;background:var(--deep);padding:0 0 34px}
  .stats.stats-inline .stat{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.16);box-shadow:none}
  .stats.stats-inline .stat b{color:#fff}
  .stats.stats-inline .stat span{color:#c9def0}
  .svc{background:var(--white);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:24px 22px}
  .svc .num,.step .num{width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,var(--primary),var(--deep2));color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;margin-bottom:14px}
  .svc h3,.step h3{font-size:17px;color:var(--deep);margin-bottom:6px}
  .svc p,.step p{font-size:14px;color:var(--soft)}
  .svc.ind .num{background:rgba(18,120,190,.12);color:var(--deep2)}
  .steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:22px}
  .step{background:var(--white);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:24px 22px}
  [dir="rtl"] body{font-family:"Segoe UI",Tahoma,Arial,sans-serif}
  [dir="rtl"] .hero .kicker,[dir="rtl"] .sec-head .kicker{letter-spacing:0}
  [dir="rtl"] .prod ul li{padding:3px 20px 3px 0}
  [dir="rtl"] .prod ul li::before{left:auto;right:2px}
  @media(max-width:640px){.hero h1{font-size:29px}.hero{padding:64px 0 80px}}
`;
}

export function renderSiteTemplate({ skeleton, lang, params, facts, primary = "#127bbf", accent = "#12b287", email = "", phone = "", footerYear = new Date().getFullYear(), factLabels = {}, layout, heroImage = "img/banner1.jpg" } = {}) {
  const langPrefix = String(lang).split("-")[0].toLowerCase();
  const locale = skeleton.locales[langPrefix];
  if (!locale) throw new Error(`行业骨架 ${skeleton.id} 不支持语言 ${lang}（可选: ${Object.keys(skeleton.locales).join(", ")}）`);
  const activeLayout = resolveLayout(skeleton, locale, layout);
  const rawParams = { ...params };
  const escParams = Object.fromEntries(Object.entries(rawParams).map(([key, value]) => [key, escapeHtml(value)]));
  const text = (value) => fillPlaceholders(value, escParams);
  const sec = locale.sections || {};
  const ids = { ...anchorsFor(lang), ...(locale.ids || {}) };
  const dirAttr = isRtl(lang) ? ' dir="rtl"' : "";
  const brand = rawParams.brand;
  const initials = String(brand).replace(/[^A-Za-zÀ-ÿ0-9 ]/g, " ").split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0].toUpperCase()).join("") || "SF";
  const title = text(locale.title);
  const description = text(locale.meta_description);
  const h1 = text(locale.hero_title);
  if (stripTags(h1).length < 20) {
    throw new Error(`首屏 H1 过短（需 >= 20 字符），请补充 --product / --market: ${stripTags(h1)}`);
  }
  const descriptionPlain = stripTags(description);
  if (descriptionPlain.length < 70) {
    throw new Error(`Meta description 过短（需 >= 70 字符），请调整行业骨架文案`);
  }
  const domain = rawParams.domain;

  const sectionId = (type) => {
    const key = type === "catalog" ? "products" : type;
    if (ids[key]) return ids[key];
    const localized = {
      services: { es: "servicios", vi: "dichvu" },
      industries: { es: "industrias", vi: "nganh" },
      process: { es: "proceso", vi: "quytrinh" },
    }[type]?.[langPrefix];
    return localized || type;
  };

  const factCards = renderFactCards(facts, { ...(locale.facts_labels || {}), ...(factLabels || {}) });

  const faqLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "mainEntity": (locale.faq || []).map((item) => ({
      "@type": "Question",
      "name": item.question,
      "acceptedAnswer": { "@type": "Answer", "text": item.answer },
    })),
  };
  const orgLd = {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": brand,
    "url": `https://${domain}/`,
    "logo": `https://${domain}/img/logo.jpg`,
  };
  const siteLd = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "name": brand,
    "url": `https://${domain}/`,
    "inLanguage": lang,
  };
  const ldItems = [orgLd, siteLd];
  if (activeLayout.includes("faq") && (locale.faq || []).length) ldItems.push(faqLd);
  const jsonLd = ldItems
    .map((item) => `<script type="application/ld+json">${JSON.stringify(item).replace(/</g, "\\u003c")}</script>`)
    .join("\n");

  const navEntries = [];
  for (const type of activeLayout) {
    if (type === "catalog" && locale.nav?.products) navEntries.push([`#${sectionId("catalog")}`, text(locale.nav.products)]);
    if (type === "services" && (locale.nav?.services || locale.nav?.products)) navEntries.push([`#${sectionId("services")}`, text(locale.nav.services || locale.nav.products)]);
    if (type === "industries" && locale.nav?.industries) navEntries.push([`#${sectionId("industries")}`, text(locale.nav.industries)]);
    if (type === "process" && locale.nav?.process) navEntries.push([`#${sectionId("process")}`, text(locale.nav.process)]);
    if (type === "advantages" && locale.nav?.advantages) navEntries.push([`#${sectionId("advantages")}`, text(locale.nav.advantages)]);
    if (type === "faq" && locale.nav?.faq) navEntries.push(["#faq", text(locale.nav.faq)]);
  }
  const navLinks = navEntries
    .map(([href, label]) => `      <a href="${escapeHtml(href)}">${label}</a>`)
    .join("\n");

  const header = `<header class="nav">
  <div class="wrap">
    <a class="logo" href="#top">
      <span class="mark">${escapeHtml(initials)}</span>
      <span><b>${escapeHtml(brand)}</b><small>${escapeHtml(rawParams.product)}</small></span>
    </a>
    <nav class="menu">
${navLinks}
      <a href="#${escapeHtml(sectionId("contact"))}" class="nav-cta" data-track="rfq_cta">${text(locale.nav.nav_cta)}</a>
    </nav>
  </div>
</header>`;

  const footer = `<footer>
  <div class="wrap">
    <p><b>${escapeHtml(brand)}</b> · ${text(locale.footer)}</p>
    <p>© ${escapeHtml(footerYear)} ${escapeHtml(brand)} · ${escapeHtml(rawParams.origin)}</p>
  </div>
</footer>`;

  const contactLines = [
    `<p class="hl">${escapeHtml(brand)} · ${escapeHtml(rawParams.origin)}</p>`,
    email ? `<p>Email: <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>` : "",
    phone ? `<p>Tel / WhatsApp: ${escapeHtml(phone)}</p>` : "",
  ].filter(Boolean).join("\n        ");

  const secondaryTarget = activeLayout.includes("catalog")
    ? sectionId("catalog")
    : activeLayout.includes("services")
      ? sectionId("services")
      : activeLayout.includes("industries")
        ? sectionId("industries")
        : sectionId("contact");

  // Hero main visual is a hard requirement: a real background image (not just a gradient).
  const heroImagePath = normalizeHeroImage(heroImage);
  const heroAlt = locale.hero_image_alt
    ? text(locale.hero_image_alt)
    : `${escapeHtml(brand)} — ${escapeHtml(rawParams.product)}`;

  const heroBlock = () => `<!-- HERO -->
<div class="hero" id="top" data-skeleton="hero" data-hero-image="${escapeHtml(heroImagePath)}">
  <img class="hero-bg" src="${escapeHtml(heroImagePath)}" alt="${heroAlt}" fetchpriority="high" decoding="async">
  <div class="wrap">
    <span class="kicker">${text(locale.kicker)}</span>
    <h1>${h1}</h1>
    <p>${text(locale.hero_text)}</p>
    <div class="btns">
      <a href="#${escapeHtml(sectionId("contact"))}" class="btn btn-primary" data-track="rfq_cta">${text(locale.cta_primary)}</a>
      <a href="#${escapeHtml(secondaryTarget)}" class="btn btn-ghost">${text(locale.cta_secondary)}</a>
    </div>
  </div>
</div>`;

  const trustStripBlock = () => `<!-- SKELETON:TRUST_STRIP:START (rendered from content/site-facts.yaml by 04_build.py) -->
<div class="${escapeHtml(locale.facts_strip_class || "stats")}" data-skeleton="trust-strip" aria-label="${escapeHtml(locale.facts_aria || "Key factory facts")}">
  <div class="wrap">
${factCards}
  </div>
</div>
<!-- SKELETON:TRUST_STRIP:END -->`;

  const catalogBlock = () => `<section id="${escapeHtml(sectionId("catalog"))}">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">${text(sec.products?.kicker)}</span>
      <h2>${text(sec.products?.title)}</h2>
      <p>${text(sec.products?.text)}</p>
    </div>
    <div class="grid">
      <!-- CATALOG:PRODUCTS:START (rendered from content/catalog.yaml by 04_build.py) -->
      <div class="prod rv">
        <div class="bd">
          <span class="tag">${text(sec.products?.kicker)}</span>
          <h3>${text(sec.products?.title)}</h3>
          <p style="font-size:14px;color:var(--soft)">${text(sec.products?.text)}</p>
          <a class="more" href="#${escapeHtml(sectionId("contact"))}">${text(locale.cta_primary)} →</a>
        </div>
      </div>
      <!-- CATALOG:PRODUCTS:END -->
    </div>
  </div>
</section>`;

  const cardGrid = (items, className) => items.map((item, index) => `      <div class="${className} rv">
        <span class="num">${index + 1}</span>
        <h3>${text(item.title)}</h3>
        <p>${text(item.text)}</p>
      </div>`).join("\n");

  const editorialSection = ({ type, items, cardClass, sectionClass = "", listClass = "grid" }) => {
    const copy = sec[type] || {};
    return `<section id="${escapeHtml(sectionId(type))}"${sectionClass ? ` class="${sectionClass}"` : ""} data-section="${type}">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">${text(copy.kicker)}</span>
      <h2>${text(copy.title)}</h2>
      <p>${text(copy.text)}</p>
    </div>
    <div class="${listClass}">
${cardGrid(items, cardClass)}
    </div>
  </div>
</section>`;
  };

  const servicesBlock = () => editorialSection({ type: "services", items: locale.services || [], cardClass: "svc" });
  const industriesBlock = () => editorialSection({ type: "industries", items: locale.industries || [], cardClass: "svc ind", sectionClass: "tech-sec" });
  const processBlock = () => editorialSection({ type: "process", items: locale.process || [], cardClass: "step", listClass: "steps" });

  const advantagesBlock = () => {
    const advantageCards = (locale.advantages || []).map((item) => `      <div class="prod rv">
        <div class="bd">
          <h3>${escapeHtml(item.title)}</h3>
          <p style="font-size:14.5px;color:var(--soft)">${escapeHtml(item.text)}</p>
        </div>
      </div>`).join("\n");
    return `<section id="${escapeHtml(sectionId("advantages"))}" class="tech-sec">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">${text(sec.advantages?.kicker)}</span>
      <h2>${text(sec.advantages?.title)}</h2>
      <p>${text(sec.advantages?.text)}</p>
    </div>
    <div class="grid">
${advantageCards}
    </div>
  </div>
</section>`;
  };

  const faqBlock = () => {
    const faqItems = (locale.faq || []).map((item) => `      <details>
        <summary>${escapeHtml(item.question)}</summary>
        <div class="ans">${escapeHtml(item.answer)}</div>
      </details>`).join("\n");
    return `<section class="faq-sec" id="faq">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">${text(sec.faq?.kicker)}</span>
      <h2>${text(sec.faq?.title)}</h2>
      <p>${text(sec.faq?.text)}</p>
    </div>
    <div class="faq">
${faqItems}
    </div>
  </div>
</section>`;
  };

  const contactBlock = () => `<section id="${escapeHtml(sectionId("contact"))}">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">${text(sec.contact?.kicker)}</span>
      <h2>${text(sec.contact?.title)}</h2>
      <p>${text(sec.contact?.text)}</p>
    </div>
    <div class="contact">
      <div class="cinfo">
        <h3>${text(sec.contact?.info_title)}</h3>
        <p>${text(sec.contact?.info_text)}</p>
        ${contactLines}
      </div>
      <form id="quoteForm">
        <label for="qf-name">${text(locale.form?.name)}</label>
        <input id="qf-name" name="name" type="text" required autocomplete="name">
        <label for="qf-email">${text(locale.form?.email)}</label>
        <input id="qf-email" name="email" type="email" required autocomplete="email">
        <label for="qf-message">${text(locale.form?.message)}</label>
        <textarea id="qf-message" name="message" rows="4" required></textarea>
        <button class="submit" type="submit">${text(locale.form?.submit)}</button>
        <p class="note">${text(locale.form?.note)}</p>
      </form>
    </div>
  </div>
</section>`;

  const renderers = {
    hero: heroBlock,
    trust_strip: trustStripBlock,
    catalog: catalogBlock,
    services: servicesBlock,
    industries: industriesBlock,
    process: processBlock,
    advantages: advantagesBlock,
    faq: faqBlock,
    contact: contactBlock,
  };
  const bodyBlocks = activeLayout.map((type) => renderers[type]()).join("\n\n");

  const html = `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}"${dirAttr}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:url" content="https://${escapeHtml(domain)}/">
<meta property="og:image" content="https://${escapeHtml(domain)}/${escapeHtml(heroImage)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="https://${escapeHtml(domain)}/${escapeHtml(heroImage)}">
<link rel="canonical" href="https://${escapeHtml(domain)}/">
${jsonLd}
<style>${renderCss(primary, accent)}</style>
</head>
<body>
${header}

${bodyBlocks}

${footer}
</body>
</html>
`;
  return { html, locale, layout: activeLayout };
}

export function factsYamlBlock({
  site, lang, locale, facts, verifiedAt,
  source = "user-provided factory facts via scaffold_site.mjs",
  labelOverrides = {},
  filledKeys = [],
}) {
  const q = (value) => JSON.stringify(String(value ?? ""));
  const labels = { ...(locale.facts_labels || {}), ...labelOverrides };
  const autoFilled = new Set(filledKeys);
  const lines = [
    `  ${site}:`,
    `    locale: ${lang}`,
    `    strip_class: ${q(locale.facts_strip_class || "stats")}`,
    `    strip_aria_label: ${q(locale.facts_aria || "Key factory facts")}`,
  ];
  if (autoFilled.size) lines.push(`    needs_review: [${[...autoFilled].join(", ")}]`);
  lines.push(`    trust_strip:`);
  for (const key of FACT_KEYS) {
    lines.push(`      - key: ${key}`);
    lines.push(`        value: ${q(facts[key])}`);
    lines.push(`        label: ${q(labels[key] || key)}`);
  }
  lines.push(`    facts:`);
  lines.push(`      lead_time: ${q(facts.lead_time)}`);
  lines.push(`      installed_base: ${q(facts.capacity)}`);
  lines.push(`      certifications: ${q(facts.certification)}`);
  lines.push(`      response_sla: ${q(facts.response)}`);
  lines.push(`    evidence:`);
  for (const key of FACT_KEYS) {
    lines.push(`      - claim: ${q(facts[key])}`);
    lines.push(`        source: ${q(autoFilled.has(key) ? "auto-fill neutral placeholder (needs_review) via scaffold_site.mjs" : source)}`);
    lines.push(`        verified_at: ${q(verifiedAt)}`);
  }
  // 信任台账模板（注释）：填好并去掉 # 后，04_build 才会渲染四页信任页并解除 preview noindex。
  // 注意：管线内置 YAML 解析器只支持块状写法（不支持 {a: b} 行内映射）。
  lines.push("    # trust:");
  lines.push("    #   entity:");
  lines.push('    #     legal_name: "法定公司名"');
  lines.push('    #     founded: "成立年份"');
  lines.push('    #     location: "城市/国家"');
  lines.push('    #     address: "详细地址"');
  lines.push('    #     markets: "主要市场"');
  lines.push("    #   contacts:");
  lines.push('    #     phone: "+86 ..."');
  lines.push('    #     whatsapp: "+86 ..."');
  lines.push('    #     email: "sales@真实域名"');
  lines.push('    #     hours: "营业时间"');
  lines.push('    #     sla: "响应时效"');
  lines.push("    #   certifications:");
  lines.push('    #     - name: "ISO 9001"');
  lines.push('    #       number: "证书编号"');
  lines.push('    #       issuer: "发证机构"');
  lines.push('    #       scope: "认证范围"');
  lines.push('    #       valid_until: "YYYY-MM-DD"');
  lines.push('    #       scan: "docs/cert-iso9001.pdf"');
  lines.push("    #   factory:");
  lines.push('    #     capacity: "月产能"');
  lines.push('    #     lines: "产线数量"');
  lines.push('    #     location: "工厂地址"');
  lines.push("    #     photos:");
  lines.push('    #       - src: "img/factory-1.jpg"');
  lines.push('    #         caption: "车间"');
  lines.push('    #     video: "video/factory.mp4"');
  lines.push("    #   warranty:");
  lines.push('    #     period: "质保期"');
  lines.push('    #     coverage: "质保范围"');
  lines.push('    #     exclusions: "不保范围"');
  lines.push("    #   cases:");
  lines.push('    #     - country: "国家"');
  lines.push('    #       industry: "行业"');
  lines.push('    #       capacity_m3d: "处理量"');
  lines.push('    #       process: "工艺"');
  lines.push('    #       result: "结果"');
  lines.push('    #       year: "年份"');
  lines.push("    #   testing:");
  lines.push('    #     - title: "检测/试验"');
  lines.push('    #       summary: "结果摘要"');
  lines.push('    #       year: "年份"');
  lines.push("    #   quality_notes:");
  lines.push('    #     - "质检/出厂检验做法"');
  lines.push("    #   team:");
  lines.push('    #     - name: "姓名"');
  lines.push('    #       role: "职责"');
  lines.push("    #   same_as:");
  lines.push('    #     - "https://… 官方主页/社媒/展会页"');
  lines.push('    #   last_verified: "YYYY-MM-DD"');
  return lines.join("\n") + "\n";
}

export async function scaffoldSite(options) {
  const {
    root = DEFAULT_ROOT,
    site,
    name,
    domain,
    lang = "es-MX",
    industry = "industrial-equipment",
    sector = "",
    layout,
    brand,
    product,
    market,
    origin,
    years,
    facts = {},
    factFill = "strict",
    primary = "#127bbf",
    accent = "#12b287",
    email = "",
    phone = "",
    assetsFrom,
    heroImage = "img/banner1.jpg",
    force = false,
    registerConfig = true,
    writeOnboarding = true,
    verifiedAt = new Date().toISOString().slice(0, 10),
  } = options;

  if (!validateSiteId(site)) throw new Error(`site 只能包含小写字母/数字/连字符: ${site}`);
  const normalizedDomain = normalizeDomain(domain);
  if (!normalizedDomain) throw new Error("缺少 --domain");
  for (const [flag, value] of Object.entries({ brand, product, market, origin, years })) {
    if (!String(value ?? "").trim()) throw new Error(`缺少 --${flag}`);
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(primary) || !/^#[0-9a-fA-F]{6}$/.test(accent)) {
    throw new Error("颜色必须是 #RRGGBB 格式");
  }

  let resolvedIndustry = String(industry);
  let industryMatch = null;
  if (resolvedIndustry.toLowerCase() === "auto") {
    const skeletons = await listIndustrySkeletons(root);
    const query = [sector, product, market, name].filter((value) => String(value ?? "").trim()).join(" ");
    const match = matchIndustry(skeletons, query);
    if (!match) {
      const choices = skeletons.map((item) => `  - ${item.id}: ${item.pick_when || item.description}`).join("\n");
      throw new Error(`无法根据描述自动判断行业（匹配文本: "${query}"），请用 --industry 指定：\n${choices || "  (content/industry-skeletons/ 下没有可用骨架)"}`);
    }
    resolvedIndustry = match.industry;
    industryMatch = { query: query.trim(), score: match.score, hits: match.hits };
  }
  const { skeleton } = await loadIndustrySkeleton(root, resolvedIndustry);
  const langNorm = String(lang);
  const supported = (skeleton.supported_langs || []).map((item) => item.toLowerCase());
  if (supported.length && !supported.includes(langNorm.toLowerCase())) {
    throw new Error(`行业骨架 ${resolvedIndustry} 支持的语言: ${skeleton.supported_langs.join(", ")}（收到 ${lang}）`);
  }
  const locale = skeleton.locales[String(lang).split("-")[0].toLowerCase()];
  if (!locale) {
    throw new Error(`行业骨架 ${resolvedIndustry} 不支持语言 ${lang}（可选: ${Object.keys(skeleton.locales).join(", ")}）`);
  }

  const siteDir = path.join(root, "sites", site);
  const indexPath = path.join(siteDir, "index.html");
  if (!force) {
    try {
      await fs.access(indexPath);
      throw new Error(`sites/${site}/index.html 已存在；如需覆盖请加 --force`);
    } catch (error) {
      if (String(error.message).includes("已存在")) throw error;
    }
  }

  const params = {
    brand: String(brand).trim(),
    product: String(product).trim(),
    market: String(market).trim(),
    origin: String(origin).trim(),
    years: String(years).trim(),
    domain: normalizedDomain,
  };
  const { facts: resolvedFacts, filled, labelOverrides } = resolveFacts({
    facts,
    locale,
    params,
    mode: factFill === "auto" ? "auto" : "strict",
  });

  // --hero-image auto: use the best real asset harvested by scripts/intake_profile.mjs
  // (user uploads in content/materials/ + user-provided official website).
  const heroAuto = String(heroImage).toLowerCase() === "auto";
  let resolvedHeroImage = heroImage;
  let resolvedAssetsFrom = assetsFrom;
  let heroProvenance = null;
  if (heroAuto) {
    const reportPath = path.join(root, "state", "intake_report.json");
    let intake;
    try {
      intake = JSON.parse(await fs.readFile(reportPath, "utf8"));
    } catch {
      throw new Error("--hero-image auto 需要先完成首次资料采集：node scripts/intake_profile.mjs --url <官网>（未找到 state/intake_report.json）");
    }
    const hero = intake?.hero;
    if (!hero || !hero.file) {
      throw new Error("state/intake_report.json 没有可用的首屏主视觉建议（官网/上传资料中未找到 ≥1200×480 的横版图）；请上传真实大图并重跑 scripts/intake_profile.mjs，或用 --hero-image img/<file> 显式指定");
    }
    const baseName = path.basename(hero.file);
    resolvedHeroImage = `img/${baseName}`;
    if (!resolvedAssetsFrom) resolvedAssetsFrom = "content/materials/assets";
    heroProvenance = {
      origin: "intake",
      file: `content/materials/assets/${baseName}`,
      source_url: hero.source_url || null,
      page_url: hero.page_url || null,
      width: hero.width || null,
      height: hero.height || null,
      sha256: hero.sha256 || null,
    };
  }
  const assetsFromResolved = resolvedAssetsFrom || "content/materials/assets";
  const assetsSrc = path.resolve(root, assetsFromResolved);
  const assetsDst = path.join(siteDir, "img");
  const heroImageRel = normalizeHeroImage(resolvedHeroImage);
  let heroImageSize = 0;
  for (const candidate of [path.join(siteDir, heroImageRel), path.join(assetsSrc, path.basename(heroImageRel))]) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) heroImageSize = Math.max(heroImageSize, stat.size);
    } catch {
      // candidate not present; try the next one
    }
  }
  if (!heroImageSize) {
    throw new Error(`首屏主视觉底图缺失：sites/${site}/${heroImageRel}（用 --hero-image img/<file> 指定素材目录 ${assetsFromResolved} 里已有的图片，或先运行 scripts/intake_profile.mjs 采集官网/上传素材后用 --hero-image auto）`);
  }
  if (!auditHeroImageBytes(heroImageSize)) {
    throw new Error(`首屏主视觉底图过小（${heroImageSize} 字节 < ${HERO_IMAGE_MIN_BYTES}）：${heroImageRel}；请换成清晰大图（建议 ≥1600px 宽 JPG/WebP 实拍产品/工厂/场景图）`);
  }

  const { html, layout: activeLayout } = renderSiteTemplate({
    skeleton, lang, params, facts: resolvedFacts, primary, accent, email, phone,
    factLabels: labelOverrides, layout, heroImage: heroImageRel,
  });
  const templateId = locale.template_id || `template-c-${resolvedIndustry}`;

  const result = {
    ok: true,
    site,
    industry: resolvedIndustry,
    lang,
    template: templateId,
    layout: activeLayout,
    hero_image: heroImageRel,
    ...(heroProvenance ? { hero_provenance: heroProvenance } : {}),
    ...(industryMatch ? { industry_match: industryMatch } : {}),
    files: {},
    warnings: [],
    facts_filled: filled.map((item) => item.key),
  };
  for (const item of filled) {
    result.warnings.push(`事实条 ${item.key} 缺失，已用中性补位「${item.value}」→ 请在正式对外前确认或替换（site-facts 已标记 needs_review）`);
  }

  await fs.mkdir(siteDir, { recursive: true });
  await fs.writeFile(indexPath, html, "utf8");
  result.files.index = `sites/${site}/index.html`;

  // Copy image assets only (skip provenance manifests in content/materials/assets/).
  try {
    await fs.access(assetsSrc);
    try {
      await fs.access(assetsDst);
      result.warnings.push(`sites/${site}/img 已存在，未覆盖`);
    } catch {
      const copied = await copyImageAssets(assetsSrc, assetsDst);
      if (copied > 0) result.files.assets = `sites/${site}/img/`;
    }
  } catch {
    result.warnings.push(`未找到素材目录 ${assetsFromResolved}，跳过图片复制（上线前请补齐 sites/${site}/img/）`);
  }

  // The rendered hero references heroImageRel: make sure it really landed in the site folder.
  try {
    const stat = await fs.stat(path.join(siteDir, heroImageRel));
    if (!stat.isFile() || !auditHeroImageBytes(stat.size)) throw new Error("bad file");
  } catch {
    throw new Error(`首屏主视觉底图未落到 sites/${site}/${heroImageRel}（sites/${site}/img 已存在但缺少该图；请补齐图片或先移除该目录后重试）`);
  }

  // Asset ledger: which harvested user asset became this site's hero (provenance for review/audit).
  if (heroProvenance) {
    const ledgerPath = path.join(root, "state", "site_assets.json");
    let ledger = { version: 1, sites: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(ledgerPath, "utf8"));
      if (parsed && typeof parsed === "object") ledger = { version: 1, sites: parsed.sites || {} };
    } catch {
      // fresh ledger
    }
    ledger.sites[site] = {
      hero: heroProvenance,
      assets_from: assetsFromResolved,
      updated_at: new Date().toISOString(),
    };
    await fs.writeFile(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    result.files.site_assets = "state/site_assets.json";
  }

  // sites.config.yaml
  if (registerConfig) {
    const configResult = await registerSiteConfig(root, site, {
      name: name || brand,
      lang,
      domain: normalizedDomain,
      template: templateId,
      timezone: timezoneFor(lang),
      sourceSite: `sites/${site}`,
      topicClusters: null,
    });
    result.files.config = "sites.config.yaml";
    result.config_updated = configResult.updated;
  }

  // content/site-facts.yaml
  const factsPath = path.join(root, "content", "site-facts.yaml");
  let factsText = "";
  try {
    factsText = await fs.readFile(factsPath, "utf8");
  } catch {
    factsText = "# 建站骨架数据：第二屏「关键事实条」（由 scaffold_site.mjs 维护）\nversion: 1\nsites:\n";
  }
  const hasFacts = new RegExp(`^  ${site}:\\s*$`, "m").test(factsText);
  if (hasFacts) {
    result.warnings.push(`content/site-facts.yaml 已有 ${site}，保持原事实数据不变`);
  } else {
    if (!/^sites:\s*$/m.test(factsText)) throw new Error("content/site-facts.yaml 缺少顶层 sites:");
    const block = factsYamlBlock({
      site, lang, locale, facts: resolvedFacts, verifiedAt,
      labelOverrides,
      filledKeys: filled.map((item) => item.key),
    });
    await fs.writeFile(factsPath, factsText.replace(/\s*$/, "\n") + block, "utf8");
    result.files.facts = "content/site-facts.yaml";
  }

  if (writeOnboarding) {
    try {
      const siteState = await initOnboarding({
        root,
        site,
        domain: normalizedDomain,
        lang,
        name: name || brand,
        timezone: timezoneFor(lang),
        template: templateId,
        sourceSite: `sites/${site}`,
      });
      result.files.onboarding = "state/onboarding.json";
      result.onboarding = { site: siteState.site, live_url: siteState.live_url };
    } catch (error) {
      result.warnings.push(`onboarding 初始化失败（可稍后手动 init）: ${error.message}`);
    }
  }

  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ["json", "force", "help", "fill-missing", "list-industries"]);
  if (args.help) {
    console.log([
      "用法: node scripts/scaffold_site.mjs --site <id> --domain <domain> --lang <语言代码> [--industry <id>|auto] --brand ... --product ... --market ... --origin ... --years ... --lead-time ... --capacity ... --certification ... --response ... [--fill-missing]",
      "      node scripts/scaffold_site.mjs --list-industries [--json]     列出行业骨架、适用行业与区块架构",
      `      支持的语言: ${SUPPORTED_LANGS.join(" / ")}`,
      "可选: --sector \"<行业描述>\"（配合 --industry auto 自动匹配骨架）、--layout hero,trust_strip,services,faq,contact（按站点覆盖区块顺序）、--hero-image img/banner1.jpg|auto（首屏主视觉底图：显式文件名必须存在于素材目录或 sites/<id>/img/；auto 使用 state/intake_report.json 从官网/上传资料里选出的最佳主视觉）、--assets-from content/materials/assets",
    ].join("\n"));
    return;
  }
  const root = args.root ? path.resolve(args.root) : DEFAULT_ROOT;
  if (args["list-industries"]) {
    const skeletons = await listIndustrySkeletons(root);
    if (args.json) {
      console.log(JSON.stringify(skeletons, null, 2));
      return;
    }
    if (!skeletons.length) {
      console.log("content/industry-skeletons/ 下没有可用的行业骨架 YAML");
      return;
    }
    for (const item of skeletons) {
      console.log(`- ${item.id} — ${item.name}`);
      if (item.pick_when) console.log(`  适用: ${item.pick_when}`);
      console.log(`  架构: ${item.layout.join(" → ")}`);
      console.log(`  语言: ${(item.supported_langs || []).join(", ") || "-"} · ${item.file}`);
    }
    return;
  }
  const layout = args.layout
    ? String(args.layout).split(",").map((item) => item.trim()).filter(Boolean)
    : undefined;
  const result = await scaffoldSite({
    root,
    site: args.site,
    name: args.name,
    domain: args.domain,
    lang: args.lang || "es-MX",
    industry: args.industry || "auto",
    sector: args.sector || "",
    layout,
    brand: args.brand,
    product: args.product,
    market: args.market,
    origin: args.origin,
    years: args.years,
    facts: {
      lead_time: args["lead-time"],
      capacity: args.capacity,
      certification: args.certification,
      response: args.response,
    },
    factFill: args["fill-missing"] ? "auto" : "strict",
    primary: args.primary || "#127bbf",
    accent: args.accent || "#12b287",
    email: args.email || "",
    phone: args.phone || "",
    assetsFrom: args["assets-from"],
    heroImage: args["hero-image"] || "img/banner1.jpg",
    force: Boolean(args.force),
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`✓ 已生成站点骨架 ${result.site}（${result.industry} / ${result.lang}）`);
    if (result.industry_match) console.log(`  · 行业自动匹配: ${result.industry_match.hits.join(", ")}`);
    console.log(`  · 区块架构: ${result.layout.join(" → ")}`);
    for (const file of Object.values(result.files)) console.log(`  · ${file}`);
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
    console.log("\n下一步：");
    console.log(`  node scripts/audit_skeleton.mjs --site ${result.site}`);
    console.log("  python run_pipeline.py");
    console.log(`  node scripts/site_factory.mjs plan --site ${result.site}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
    else console.error(`✗ ${error.message}`);
    process.exitCode = 1;
  });
}
