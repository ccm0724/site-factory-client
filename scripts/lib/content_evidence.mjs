/**
 * content_evidence.mjs — 内容工厂的确定性校验层（纯函数，无 IO / 无网络）
 *
 * 目标：AI 写稿只能引用「事实库」里有的内容。发布前对稿件做机器可查的校验：
 *   1) 数字锚定：标题/描述/正文里的每个数字都必须能在事实库原文找到（含千分位/小数写法归一）
 *   2) 认证锚定：ISO/NSF/CE/FDA 等认证词必须出现在事实库
 *   3) 结构：字数、H2 数量、FAQ 小节、标题层级不跳级（对齐 pipelines/03_qa.py）
 *   4) 语法：只用 04_build.py 的极简 markdown 支持的语法（##/###、粗体、- 列表、表格、站内链接）
 *   5) 关键词：出现在标题或开头 300 字内
 *   6) 术语表：命中 content/glossary.yaml 的本地语言术语数量（对齐 03_qa.py min_terms）
 */

import { FAQ_HEADING_WORDS, wordCount as langWordCount } from "./languages.mjs";

const NUMBER_RE = /\d+(?:[., \u00a0\u202f]\d+)*/g;
const FAQ_WORDS_RE = [...new Set([...FAQ_HEADING_WORDS, "preguntas"])]
  .sort((a, b) => b.length - a.length)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
const CERT_RES = [
  /\bISO\s*\d{3,5}(?::\d{4})?/g,
  /\b(?:NSF(?:\/ANSI)?(?:\s*\d+)?|WRAS|SGS|TÜV|TUV|RoHS|REACH|AWWA(?:\s*[A-Z]?\d+)?|ASME|FDA|CE|UL|EN\s*\d{2,5}|GB\/T\s*\d+)\b/g,
];

/** Strip markdown list / heading numbering so list markers ("1.", "2)") don't count as claims. */
export function stripMarkdownNumbering(text) {
  return String(text || "")
    .replace(/^#{1,6}\s*\d+[.)]\s+/gm, (m) => m.replace(/\d+[.)]\s+/, ""))
    .replace(/^\s*\d+[.)]\s+/gm, " ")
    .replace(/^\s*[-*+]\s+/gm, " ");
}

/**
 * Normalize a numeric token to a canonical decimal string.
 * Handles es-MX / en thousands & decimal styles: "500.000" -> "500000", "500,000" -> "500000",
 * "0,1" / "0.1" -> "0.1", "1.234,5" -> "1234.5".
 */
export function normalizeNumberToken(raw) {
  let s = String(raw || "").replace(/[\s\u00a0\u202f]/g, "");
  if (!s) return "";
  const hasDot = s.includes(".");
  const hasComma = s.includes(",");
  if (hasDot && hasComma) {
    const decimalSep = s.lastIndexOf(".") > s.lastIndexOf(",") ? "." : ",";
    const thousandSep = decimalSep === "." ? "," : ".";
    s = s.split(thousandSep).join("");
    if (decimalSep === ",") s = s.replace(/,/g, ".");
  } else if (hasDot || hasComma) {
    const sep = hasDot ? "." : ",";
    const parts = s.split(sep);
    if (parts.length > 2) {
      s = parts.join("");
    } else {
      const [a, b] = parts;
      if (a !== "" && a !== "0" && a.length <= 3 && b.length === 3) s = a + b; // thousands
      else s = `${a}.${b}`; // decimal
    }
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return s.replace(/^0+(?=\d)/, "");
  return String(n);
}

/** Extract normalized numeric tokens from text (accepts "50–500" ranges as 2 tokens). */
export function extractNumbers(text) {
  const cleaned = stripMarkdownNumbering(text);
  const out = new Set();
  for (const match of cleaned.matchAll(NUMBER_RE)) {
    const token = normalizeNumberToken(match[0]);
    if (token) out.add(token);
  }
  return out;
}

/** Extract certification-like tokens (uppercased, whitespace-collapsed). */
export function extractCerts(text) {
  const src = String(text || "");
  const out = new Set();
  for (const re of CERT_RES) {
    re.lastIndex = 0;
    for (const match of src.matchAll(re)) {
      const token = String(match[0]).replace(/\s+/g, " ").trim().toUpperCase();
      if (token) out.add(token);
    }
  }
  return out;
}

/** Split plain text into sentences (keeps Spanish/Vietnamese punctuation). */
export function sentencesFromText(text) {
  const cleaned = String(text || "")
    .replace(/\r/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n");
  const chunks = cleaned.split(/(?<=[.!?。！？])\s+|\n+/);
  const out = [];
  const seen = new Set();
  for (const chunk of chunks) {
    const s = chunk.replace(/\s+/g, " ").trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** Heuristic: does a crawled-website sentence carry usable business info? */
export function isSubstantiveSentence(sentence) {
  const s = String(sentence || "").trim();
  if (s.length < 40 || s.length > 240) return false;
  const words = s.split(/\s+/).filter(Boolean);
  // 空格分词的语言按词数判断；日语/泰语/韩语等不按空格分词，一个句子可能只有 1–2 个"词"，改看字符长度
  if (words.length > 1) {
    if (words.length < 7 || words.length > 46) return false;
  } else if (s.length < 24 || s.length > 120) {
    return false;
  }
  if (!/\p{L}/u.test(s)) return false;
  if (/^\s*(?:inicio|home|productos|productos y servicios|nosotros|contacto|menú|menu|inicio productos)\b/i.test(s) && !/\d/.test(s)) return false;
  // Sentences with numbers/specs are usually the valuable ones; long prose without numbers is also ok.
  return /\d/.test(s) || s.length >= 90;
}

function wordCount(text, lang = "") {
  return langWordCount(text, lang);
}

export function countGlossaryHits(text, glossaryTerms = []) {
  const lower = String(text || "").toLowerCase();
  let hits = 0;
  for (const term of glossaryTerms) {
    const t = String(term || "").trim().toLowerCase();
    if (t && lower.includes(t)) hits += 1;
  }
  return hits;
}

function snippet(text, match) {
  const start = Math.max(0, (match.index || 0) - 24);
  return String(text).slice(start, start + match[0].length + 24).replace(/\s+/g, " ").trim();
}

/**
 * Validate an AI-written article against the facts library and build constraints.
 *
 * @param {object} input
 * @param {string} input.title
 * @param {string} input.description
 * @param {string} input.body
 * @param {Array<{id:string,text:string}>} input.facts
 * @param {string} [input.keyword]
 * @param {string} [input.lang]
 * @param {string} [input.brand]
 * @param {string[]} [input.glossaryTerms]
 * @param {number} [input.minGlossary=5]
 * @param {number} [input.maxTitleLen=58]
 * @param {number} [input.minWords=800]
 * @param {number} [input.maxWords=1600]
 * @param {boolean} [input.requireInternalLink=true]
 */
export function validateArticle({
  title = "",
  description = "",
  body = "",
  facts = [],
  keyword = "",
  lang = "",
  brand = "",
  glossaryTerms = [],
  minGlossary = 5,
  maxTitleLen = 58,
  minWords = 800,
  maxWords = 1600,
  requireInternalLink = true,
} = {}) {
  const issues = [];
  const add = (code, detail) => issues.push({ code, detail });
  const t = String(title || "").replace(/\s+/g, " ").trim();
  const d = String(description || "").replace(/\s+/g, " ").trim();
  const b = String(body || "").replace(/\r\n/g, "\n").trim();
  const factText = (facts || []).map((f) => String(f?.text || "")).join("\n");
  const factNumbers = extractNumbers(factText);
  const factCerts = extractCerts(factText);

  if (!t) add("title_missing", "标题为空");
  if (t && maxTitleLen && t.length > maxTitleLen) {
    add("title_too_long", `标题 ${t.length} 字符，超过上限 ${maxTitleLen}（构建会追加 " | ${brand || "brand"}"，总和须 ≤70）`);
  }
  if (!d) add("description_missing", "description 为空");
  if (d && (d.length < 100 || d.length > 160)) add("description_length", `description ${d.length} 字符（要求 100–160）`);
  if (!b) add("body_missing", "正文为空");

  const words = wordCount(b, lang);
  if (words < minWords) add("too_short", `正文 ${words} 词，少于下限 ${minWords}`);
  if (words > maxWords) add("too_long", `正文 ${words} 词，超过上限 ${maxWords}`);

  // Heading structure (only ## / ### allowed; no level jumps >1; matches 03_qa.py)
  const headingLines = [...b.matchAll(/^(#{1,6})\s+.*$/gm)].map((m) => ({ level: m[1].length, line: m[0] }));
  for (const h of headingLines) {
    if (h.level === 1) add("h1_not_allowed", `不允许一级标题：${h.line.slice(0, 40)}`);
    if (h.level > 3) add("heading_too_deep", `只允许 ## / ###：${h.line.slice(0, 40)}`);
  }
  let prev = 2;
  for (const h of headingLines) {
    if (h.level - prev > 1) add("heading_level_jump", `标题层级跳跃 H${prev} → H${h.level}：${h.line.slice(0, 40)}`);
    prev = Math.min(prev, h.level);
  }
  const h2Count = headingLines.filter((h) => h.level === 2).length;
  const h3Count = headingLines.filter((h) => h.level === 3).length;
  if (h2Count < 3) add("h2_too_few", `## 二级标题只有 ${h2Count} 个（要求 ≥3）`);

  // FAQ section: heading + ≥3 ### questions
  const faqRe = new RegExp(`^##\\s+.*(?:${FAQ_WORDS_RE}).*$`, "im");
  const faqMatch = b.match(faqRe);
  let faqQuestions = 0;
  if (!faqMatch) {
    add("faq_missing", "缺少 FAQ 小节（如 ## Preguntas frecuentes / ## Câu hỏi thường gặp / ## Frequently asked questions）");
  } else {
    const rest = b.slice((faqMatch.index || 0) + faqMatch[0].length);
    const nextH2 = rest.search(/^##\s+/m);
    const section = nextH2 >= 0 ? rest.slice(0, nextH2) : rest;
    faqQuestions = (section.match(/^###\s+/gm) || []).length;
    if (faqQuestions < 3) add("faq_too_few", `FAQ 小节内 ### 问题只有 ${faqQuestions} 个（要求 ≥3）`);
  }

  // Keyword in title or lead paragraph
  const kw = String(keyword || "").replace(/\s+/g, " ").trim();
  let keywordHits = 0;
  if (kw) {
    const lowerBody = b.toLowerCase();
    const lowerKw = kw.toLowerCase();
    keywordHits = lowerBody.split(lowerKw).length - 1;
    const lead = `${t} ${d} ${b.slice(0, 320)}`.toLowerCase();
    if (!lead.includes(lowerKw)) add("keyword_not_in_lead", `目标关键词「${kw}」未出现在标题/描述/开头 320 字符内`);
  } else {
    add("keyword_missing", "缺少关键词");
  }

  // Number grounding
  const analysisText = `${t}\n${d}\n${b}`;
  const ungrounded = [];
  const seenBad = new Set();
  for (const match of analysisText.matchAll(NUMBER_RE)) {
    const raw = match[0];
    const token = normalizeNumberToken(raw);
    if (!token || factNumbers.has(token)) continue;
    // list numbering is stripped per-line in extractNumbers; handle here by checking line-start marker
    const lineStart = analysisText.lastIndexOf("\n", match.index) + 1;
    const before = analysisText.slice(lineStart, match.index);
    if (/^\s{0,3}(?:#{1,6}\s*|\d+[.)]\s*|[-*+]\s*)$/.test(before)) continue;
    if (seenBad.has(token)) continue;
    seenBad.add(token);
    ungrounded.push(`「${raw.trim()}」…${snippet(analysisText, match)}`);
  }
  if (ungrounded.length) {
    add("ungrounded_number", `以下数字不在事实库中（禁止编造）：${ungrounded.slice(0, 6).join(" ｜ ")}`);
  }

  // Certification grounding
  const textCerts = extractCerts(analysisText);
  const badCerts = [...textCerts].filter((c) => !factCerts.has(c));
  if (badCerts.length) add("ungrounded_cert", `以下认证/标准不在事实库中：${badCerts.slice(0, 5).join(", ")}`);

  // Markdown subset supported by 04_build.py
  if (/```/.test(b)) add("unsupported_markdown", "不允许代码块 ```");
  if (/^\s*\d+[.)]\s+/m.test(b)) add("unsupported_markdown", "不允许有序列表（1. 2.），请用 \"- \" 无序列表或表格");
  if (/(^|[^*])\*(?!\*)[^*\n]+\*(?!\*)/m.test(b)) add("unsupported_markdown", "不允许斜体单星号 *text*，只能用 **粗体**");
  if (/<\/?[a-z][^>]*>/i.test(b)) add("unsupported_markdown", "不允许 HTML 标签");
  if (/!\[[^\]]*\]\([^)]*\)/.test(b)) add("unsupported_markdown", "不允许图片语法 ![alt](src)");

  // Links: internal only, at least one
  const links = [...b.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)].map((m) => m[2]);
  const internalLinks = links.filter((u) => u.startsWith("/") || u.startsWith("#"));
  const externalLinks = links.filter((u) => /^https?:\/\//i.test(u));
  if (externalLinks.length) add("external_link", `不允许外链：${externalLinks.slice(0, 3).join(", ")}`);
  if (requireInternalLink && internalLinks.length < 1) add("internal_link_missing", "正文至少需要 1 个站内链接，如 [texto](/products/sku/)");

  // Placeholder / fact-id leaks
  const factIdMatch = analysisText.match(/\bF\d{3}\b/);
  if (factIdMatch) add("placeholder_leak", `出现了事实编号（如 ${factIdMatch[0]}），请删除`);
  // NOTE: "TODO" must stay case-sensitive — Spanish "todo" is a normal word.
  const placeholder = analysisText.match(/\{\{|\}\}|\[insert[^\]]*|lorem ipsum/i) || analysisText.match(/\bTODO\b/);
  if (placeholder) add("placeholder_leak", `出现占位符/未完成标记「${placeholder[0].slice(0, 50)}」，请改写成正式内容`);

  // Forbidden promise phrases (mirror 03_qa.py)
  const lowered = analysisText.toLowerCase();
  for (const bad of ["保证排名", "保证第一位", "guarantee #1", "garantizar el primer puesto", "đảm bảo thứ hạng"]) {
    if (lowered.includes(bad)) add("forbidden_claim", `包含违规承诺话术：${bad}`);
  }

  // Glossary anchor terms
  const glossaryHits = countGlossaryHits(b, glossaryTerms);
  if (glossaryTerms.length && glossaryHits < minGlossary) {
    add("glossary_terms_missing", `术语表只命中 ${glossaryHits} 个（要求 ≥${minGlossary}），请自然使用给定术语`);
  }

  return {
    ok: issues.length === 0,
    issues,
    stats: {
      words,
      title_len: t.length,
      desc_len: d.length,
      h2: h2Count,
      h3: h3Count,
      faq_questions: faqQuestions,
      keyword_hits: keywordHits,
      numbers_checked: extractNumbers(analysisText).size,
      glossary_hits: glossaryHits,
      internal_links: internalLinks.length,
      used_numbers: ungrounded.length,
    },
  };
}
