/**
 * trust_intake.mjs — 从「官网抓取 + 上传资料」自动起草信任台账
 *
 * 信任页（/about/ /quality/ /cases/ /factory/）只读 content/site-facts.yaml 里的 trust: 台账。
 * 这个模块负责把 intake_profile 采集到的信息（页面正文、文档正文、素材清单）按规则变成台账候选：
 *
 *   自动可得的（有出处才算）：法定公司名、成立年、邮箱、电话 / WhatsApp、认证名称 + 证书编号 /
 *   有效期 / 发证机构（证书正文里出现时）、证书扫描件（upload 的 PDF / 图片）、工厂照片、工厂视频、
 *   官网与社媒链接（same_as）
 *   客户自己填的（client.config.yaml）：所在地、邮箱、电话、认证名称
 *   必须人工核验的：cases / testing / warranty / team / quality_notes / last_verified（永远不自动填）
 *
 * 规则：只做「有原文依据」的提取，不猜、不编造；拿不准的宁可不填，交给缺项清单。
 * 生成的 YAML 必须同时兼容 pipelines/lib_yaml.py（严格子集，不支持行内映射 `{a: b}`）与 Node yaml。
 */

import path from "node:path";

const text = (value) => (value === undefined || value === null ? "" : String(value).trim());
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Node yaml parses unquoted dates (e.g. `last_verified: 2026-12-17`) into Date; keep them as YYYY-MM-DD strings. */
function normalizeDates(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map(normalizeDates);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeDates(item);
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

/** Collapse whitespace / control chars so a candidate is always a single YAML-safe line. */
export function oneLine(value, max = 240) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, max);
}

/** Lowercase alphanumeric key (diacritics stripped) for dedupe / matching. */
export function compactKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, (ch) => (ch === "Đ" ? "D" : "d"))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** Safe relative file name for docs/ video/ img/ (ASCII only, no traversal). */
export function safeAssetName(value, fallback = "asset") {
  const base = path.posix.basename(String(value || "").replace(/\\/g, "/"));
  const ext = path.posix.extname(base).toLowerCase();
  const stem = base
    .slice(0, base.length - ext.length)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const safeExt = /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : "";
  return `${stem || fallback}${safeExt}`;
}

export function hostOf(url) {
  try {
    return new URL(String(url || "").trim()).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

export function isPlaceholderUrl(url) {
  const host = hostOf(url);
  if (!host) return true;
  return /(?:^|\.)(?:example|placeholder|yourdomain|your-domain)\.(?:com|org|net|invalid)$/i.test(host);
}

/* ------------------------------------------------------------------ */
/* extraction rules                                                    */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_CHECK_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PLACEHOLDER_EMAIL_RE = /@(?:[\w-]+\.)*(?:example|placeholder|yourdomain|your-domain)[\w-]*\.[a-z]{2,}$/i;
const PLACEHOLDER_PHONE_RE = /\+?\d{1,3}[\s\-().]{0,4}0{3,}[\s\-().]{0,4}0{3,}/;
const PHONE_TEXT_RE = /(?<![\dA-Za-z])(?:\+|00)?\d[\d\s().-]{7,19}\d(?![\dA-Za-z])/g;

const ISO_CERT_RE = /\bISO\s?(?:9001|14001|45001|13485|22000|50001|27001|20000|31000|37001|41001)(?:\s*:\s*\d{4})?\b/gi;
const ISO_CERT_NAME_RE = /^ISO\s?\d{4,5}(?::\d{4})?$/i;

const LEGAL_WORD = "(?:[A-ZÀ-ÖØ-Þ][\\p{L}0-9&'’.,()-]*|y|e|and|de|del|la|of|&)";
const LEGAL_SUFFIX = [
  "Co\\.,?[ \\t]?Ltd\\.?",
  "Company[ \\t]+Limited",
  "Pte\\.?[ \\t]?Ltd\\.?",
  "Pty\\.?[ \\t]?Ltd\\.?",
  "S\\.A\\.S\\.?",
  "S\\.A\\.(?:[ \\t]+de[ \\t]+C\\.V\\.)?",
  "S\\.L\\.U\\.?",
  "S\\.L\\.?",
  "S\\.p\\.A\\.",
  "S\\.r\\.l\\.?",
  "S\\.R\\.L\\.?",
  "B\\.V\\.?",
  "GmbH",
  "L\\.L\\.C\\.?",
  "LLC",
  "Inc\\.?",
  "Incorporated",
  "Corp\\.?",
  "Corporation",
  "Limited",
  "Ltda\\.?",
  "PLC",
  "JSC",
].join("|");
const LEGAL_NAME_RE = new RegExp(`(?<![\\p{L}])(${LEGAL_WORD}(?:[ \\t]+${LEGAL_WORD}){0,8}[ \\t]+(?:${LEGAL_SUFFIX}))(?![\\p{L}])`, "gu");
const CN_LEGAL_NAME_RE = /([\u4e00-\u9fff]{2,20}(?:股份有限公司|有限责任公司|有限公司))/gu;
const LEGAL_STOP = new Set([
  "copyright", "all", "rights", "reserved", "derechos", "reservados", "todos", "los",
  "bản", "quyền", "www", "http", "https", "email", "contact", "contacto",
]);

const FOUNDED_YEAR_RE = /(?:founded|established|est\.?(?:\s+in)?|since|desde|fundad[ao](?:\s+en)?|constituid[ao](?:\s+en)?|thành\s+lập(?:\s+(?:năm|từ))?|成立(?:于)?|创立于|创办于|始建于)[^\n\d]{0,14}((?:18|19|20)\d{2})/gi;

const CERT_NUMBER_RES = [
  /(?:certificate|certificado|certificación|chứng\s+nhận|证书)\s*(?:no\.?|number|num\.?|n[°º]\.?|编号|số)\s*[:：#.]?\s*([A-Z0-9][A-Z0-9\-/]{3,24})/i,
  /(?:证书编号|证书号|编号)\s*[:：#]?\s*([A-Z]{1,6}[\-/]?\d{2,}[A-Z0-9\-/]{2,24})/,
  /\b([A-Z]{2,6}[-/]\d{2,6}(?:[-/][A-Z0-9]{1,6}){0,3})\b/,
];
const VALID_UNTIL_RE = /(?:valid\s+(?:until|through|to|thru)|validity[^.\n]{0,24}until|expir(?:y|es|ation)(?:\s+date)?|date\s+of\s+expiry|valid\s+to|有效期至|有效期限至|有效期到|有效期|válid[oa]\s+hasta|vigente\s+hasta|fecha\s+de\s+vencimiento|hết\s+hạn|giá\s+trị\s+đến|có\s+hiệu\s+lực\s+đến)\s*[:：]?\s*((?:19|20)\d{2})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2}))?/i;
const ISSUER_RE = /(?:issued\s+by|certified\s+by|issuing\s+(?:authority|body)|certification\s+body|registration\s+body|发证机构|颁发机构|认证机构|发证单位|颁发单位|do\s+(?:tổ\s+chức\s+)?(?:cấp|bởi)|otorgad[ao]\s+por|emitid[ao]\s+por|expedid[ao]\s+por)\s*[:：]?\s*([A-Za-zÀ-ỹ\u4e00-\u9fff][A-Za-zÀ-ỹ\u4e00-\u9fff0-9&'() -]{2,60})/i;

const SCAN_NAME_RE = /(?:^|[^a-z])(?:cert|certificate|certificad[oa]|certification|iso[_-]?\d{4,5}|chứng[-_ ]?nhận|giấy[-_ ]?chứng[-_ ]?nhận|证书|认证)/i;
const SCAN_EXTS = new Set([".pdf", ".jpg", ".jpeg", ".png", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".webm"]);
const SOCIAL_HOST_RE = /(?:^|\.)(?:facebook\.com|linkedin\.com|youtube\.com|instagram\.com|twitter\.com|x\.com|tiktok\.com|pinterest\.com|vk\.com|weibo\.com)$/i;
const SOCIAL_SKIP_RE = /(?:\/sharer|\/share|\/intent\/|\/submit|\/plugins\/|sharer\.php)/i;

/** Canonical key for a certification name: "ISO 9001" and "ISO 9001:2015" share `iso9001`. */
export function certKey(name) {
  const cleaned = oneLine(name, 60).replace(/\s*:\s*/g, ":").toUpperCase();
  const match = /^ISO\s?(\d{4,5})(?::\d{4})?$/.exec(cleaned);
  return match ? `iso${match[1]}` : compactKey(cleaned).toUpperCase();
}

export function looksLikeLegalName(value) {
  const v = text(value);
  if (!v || v.length < 4 || v.length > 100) return false;
  if (/\n/.test(v)) return false;
  const latin = new RegExp(`(?:${LEGAL_SUFFIX})\\.?$`, "i");
  const cn = /(?:股份有限公司|有限责任公司|有限公司)$/;
  return latin.test(v) || cn.test(v);
}

function trimLegalPrefix(value) {
  const words = value.split(/\s+/);
  while (words.length > 1 && LEGAL_STOP.has(words[0].toLowerCase().replace(/[^\p{L}]/gu, ""))) words.shift();
  return words.join(" ");
}

function findLegalName(texts) {
  const byKey = new Map();
  let order = 0;
  for (const { source, text: raw, kind } of texts) {
    const body = String(raw || "");
    if (!body) continue;
    const consider = (candidate) => {
      const value = oneLine(trimLegalPrefix(oneLine(candidate, 100).replace(/[,;]+$/, "")), 90);
      if (!value || !looksLikeLegalName(value)) return;
      const key = compactKey(value);
      if (!key || byKey.has(key)) return;
      byKey.set(key, {
        value,
        evidence: source,
        score: (kind === "doc" ? 2 : 0) + Math.min(value.split(/\s+/).length, 6) / 10,
        order: order++,
      });
    };
    for (const match of body.matchAll(LEGAL_NAME_RE)) consider(match[1]);
    for (const match of body.matchAll(CN_LEGAL_NAME_RE)) consider(match[1]);
  }
  const best = [...byKey.values()].sort((a, b) => b.score - a.score || a.order - b.order)[0];
  return best ? { value: best.value, evidence: best.evidence } : null;
}

function findFoundedYear(texts, now) {
  const maxYear = now.getFullYear();
  let docHit = null;
  let pageHit = null;
  for (const { source, text: raw, kind } of texts) {
    const body = String(raw || "");
    if (!body) continue;
    const re = new RegExp(FOUNDED_YEAR_RE.source, "gi");
    let match;
    while ((match = re.exec(body))) {
      const year = Number(match[1]);
      if (year < 1850 || year > maxYear) continue;
      const hit = { value: String(year), evidence: source };
      if (kind === "doc") { if (!docHit) docHit = hit; } else if (!pageHit) pageHit = hit;
      break;
    }
    if (docHit) break;
  }
  return docHit || pageHit;
}

function pickEmail({ pages, docs, websiteUrls }) {
  const hosts = (websiteUrls || []).map(hostOf).filter(Boolean);
  const seen = new Map();
  const consider = (raw, evidence, bonus = 0) => {
    const value = text(raw).replace(/^mailto:/i, "").replace(/[.,;:)\]]+$/, "");
    if (!value || value.length > 120 || !EMAIL_CHECK_RE.test(value)) return;
    const lower = value.toLowerCase();
    if (PLACEHOLDER_EMAIL_RE.test(lower)) return;
    if (/\.(?:png|jpe?g|gif|webp|svg|css|js|avif)$/i.test(lower)) return;
    const [prefix, domain = ""] = lower.split("@");
    let score = bonus;
    if (hosts.some((h) => domain === h || domain === `www.${h}` || `www.${domain}` === h)) score += 4;
    if (/^(?:info|sales|ventas|comercial|contact|contacto|export|exportaciones|hola|hello|office|support|atencion|atendimento|vendas|kinhdoanh)$/.test(prefix)) score += 2;
    if (/^(?:gmail|outlook|hotmail|yahoo|live|qq|163|126)\./.test(domain)) score -= 1;
    const current = seen.get(lower);
    if (!current || score > current.score) seen.set(lower, { value, score, evidence: current?.evidence || evidence });
  };
  for (const doc of docs || []) {
    for (const match of String(doc.text || "").matchAll(EMAIL_RE)) consider(match[0], text(doc.path), 1);
  }
  for (const page of pages || []) {
    const evidence = text(page.url);
    for (const email of page.emails || []) consider(email, evidence, 0);
    for (const match of String(page.text || "").matchAll(EMAIL_RE)) consider(match[0], evidence, 0);
  }
  const best = [...seen.values()].sort((a, b) => b.score - a.score)[0];
  return best ? { value: best.value, evidence: best.evidence } : null;
}

function pickPhone({ pages, docs }) {
  const seen = new Map();
  const consider = (raw, evidence, bonus = 0, fromTel = false) => {
    const value = oneLine(String(raw || "").replace(/^tel:/i, ""), 40);
    if (!value) return;
    if (PLACEHOLDER_PHONE_RE.test(value)) return;
    const digits = value.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 16) return;
    if (/^(?:19|20)\d{2}\s*[-–—/.]\s*(?:19|20)\d{2}$/.test(value)) return; // 年份区间
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(value)) return; // 日期
    if (/^\d{4,5}\s+(?:19|20)\d{2}$/.test(value)) return; // "9001 2015" 这类标准号
    let score = bonus;
    if (value.startsWith("+")) score += 2;
    if (fromTel) score += 1;
    const current = seen.get(digits);
    if (!current || score > current.score) seen.set(digits, { value, score, evidence: current?.evidence || evidence });
  };
  for (const doc of docs || []) {
    for (const match of String(doc.text || "").matchAll(PHONE_TEXT_RE)) consider(match[0], text(doc.path), 1);
  }
  for (const page of pages || []) {
    const evidence = text(page.url);
    for (const phone of page.phones || []) consider(phone, evidence, 0, true);
    for (const match of String(page.text || "").matchAll(PHONE_TEXT_RE)) consider(match[0], evidence, 0);
  }
  const best = [...seen.values()].sort((a, b) => b.score - a.score)[0];
  return best ? { value: best.value, evidence: best.evidence } : null;
}

function findWhatsApp(pages) {
  for (const page of pages || []) {
    for (const link of page.links || []) {
      const url = String(link?.url || link || "");
      let digits = "";
      const wa = /wa\.me\/(\d{6,15})/i.exec(url);
      if (wa) digits = wa[1];
      else if (/whatsapp/i.test(url)) {
        const p = /[?&]phone=(\d{6,15})/i.exec(url);
        if (p) digits = p[1];
      }
      if (digits) return { value: `+${digits}`, evidence: text(page.url) || url };
    }
  }
  return null;
}

function findCertNumber(window) {
  for (const re of CERT_NUMBER_RES) {
    const match = re.exec(window);
    if (!match) continue;
    const value = String(match[1] || "").toUpperCase().replace(/[.,;:]+$/, "");
    if (value.length < 4 || value.length > 26) continue;
    if (/^ISO\s?\d/.test(value)) continue;
    if ((value.match(/\d/g) || []).length < 2) continue;
    if (/^\d{4}[-/]\d{2}/.test(value)) continue; // 日期
    return value;
  }
  return "";
}

function findValidUntil(window) {
  const match = VALID_UNTIL_RE.exec(window);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!(year >= 1990 && year <= 2100) || !(month >= 1 && month <= 12)) return "";
  const day = match[3] ? Number(match[3]) : 0;
  if (match[3] && !(day >= 1 && day <= 31)) return "";
  const mm = String(month).padStart(2, "0");
  return match[3] ? `${year}-${mm}-${String(day).padStart(2, "0")}` : `${year}-${mm}`;
}

function findIssuer(window) {
  const match = ISSUER_RE.exec(window);
  if (!match) return "";
  let value = oneLine(match[1], 70)
    .replace(/\s+(?:certificate|certificado|valid|validity|no\.?|number)\b.*$/i, "")
    .replace(/\s+[A-ZÀ-Þ]$/, "")
    .replace(/[,:：\-–—]+$/, "")
    .trim();
  if (value.length < 3) return "";
  if (/^(?:the|a|an|our|this|us|we)\b/i.test(value)) return "";
  return value;
}

function collectCertifications(texts) {
  const certs = new Map();
  for (const { source, text: raw } of texts) {
    const body = String(raw || "");
    if (!body) continue;
    const re = new RegExp(ISO_CERT_RE.source, "gi");
    let match;
    while ((match = re.exec(body))) {
      const rawName = match[0].toUpperCase().replace(/\s*:\s*/g, ":").replace(/\s+/g, " ");
      const key = certKey(rawName);
      if (!certs.has(key)) certs.set(key, { name: rawName, evidence: [], matched_text: [] });
      const cert = certs.get(key);
      if (cert.name.length < rawName.length) cert.name = rawName;
      if (source && !cert.evidence.includes(source)) cert.evidence.push(source);
      const window = body.slice(Math.max(0, match.index - 280), Math.min(body.length, match.index + match[0].length + 360));
      cert.matched_text.push(window.slice(0, 40));
      if (!cert.number) { const number = findCertNumber(window); if (number) cert.number = number; }
      if (!cert.valid_until) { const until = findValidUntil(window); if (until) cert.valid_until = until; }
      if (!cert.issuer) { const issuer = findIssuer(window); if (issuer) cert.issuer = issuer; }
    }
  }
  return [...certs.values()];
}

function pairScans(certs, scans, docs) {
  const docText = new Map((docs || []).map((doc) => [text(doc.path), String(doc.text || "")]));
  const used = new Set();
  const assign = (scanIndex, cert) => {
    used.add(scanIndex);
    const scan = scans[scanIndex];
    cert.scan_file = scan.path;
  };
  // 1) 文件名里带证书标准号（如 iso-9001.pdf / ISO14001证书.jpg）→ 直接配对
  for (let i = 0; i < scans.length; i += 1) {
    const name = compactKey(scans[i].name);
    const hit = certs.find((cert) => {
      const code = (certKey(cert.name).match(/\d{4,5}/) || [""])[0];
      if (code && name.includes(code)) return true;
      const key = CERT_KEY_LOWER(cert.name);
      return key.length >= 4 && name.includes(key);
    });
    if (hit && !hit.scan_file) assign(i, hit);
  }
  // 2) 证书正文里提到标准名 → 配对
  for (let i = 0; i < scans.length; i += 1) {
    if (used.has(i)) continue;
    const body = (docText.get(scans[i].path) || "").toUpperCase().replace(/\s+/g, " ");
    if (!body) continue;
    const hit = certs.find((cert) => !cert.scan_file && cert.name && body.includes(cert.name.replace(/\s*:\s*/g, ": ")) )
      || certs.find((cert) => {
        if (cert.scan_file) return false;
        const code = (certKey(cert.name).match(/\d{4,5}/) || [""])[0];
        return code && new RegExp(`ISO\\s?${code}`).test(body);
      });
    if (hit) assign(i, hit);
  }
  // 3) 剩下的扫描件按顺序补给还没有扫描件的认证
  let cursor = 0;
  for (const cert of certs) {
    if (cert.scan_file) continue;
    while (cursor < scans.length && used.has(cursor)) cursor += 1;
    if (cursor >= scans.length) break;
    assign(cursor, cert);
  }
}

function CERT_KEY_LOWER(name) {
  return compactKey(certKey(name));
}

function collectScans({ files, assets, docs }) {
  const scans = [];
  const add = (relPath, displayName = "") => {
    const rel = text(relPath);
    if (!rel) return;
    const ext = path.posix.extname(rel).toLowerCase();
    if (!SCAN_EXTS.has(ext)) return;
    if (scans.some((scan) => scan.path === rel)) return;
    scans.push({ path: rel, name: `${text(displayName)} ${path.posix.basename(rel)}` });
  };
  for (const file of files || []) {
    const rel = text(file?.path);
    if (!rel) continue;
    const ext = `.${text(file.format).toLowerCase()}`;
    if (!SCAN_EXTS.has(ext)) continue;
    if (file.role === "certificate" || SCAN_NAME_RE.test(path.posix.basename(rel))) add(rel);
  }
  for (const asset of assets || []) {
    if (text(asset?.role) !== "certificate") continue;
    if (text(asset.source_file)) add(asset.source_file, text(asset.alt));
  }
  return scans;
}

function collectPhotos(assets) {
  const photos = [];
  for (const asset of assets || []) {
    if (text(asset?.role) !== "factory") continue;
    if (!/^image\//i.test(text(asset.mime) || "image/")) continue;
    const file = text(asset.file);
    if (!file || photos.some((photo) => photo.file === file)) continue;
    photos.push({
      file,
      caption: oneLine(asset.alt || "", 110),
      evidence: text(asset.page_url) || text(asset.source_file) || "",
    });
    if (photos.length >= 6) break;
  }
  return photos;
}

function collectVideo(files) {
  for (const file of files || []) {
    const rel = text(file?.path);
    if (!rel) continue;
    const ext = `.${text(file.format).toLowerCase()}`;
    if (!VIDEO_EXTS.has(ext) && !VIDEO_EXTS.has(path.posix.extname(rel).toLowerCase())) continue;
    return { source: rel, name: path.posix.basename(rel) };
  }
  return null;
}

function socialLinks(pages) {
  const out = [];
  for (const page of pages || []) {
    for (const link of page.links || []) {
      let url;
      try {
        url = new URL(String(link?.url || link));
      } catch {
        continue;
      }
      if (!/^https?:$/.test(url.protocol)) continue;
      if (!SOCIAL_HOST_RE.test(url.hostname)) continue;
      if (SOCIAL_SKIP_RE.test(`${url.pathname}${url.search}`)) continue;
      const clean = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
      if (clean.length > 140) continue;
      if (out.some((item) => item.toLowerCase() === clean.toLowerCase())) continue;
      out.push(clean);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* draft -> ledger                                                     */
/* ------------------------------------------------------------------ */

const EMPTY_VALUE = (value) =>
  value === undefined
  || value === null
  || (typeof value === "string" && !value.trim())
  || (Array.isArray(value) && value.length === 0)
  || (isPlainObject(value) && Object.keys(value).length === 0);

function mergeCertLists(baseList, overlayList) {
  const out = baseList.filter(isPlainObject).map(clone);
  for (const item of overlayList) {
    if (!isPlainObject(item) || !text(item.name)) continue;
    const key = certKey(item.name);
    const hit = out.find((cert) => certKey(cert.name) === key);
    if (!hit) {
      out.push(clone(item));
      continue;
    }
    for (const [field, value] of Object.entries(item)) {
      if (EMPTY_VALUE(value)) continue;
      if (field === "name") {
        if (text(value).length > text(hit.name).length) hit.name = oneLine(value, 60);
        continue;
      }
      if (EMPTY_VALUE(hit[field])) hit[field] = clone(value);
    }
  }
  return out;
}

/** Deep merge: non-empty overlay values win; certification lists merge by name. */
export function overlayTrust(base, overlay) {
  if (EMPTY_VALUE(overlay)) return clone(base ?? {});
  if (isPlainObject(base) && isPlainObject(overlay)) {
    const out = clone(base);
    for (const [key, value] of Object.entries(overlay)) {
      if (key === "intake_auto" || EMPTY_VALUE(value)) continue;
      if (key === "certifications" && Array.isArray(value)) {
        out.certifications = mergeCertLists(Array.isArray(out.certifications) ? out.certifications : [], value);
      } else if (isPlainObject(out[key]) && isPlainObject(value)) {
        out[key] = overlayTrust(out[key], value);
      } else {
        out[key] = clone(value);
      }
    }
    return out;
  }
  return EMPTY_VALUE(overlay) ? clone(base) : clone(overlay);
}

function leafPaths(value, prefix = "", out = []) {
  if (Array.isArray(value)) {
    if (!value.length) return out;
    if (value.every((item) => !isPlainObject(item) && !Array.isArray(item))) {
      if (prefix) out.push(prefix);
      return out;
    }
    value.forEach((item, index) => leafPaths(item, prefix ? `${prefix}.${index}` : String(index), out));
    return out;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "intake_auto") continue;
      leafPaths(item, prefix ? `${prefix}.${key}` : key, out);
    }
    return out;
  }
  if (!EMPTY_VALUE(value) && prefix) out.push(prefix);
  return out;
}

function tokensOf(dotPath) {
  return String(dotPath).split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

function getAtPath(obj, dotPath) {
  let cur = obj;
  for (const token of tokensOf(dotPath)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[token];
  }
  return cur;
}

function deleteAtPath(obj, dotPath) {
  const tokens = tokensOf(dotPath);
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i];
    if (cur === null || cur === undefined || typeof cur !== "object") return;
    cur = cur[token];
  }
  if (cur === null || cur === undefined || typeof cur !== "object") return;
  delete cur[tokens[tokens.length - 1]];
}

function pruneEmpty(value) {
  if (Array.isArray(value)) {
    const items = value.map(pruneEmpty).filter((item) => !EMPTY_VALUE(item));
    return items;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "intake_auto") continue;
      const next = pruneEmpty(item);
      if (!EMPTY_VALUE(next)) out[key] = next;
    }
    return out;
  }
  return value;
}

function sameValue(a, b) {
  if (EMPTY_VALUE(a) && EMPTY_VALUE(b)) return true;
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Turn a trust draft + client.config.yaml values + existing ledger into the ledger to write.
 * Priority: existing manual values > client.config trust > auto-extracted draft > client.config basics.
 * Values previously written by this module are listed in `intake_auto` and may be refreshed.
 */
export function trustLedgerFromDraft(draft = {}, { config = {}, existing = null, siteId = "" } = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const cfgSite = isPlainObject(cfg.site) ? cfg.site : {};
  const cfgCompany = isPlainObject(cfg.company) ? cfg.company : {};
  const cfgFacts = isPlainObject(cfg.facts) ? cfg.facts : {};
  const cfgTrust = isPlainObject(cfg.trust) ? normalizeDates(cfg.trust) : {};
  const auto = {};
  const copies = [];

  // entity
  const entity = {};
  const draftedName = text(draft?.entity?.legal_name?.value);
  const cfgName = text(cfgCompany.name_en || cfgCompany.name_zh);
  if (cfgName && looksLikeLegalName(cfgName)) entity.legal_name = oneLine(cfgName, 90);
  else if (draftedName && looksLikeLegalName(draftedName)) entity.legal_name = oneLine(draftedName, 90);
  const founded = text(draft?.entity?.founded?.value) || text(cfgCompany.founded);
  if (/^(?:18|19|20)\d{2}$/.test(founded)) entity.founded = founded;
  const location = text(cfgCompany.location) || text(cfgSite.origin);
  if (location) entity.location = oneLine(location, 120);
  if (text(cfgCompany.address)) entity.address = oneLine(cfgCompany.address, 160);
  if (Object.keys(entity).length) auto.entity = entity;

  // contacts
  const contacts = {};
  const email = text(cfgSite.email) || text(draft?.contacts?.email?.value);
  if (email && EMAIL_CHECK_RE.test(email) && !PLACEHOLDER_EMAIL_RE.test(email) && email.length <= 120) contacts.email = email;
  const phone = text(cfgSite.phone) || text(draft?.contacts?.phone?.value);
  if (phone && /^[+\d][\d\s().\-–]{5,}$/.test(phone)) contacts.phone = oneLine(phone, 40);
  const whatsapp = text(draft?.contacts?.whatsapp?.value);
  if (whatsapp && /^\+\d{6,15}$/.test(whatsapp)) contacts.whatsapp = whatsapp;
  if (Object.keys(contacts).length) auto.contacts = contacts;

  // certifications
  const autoCerts = [];
  const addCert = (entry) => {
    if (!entry || !text(entry.name)) return;
    const rawName = oneLine(entry.name, 60).replace(/\s*:\s*/g, ":");
    const key = certKey(rawName);
    if (!key) return;
    let found = autoCerts.find((cert) => certKey(cert.name) === key);
    if (!found) {
      found = { name: rawName };
      autoCerts.push(found);
    } else if (rawName.length > found.name.length) {
      found.name = rawName;
    }
    for (const field of ["number", "issuer", "scope", "valid_until"]) {
      if (!text(found[field]) && text(entry[field])) found[field] = oneLine(entry[field], 80);
    }
    if (!found.scan && text(entry.scan_file)) {
      const safe = safeAssetName(entry.scan_file, "certificate");
      found.scan = `docs/${safe}`;
      copies.push({ kind: "scan", from: text(entry.scan_file), to: `docs/${safe}` });
    }
  };
  for (const cert of Array.isArray(draft?.certifications) ? draft.certifications : []) addCert(cert);
  for (const name of Array.isArray(cfgCompany.certifications) ? cfgCompany.certifications : []) addCert({ name });
  if (ISO_CERT_NAME_RE.test(text(cfgFacts.certification))) addCert({ name: text(cfgFacts.certification) });
  if (autoCerts.length) auto.certifications = autoCerts;

  // factory
  const factory = {};
  const photos = [];
  for (const photo of Array.isArray(draft?.factory?.photos) ? draft.factory.photos : []) {
    const file = text(photo?.file);
    if (!file) continue;
    const safe = safeAssetName(file, "factory");
    const src = `img/${safe}`;
    if (photos.some((item) => item.src === src)) continue;
    const caption = oneLine(photo?.caption || "", 110);
    photos.push(caption ? { src, caption } : { src });
    copies.push({ kind: "photo", from: `content/materials/assets/${file}`, to: src });
    if (photos.length >= 6) break;
  }
  if (photos.length) factory.photos = photos;
  const video = draft?.factory?.video;
  if (video?.source) {
    const safe = safeAssetName(video.source, "factory");
    factory.video = `video/${safe}`;
    copies.push({ kind: "video", from: text(video.source), to: `video/${safe}` });
  }
  if (Object.keys(factory).length) auto.factory = factory;

  // same_as (official site + social profiles)
  const sameAs = [];
  const pushUrl = (url) => {
    const value = text(url).replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(value) || isPlaceholderUrl(value)) return;
    if (sameAs.some((item) => item.toLowerCase() === value.toLowerCase())) return;
    if (value.length <= 160) sameAs.push(value);
  };
  pushUrl(cfg.website_url);
  for (const url of Array.isArray(draft?.same_as) ? draft.same_as : []) pushUrl(url);
  if (sameAs.length) auto.same_as = sameAs.slice(0, 8);

  // merge: auto -> client.config trust -> existing manual (minus auto-written fields)
  const existingObj = isPlainObject(existing) ? clone(normalizeDates(existing)) : {};
  const prevAuto = Array.isArray(existingObj.intake_auto) ? existingObj.intake_auto.map(text).filter(Boolean) : [];
  const existingManual = clone(existingObj);
  delete existingManual.intake_auto;
  for (const dotPath of prevAuto) deleteAtPath(existingManual, dotPath);
  const manual = pruneEmpty(existingManual);

  let merged = overlayTrust(clone(auto), clone(cfgTrust));
  merged = overlayTrust(merged, manual);
  merged = pruneEmpty(merged);
  delete merged.intake_auto;

  const autoPaths = leafPaths(auto).filter((dotPath) => sameValue(getAtPath(merged, dotPath), getAtPath(auto, dotPath)));
  if (autoPaths.length) merged.intake_auto = autoPaths;

  return { trust: merged, copies, autoPaths, manualPaths: leafPaths(manual) };
}

/** Drop `evidence` keys (kept only in plan reports, never written into client.config.yaml / site-facts.yaml). */
export function stripTrustEvidence(value) {
  if (Array.isArray(value)) {
    return value.map(stripTrustEvidence).filter((item) => !EMPTY_VALUE(item));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => key !== "evidence");
    if (keys.length === 1 && keys[0] === "value") {
      const inner = stripTrustEvidence(value.value);
      return EMPTY_VALUE(inner) ? undefined : inner;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "evidence") continue;
      const next = stripTrustEvidence(item);
      if (!EMPTY_VALUE(next)) out[key] = next;
    }
    return out;
  }
  return typeof value === "string" ? value.trim() : value;
}

/* ------------------------------------------------------------------ */
/* completeness checklist (mirrors pipelines/lib_trust.evaluate_trust)  */
/* ------------------------------------------------------------------ */

export const TRUST_FIELD_LABELS = {
  "entity.legal_name": "法定公司全称（如 Zhejiang … Co., Ltd.）",
  "entity.location": "公司/工厂所在地",
  "contacts.email": "询盘邮箱",
  "contacts.phone": "电话或 WhatsApp",
  "certifications": "至少 1 条认证（名称 / 编号 / 发证机构 / 有效期 / 扫描件）",
  "cases|testing": "至少 1 个客户案例（cases）或检测/试验记录（testing）",
  "factory.photos|video": "工厂实拍照片 ≥2 张（img/…）或 1 段工厂视频（video/…）",
  "last_verified": "人工核验日期（trust.last_verified，YYYY-MM-DD）",
};

/**
 * List what is still missing before a preview site can drop noindex / a live site can pass CI.
 * `fileExists(rel)` resolves a ledger path (docs/…, img/…, video/…) inside sites/<id>/.
 */
export function missingTrustFields(trust = {}, { fileExists = null } = {}) {
  const t = isPlainObject(trust) ? trust : {};
  const entity = isPlainObject(t.entity) ? t.entity : {};
  const contacts = isPlainObject(t.contacts) ? t.contacts : {};
  const exists = (rel) => (typeof fileExists === "function" ? fileExists(rel) : true);
  const out = [];
  const push = (key, label) => out.push({ key, label: label || TRUST_FIELD_LABELS[key] || key });

  if (!text(entity.legal_name)) push("entity.legal_name");
  if (!text(entity.location) && !text(entity.address)) push("entity.location");
  if (!text(contacts.email)) push("contacts.email");
  if (!text(contacts.phone) && !text(contacts.whatsapp)) push("contacts.phone");

  const certs = Array.isArray(t.certifications) ? t.certifications.filter(isPlainObject) : [];
  if (!certs.length) push("certifications");
  certs.forEach((cert, index) => {
    const n = index + 1;
    for (const [field, label] of [["name", "认证名称"], ["number", "证书编号"], ["issuer", "发证机构"], ["valid_until", "有效期至"]]) {
      if (!text(cert[field])) push(`certifications[${n}].${field}`, `第 ${n} 条认证的${label}`);
    }
    const scan = text(cert.scan);
    if (!scan || !exists(scan)) push(`certifications[${n}].scan`, `第 ${n} 条认证的证书扫描件（上传到 content/materials/ 或放 sites/<id>/docs/，scan 填 docs/文件名）`);
  });

  const cases = Array.isArray(t.cases) ? t.cases.filter((item) => isPlainObject(item) && Object.values(item).some((v) => !EMPTY_VALUE(v))) : [];
  const testing = Array.isArray(t.testing) ? t.testing.filter((item) => isPlainObject(item) && (text(item.title) || text(item.summary))) : [];
  if (!cases.length && !testing.length) push("cases|testing");
  cases.forEach((item, index) => {
    const n = index + 1;
    const fields = [["country", "国家"], ["industry", "行业"], ["capacity", "处理量/产能"], ["result", "结果"], ["year", "年份"]];
    for (const [field, label] of fields) {
      const value = field === "capacity" ? (text(item.capacity_m3d) || text(item.capacity)) : text(item[field]);
      if (!value) push(`cases[${n}].${field === "capacity" ? "capacity_m3d" : field}`, `第 ${n} 个案例的${label}`);
    }
  });

  const factory = isPlainObject(t.factory) ? t.factory : {};
  const photos = Array.isArray(factory.photos) ? factory.photos : [];
  const visiblePhotos = photos.filter((photo) => {
    const src = typeof photo === "string" ? photo : text(photo?.src);
    return src && exists(src);
  });
  const videoSrc = typeof factory.video === "string" ? factory.video : text(factory?.video?.src);
  const hasVideo = Boolean(videoSrc) && exists(videoSrc);
  if (visiblePhotos.length < 2 && !hasVideo) push("factory.photos|video");

  if (!text(t.last_verified)) push("last_verified");
  return out;
}

/* ------------------------------------------------------------------ */
/* YAML writer (block style, compatible with pipelines/lib_yaml.py)    */
/* ------------------------------------------------------------------ */

export const TRUST_HEADER_COMMENT = "信任台账：由 scripts/trust_intake.mjs 从官网/上传资料起草；人工核对后填 last_verified（待验证的字段留空即可，不要编造）";

const FIELD_ORDER = {
  trust: ["entity", "contacts", "certifications", "factory", "warranty", "cases", "testing", "quality_notes", "team", "same_as", "last_verified", "intake_auto"],
  entity: ["legal_name", "founded", "location", "address", "markets"],
  contacts: ["phone", "whatsapp", "email", "hours", "sla"],
  certifications: ["name", "number", "issuer", "scope", "valid_until", "scan"],
  factory: ["capacity", "lines", "location", "photos", "video", "video_poster"],
  warranty: ["period", "coverage", "exclusions"],
  cases: ["country", "industry", "capacity_m3d", "process", "result", "year"],
  testing: ["title", "summary", "year"],
  team: ["name", "role"],
  photos: ["src", "caption"],
};

function orderedEntries(obj, order) {
  const keys = Object.keys(obj).filter((key) => !EMPTY_VALUE(obj[key]));
  if (!order) return keys.sort().map((key) => [key, obj[key]]);
  const rank = new Map(order.map((key, index) => [key, index]));
  keys.sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : 999;
    const rb = rank.has(b) ? rank.get(b) : 999;
    return ra - rb || a.localeCompare(b);
  });
  return keys.map((key) => [key, obj[key]]);
}

/** Double-quoted scalar on one line; quotes/backslashes normalised so lib_yaml reads it verbatim. */
function scalarYaml(value, max = 300) {
  const raw = value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "string" ? oneLine(value, max) : String(value);
  return `"${raw.replace(/"/g, "'").replace(/\\/g, "/")}"`;
}

function writeEntry(key, value, indent, out) {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return;
    out.push(`${pad}${key}:`);
    for (const item of value) {
      if (isPlainObject(item)) {
        const entries = orderedEntries(item, FIELD_ORDER[key] || null).filter(([, v]) => !isPlainObject(v) && !Array.isArray(v));
        entries.forEach(([field, fieldValue], index) => {
          if (index === 0) out.push(`${pad}  - ${field}: ${scalarYaml(fieldValue)}`);
          else out.push(`${pad}    ${field}: ${scalarYaml(fieldValue)}`);
        });
        continue;
      }
      if (EMPTY_VALUE(item)) continue;
      const rendered = typeof item === "string" ? scalarYaml(item) : String(item);
      out.push(`${pad}  - ${rendered}`);
    }
    return;
  }
  if (isPlainObject(value)) {
    const entries = orderedEntries(value, FIELD_ORDER[key] || null);
    if (!entries.length) return;
    out.push(`${pad}${key}:`);
    for (const [childKey, childValue] of entries) writeEntry(childKey, childValue, indent + 2, out);
    return;
  }
  if (EMPTY_VALUE(value)) return;
  const rendered = typeof value === "number" || typeof value === "boolean" ? String(value) : scalarYaml(value);
  out.push(`${pad}${key}: ${rendered}`);
}

/** Render the `trust:` block at the 4-space indent of a site entry in content/site-facts.yaml. */
export function trustYamlBlock(trust, { comment = TRUST_HEADER_COMMENT } = {}) {
  const out = [];
  if (comment) out.push(`    # ${comment}`);
  const cleaned = clone(trust || {});
  delete cleaned.intake_auto;
  if (Array.isArray(trust?.intake_auto) && trust.intake_auto.length) {
    cleaned.intake_auto = trust.intake_auto.map((item) => oneLine(item, 120)).filter(Boolean);
  }
  writeEntry("trust", cleaned, 4, out);
  return `${out.join("\n")}\n`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function siteBlockRange(lines, siteId) {
  const startRe = new RegExp(`^  ${escapeRegExp(siteId)}:\\s*$`);
  const start = lines.findIndex((line) => startRe.test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {0,2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/** Return the raw `trust:` block text (dedented 4 spaces it is valid YAML) or "" when absent. */
export function extractTrustBlock(text, siteId) {
  const lines = String(text || "").split("\n");
  const range = siteBlockRange(lines, siteId);
  if (!range) return "";
  for (let i = range.start + 1; i < range.end; i += 1) {
    if (!/^    trust:\s*$/.test(lines[i])) continue;
    let j = i + 1;
    while (j < range.end && (lines[j].trim() === "" || /^ {5,}/.test(lines[j]))) j += 1;
    while (j > i + 1 && lines[j - 1].trim() === "") j -= 1;
    return `${lines.slice(i, j).join("\n")}\n`;
  }
  return "";
}

/** Insert or replace the `trust:` block inside `sites.<siteId>`; other blocks and comments stay untouched. */
export function upsertTrustBlock(text, siteId, trust, { comment = TRUST_HEADER_COMMENT } = {}) {
  const block = trustYamlBlock(trust, { comment })
    .split("\n")
    .filter((line, index, arr) => !(index === arr.length - 1 && line === ""));
  const lines = String(text || "").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const range = siteBlockRange(lines, siteId);
  if (!range) {
    if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(`  ${siteId}:`, ...block);
    return `${lines.join("\n")}\n`;
  }
  let contentEnd = range.end;
  while (contentEnd > range.start + 1 && lines[contentEnd - 1].trim() === "") contentEnd -= 1;

  let tStart = -1;
  for (let i = range.start + 1; i < contentEnd; i += 1) {
    if (/^    trust:\s*$/.test(lines[i])) {
      tStart = i;
      break;
    }
  }
  if (tStart !== -1) {
    const hasComment = Boolean(comment) && tStart > range.start + 1 && lines[tStart - 1] === `    # ${comment}`;
    let tEnd = tStart + 1;
    while (tEnd < contentEnd && (lines[tEnd].trim() === "" || /^ {5,}/.test(lines[tEnd]))) tEnd += 1;
    while (tEnd > tStart + 1 && lines[tEnd - 1].trim() === "") tEnd -= 1;
    const start = hasComment ? tStart - 1 : tStart;
    const next = [...lines.slice(0, start), ...block, ...lines.slice(tEnd)];
    return `${next.join("\n")}\n`;
  }
  const next = [...lines.slice(0, contentEnd), ...block, ...lines.slice(contentEnd)];
  return `${next.join("\n")}\n`;
}

/* ------------------------------------------------------------------ */
/* main entry                                                          */
/* ------------------------------------------------------------------ */

/**
 * Build a trust draft from intake data (website pages + uploaded docs + asset manifest + file inventory).
 * Every value carries its evidence; nothing is guessed.
 */
export function extractTrustDraft({
  pages = [],
  docs = [],
  assets = [],
  files = [],
  websiteUrls = [],
  now = new Date(),
} = {}) {
  const texts = [];
  for (const doc of docs || []) if (text(doc?.text)) texts.push({ source: text(doc.path), text: String(doc.text), kind: "doc" });
  for (const page of pages || []) texts.push({ source: text(page?.url), text: String(page?.text || ""), kind: "page" });

  const cleanUrls = (websiteUrls || []).map(text).filter((url) => /^https?:\/\//i.test(url) && !isPlaceholderUrl(url));
  const certs = collectCertifications(texts);
  const scans = collectScans({ files, assets, docs });
  pairScans(certs, scans, docs);

  const draft = {
    version: 1,
    generated_at: now.toISOString(),
    entity: {
      legal_name: findLegalName(texts),
      founded: findFoundedYear(texts, now),
    },
    contacts: {
      email: pickEmail({ pages, docs, websiteUrls: cleanUrls }),
      phone: pickPhone({ pages, docs }),
      whatsapp: findWhatsApp(pages),
    },
    certifications: certs.map((cert) => {
      const item = { name: cert.name };
      for (const field of ["number", "issuer", "valid_until"]) if (cert[field]) item[field] = cert[field];
      if (cert.scan_file) item.scan_file = cert.scan_file;
      if (cert.evidence?.length) item.evidence = cert.evidence.slice(0, 3);
      return item;
    }),
    factory: {
      photos: collectPhotos(assets),
      video: collectVideo(files),
    },
    same_as: [...new Set([...cleanUrls, ...socialLinks(pages)])].slice(0, 8),
  };
  return draft;
}
