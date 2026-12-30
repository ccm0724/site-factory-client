#!/usr/bin/env node
/**
 * content_write.mjs — 内容工厂第 2 步：基于事实库，让 AI 写出「每条数字/认证都有出处」且不像模板批量文的文章
 *
 * 流程：
 *   1) 读/建 content/facts/<site>.yaml（事实库）；缺则自动调用 content_facts.mjs 生成
 *   2) 确定选题：--topic auto（先选题池里 available/planned 的；没有就让 LLM 从事实库新提一个）
 *      / --topic <id|slug> / 或直接 --title --keyword --slug
 *   3) 选体裁（选型/对比/故障排查/案例/原理，前几篇用过的会被错开，避免每篇同一骨架），
 *      把近期标题、未用过/常用的事实一起给模型，调星核广场的 DeepSeek-V4.1-Flash 生成
 *      {title, description, body_markdown, used_fact_ids}
 *   4) 用 content_evidence.validateArticle 校验：
 *        硬拦截：数字/认证锚定、基本结构（字数宽范围、≥2 个 H2）、Markdown 子集、术语、关键词、
 *                与已有文章近似度（>0.42 拒绝：防换关键词重写）
 *        软提醒：AI 套话、段落节奏、短断言开头、编号标题、模板式结尾、关键词堆砌 → 不拦截，
 *                但会让模型润色一轮（最多一次），取文风分更高的合规稿
 *   5) 通过后：
 *      - 默认写候选 content/candidates/<site>/<slug>.md
 *      - --publish 写正式稿 content/drafts/<site>/<slug>.md、回写选题池、记录 state/content_review.json、推钉钉
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY（或 XINGHE_API_KEY，优先 DEEPSEEK_API_KEY）/ RADAR_LLM_BASE（默认 https://api.lk888.ai/api/v1）/ RADAR_LLM_MODEL（默认 deepseek-v4.1-flash）
 *   CONTENT_MAX_SIMILARITY  跨篇查重阈值（默认 0.42）
 *   CONTENT_STYLE_MIN       文风分及格线（默认 75；低于就润色一轮，不拦截发布）
 *   DINGTALK_WEBHOOK_URL 等告警地址（可选，发布后推送）
 *
 * 用法：
 *   node scripts/content_write.mjs --site <site-id> --topic auto [--publish] [--refresh-facts] [--facts-url https://...] [--json]
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseArgs } from "./lib/site_factory_core.mjs";
import { validateArticle } from "./lib/content_evidence.mjs";
import {
  pickArticleFormat, styleNeedsRevision, computeFactUsage, rankFactsByUsage, parseFactIds, STYLE_PASS_SCORE,
} from "./lib/content_style.mjs";
import { resolveGeminiConfig, geminiAsk, extractJson } from "./lib/gemini.mjs";
import { buildFacts, loadFacts, factsPath } from "./content_facts.mjs";
import { parseAlertTargets, sendToTarget } from "./notify.mjs";
import { anchorsFor, langPrefix, nameZh, uiFor } from "./lib/languages.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

const POOL_HEADER = "# 选题池 — 由 01_topic.py 消费与补充（自动回写，勿手改 status）\n\n";

async function readYaml(filePath, fallback = null) {
  try {
    const doc = parseYaml(await fs.readFile(filePath, "utf8"));
    return doc === null || doc === undefined ? fallback : doc;
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function cleanLine(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
}

function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
}

/** Strip formatting artifacts the model sometimes adds (frontmatter, outer fence, H1). */
export function normalizeBody(raw) {
  let body = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  body = body.replace(/^```[a-zA-Z]*\n/, "").replace(/\n```$/, "").trim();
  if (/^---\n[\s\S]*?\n---\n/.test(body)) body = body.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  body = body
    .split("\n")
    .filter((line) => !/^#\s+/.test(line)) // remove H1
    .join("\n")
    .replace(/\s*[[(（]?\bF\d{3}\b[\])）]?/g, "") // strip leaked fact ids like [F001]
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "") // strip invisible / zero-width characters
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return body;
}

/** Keep meta description within [100, 160] chars when the model slightly overshoots. */
export function fitDescription(raw, maxLen = 160) {
  const d = cleanLine(raw);
  if (d.length <= maxLen) return d;
  let cut = d.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace >= 100) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s,;:·—-]+$/g, "").replace(/\.+$/g, "");
  return cut ? `${cut}.` : d.slice(0, maxLen);
}

function loadGlossaryTerms(glossary, lang) {
  const base = String(lang || "").split("-")[0];
  const out = [];
  for (const item of glossary?.terms || []) {
    const term = cleanLine(item?.[lang] || item?.[base] || "");
    if (term && !out.includes(term)) out.push(term);
  }
  return out;
}

function brandOf(profile) {
  return cleanLine(profile?.company?.brand) || "Brand";
}

export function parseFrontmatter(text) {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = {};
  if (m) {
    for (const line of m[1].split("\n")) {
      const mm = line.match(/^([\w-]+):\s*(.*)$/);
      if (mm) fm[mm[1]] = mm[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { fm, body: m ? src.slice(m[0].length) : src };
}

async function readDraftMetas(root, site) {
  const dir = path.join(root, "content", "drafts", site);
  const items = [];
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return items;
  }
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    try {
      const text = await fs.readFile(path.join(dir, name), "utf8");
      const { fm } = parseFrontmatter(text);
      items.push({ slug: fm.slug || name.replace(/\.md$/, ""), title: fm.title || "", keyword: fm.keyword || "" });
    } catch {
      // ignore unreadable draft
    }
  }
  return items;
}

/** 读取该站已发布稿（drafts）和已有候选（candidates）的正文与元数据（新→旧），用于体裁轮换、查重、事实使用统计。 */
async function readArticleHistory(root, site) {
  const out = [];
  for (const kind of ["drafts", "candidates"]) {
    const dir = path.join(root, "content", kind, site);
    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".md") || name.endsWith(".draft.md")) continue;
      try {
        const full = path.join(dir, name);
        const [text, stat] = await Promise.all([fs.readFile(full, "utf8"), fs.stat(full)]);
        const { fm, body } = parseFrontmatter(text);
        out.push({
          source: kind,
          slug: fm.slug || name.replace(/\.md$/, ""),
          title: fm.title || "",
          keyword: fm.keyword || "",
          intent: fm.intent || "",
          format: fm.format || "",
          usedIds: parseFactIds(fm.evidence || fm.used_fact_ids || ""),
          body,
          mtime: stat.mtimeMs,
        });
      } catch {
        // ignore unreadable file
      }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

async function callDeepSeek(messages, { temperature = 0.3, timeoutMs = 120000 } = {}) {
  const apiKey = String(process.env.DEEPSEEK_API_KEY || process.env.XINGHE_API_KEY || "").trim();
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY / XINGHE_API_KEY（统一走星核广场，本地测试请在环境变量中临时提供）");
  const base = String(process.env.RADAR_LLM_BASE || "https://api.lk888.ai/api/v1").replace(/\/+$/, "");
  const model = String(process.env.RADAR_LLM_MODEL || "deepseek-v4.1-flash");
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, temperature, response_format: { type: "json_object" }, messages }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`DeepSeek HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content || "";
  const jsonText = content.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(jsonText);
  } catch {
    throw new Error(`DeepSeek 返回的不是合法 JSON：${content.slice(0, 200)}`);
  }
}

function nextTopicId(topics, site, lang) {
  const base = String(lang).split("-")[0];
  let max = 0;
  for (const t of topics) {
    const m = String(t.id || "").match(new RegExp(`^t-${base}-(\\d+)$`));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `t-${base}-${String(max + 1).padStart(3, "0")}`;
}

function existingTopics(topics, site) {
  return topics.filter((t) => t.site === site);
}

function topicKeyword(topic, lang = "") {
  if (lang) {
    const pref = cleanLine(topic?.[`keyword_${langPrefix(lang)}`]);
    if (pref) return pref;
  }
  const any = topic && typeof topic === "object"
    ? Object.keys(topic).filter((k) => k.startsWith("keyword_")).map((k) => cleanLine(topic[k])).find(Boolean)
    : "";
  return any || cleanLine(topic?.keyword_es || topic?.keyword_vi || topic?.keyword || "");
}

/** Choose topic: from pool, explicit args, or LLM proposal from facts. */
async function resolveTopic({ root, site, lang, config, topics, args, factsDoc, existing }) {
  const poolTopics = existingTopics(topics, site);
  if (args.slug && args.title && args.keyword) {
    return {
      topic: {
        id: args["topic-id"] || null,
        site,
        slug: cleanLine(args.slug),
        cluster: cleanLine(args.cluster || args.topic_cluster || "content-factory"),
        intent: cleanLine(args.intent || "informational"),
        title_native: cleanLine(args.title),
        keyword: cleanLine(args.keyword),
      },
      fromPool: false,
      proposed: false,
    };
  }

  const wanted = String(args.topic || "auto").trim();
  if (wanted && wanted !== "auto") {
    const hit = poolTopics.find((t) => t.id === wanted || t.slug === wanted);
    if (!hit) {
      throw new Error(`选题池里找不到「${wanted}」。可选：${poolTopics.map((t) => `${t.id}(${t.status})`).join(", ") || "无"}`);
    }
    return { topic: { ...hit, keyword: topicKeyword(hit, lang) }, fromPool: true, proposed: false };
  }

  // auto: pick available/planned from pool first
  const queued = poolTopics.filter((t) => t.status === "available" || t.status === "planned");
  if (queued.length) return { topic: { ...queued[0], keyword: topicKeyword(queued[0], lang) }, fromPool: true, proposed: false };

  // nothing queued → propose a fresh topic from facts (never overlaps existing)
  const base = String(lang).split("-")[0].toLowerCase();
  const kwField = `keyword_${base}`;
  const brandForTitle = factsDoc.brand || "Brand";
  const titleBudget = Math.max(30, 70 - (` | ${brandForTitle}`.length));
  const system = "你是 B2B 工业制造企业出海独立站的 SEO 选题编辑。只输出 JSON 对象，不要解释。";
  const user = JSON.stringify({
    site,
    lang,
    existing_articles: existing.map((e) => ({ title: e.title, slug: e.slug, keyword: e.keyword })),
    facts: (factsDoc.facts || []).map((f) => f.text),
    task: [
      "从上述事实库出发，提出 1 个全新的文章选题：必须与 existing_articles 的标题、关键词、搜索意图都明显不同，不能只是换关键词重写已有文章。",
      "要求：换一个读者问题/使用场景/决策阶段（如选型误区、安装调试、故障排查、清洗运维、成本对比、验收清单、工况适配、常见问答等），并优先围绕 existing_articles 还没怎么用到的事实；面向目标市场的工程/采购决策者。",
      "标题句式也要避免和 existing_articles 雷同（不要每篇都「Cómo elegir… / Cách chọn…」）。",
      `keyword：目标语言里买家会真实输入的搜索词（3–7 个词），不要带品牌名，也不要只是把已有标题关键词换一个近义词；title_native：${lang} 标题，必须原样包含 keyword，且长度 ≤ ${titleBudget} 字符；`,
      "slug：英文/拉丁小写短横线（ascii，a-z0-9-），长度 ≤ 60，不要日期；intent: informational 或 commercial；cluster: 中文主题簇（4–10 字）；title_zh: 标题的中文意思。",
    ],
    output_schema: { title_native: "", title_zh: "", cluster: "", intent: "informational", keyword: "", slug: "" },
  });
  const proposal = await callDeepSeek([
    { role: "system", content: system },
    { role: "user", content: user },
  ], { temperature: 0.5 });
  const title = cleanLine(proposal.title_native);
  const keyword = cleanLine(proposal.keyword);
  if (!title || !keyword) throw new Error("LLM 选题结果缺少 title_native/keyword");
  let slug = cleanLine(proposal.slug);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || existing.some((e) => e.slug === slug)) slug = slugify(title) || `post-${Date.now()}`;
  if (existing.some((e) => e.slug === slug)) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
  const topic = {
    id: nextTopicId(topics, site, lang),
    site,
    slug,
    cluster: cleanLine(proposal.cluster || "内容工厂"),
    intent: cleanLine(proposal.intent || "informational"),
    title_zh: cleanLine(proposal.title_zh || title),
    title_native: title,
    [kwField]: keyword,
    status: "planned",
  };
  return { topic, fromPool: false, proposed: true, kwField };
}

async function updatePool(root, topics, topic, { append = false, kwField = "keyword_es" } = {}) {
  const idx = topics.findIndex((t) => t.id === topic.id);
  if (idx >= 0) {
    const prev = topics[idx];
    const cleaned = {
      id: prev.id,
      site: prev.site,
      slug: prev.slug,
      cluster: prev.cluster || topic.cluster || "内容工厂",
      intent: prev.intent || topic.intent || "informational",
      title_zh: prev.title_zh || topic.title_zh || topic.title_native,
      title_native: prev.title_native || topic.title_native,
    };
    const kwKeys = Object.keys(prev).filter((k) => k.startsWith("keyword_"));
    for (const key of kwKeys) if (cleanLine(prev[key])) cleaned[key] = prev[key];
    if (!kwKeys.some((k) => cleanLine(cleaned[k]))) cleaned[kwField] = topic.keyword;
    cleaned.status = "drafted";
    topics[idx] = cleaned;
  } else {
    if (append) {
      const entry = {
        id: topic.id,
        site: topic.site,
        slug: topic.slug,
        cluster: topic.cluster || "内容工厂",
        intent: topic.intent || "informational",
        title_zh: topic.title_zh || topic.title_native,
        title_native: topic.title_native,
        [kwField]: topic.keyword,
        status: "drafted",
      };
      // keep site entries grouped: insert after last topic of the same site (or append)
      const lastSame = topics.map((t) => t.site).lastIndexOf(topic.site);
      if (lastSame >= 0) topics.splice(lastSame + 1, 0, entry);
      else topics.push(entry);
    } else {
      return topics;
    }
  }
  await fs.writeFile(path.join(root, "content", "topics", "pool.yaml"), POOL_HEADER + stringifyYaml(topics, { lineWidth: 0 }), "utf8");
  return topics;
}

function buildFrontmatter({ site, topicId, lang, title, slug, keyword, intent, date, evidence, description, format }) {
  const safe = (v) => cleanLine(v).replace(/"/g, "'");
  return [
    "---",
    `site: ${site}`,
    `topic_id: ${topicId || "manual"}`,
    `lang: ${lang}`,
    `title: "${safe(title)}"`,
    `slug: ${slug}`,
    `keyword: "${safe(keyword)}"`,
    `intent: ${intent || "informational"}`,
    ...(format ? [`format: ${format}`] : []),
    "word_target: 1100",
    `date: ${date}`,
    "status: evidence-checked",
    `evidence: "${(evidence || []).join(",")}"`,
    `description: "${safe(description)}"`,
    "---",
    "",
  ].join("\n");
}

function articlePrompt({
  site, lang, brand, domain, topic, facts, glossaryTerms, links, titleBudget, minGlossary,
  format, wordRange, freshFactIds = [], lightFactIds = [], heavyFactIds = [], recentTitles = [],
}) {
  const fmt = format || { label: "选型/操作指南", tone: "", blocks: "" };
  const [lo, hi] = wordRange || fmt.wordRange || [650, 1400];
  const faqHeading = uiFor(lang)?.faq_heading || "FAQ";
  const system = [
    "你是资深 B2B 工业 SEO/GEO 内容编辑，为中国制造企业的外贸独立站写稿。",
    "硬约束：文章里的每个数字、规格、认证、年份、业绩、产能、市场都必须来自用户给的 facts 列表；facts 没有的绝不编造。只输出 JSON 对象，不要任何解释。",
  ].join("\n");
  const rules = [
    `语言：用 ${lang} 写作，读者是目标市场的工程师/采购/运维负责人。篇幅大约 ${lo}–${hi} 词，能把问题说透即可，不必凑字数、不要灌水。`,
    `本次体裁：${fmt.label}。${fmt.tone}`,
    `结构建议（只是建议，按内容自然安排，不要套固定模板）：${fmt.blocks} 用 2–5 个 "## " 二级标题按逻辑分段，标题写成自然的短语或买家会问的问题，不要用 "1. 2. 3." 编号；同一站点前后文章不要连续用同一种小标题句式。不要写一级标题 "# "，必要时可用 "### "。`,
    "信息密度与可引用性（GEO）：开头前 2–3 句直接回答标题里的问题，并给出一个来自 facts 的具体规格/数字（不要先铺垫背景或复述标题）；每个二级小节尽量先给结论或直接答案，再补原因、条件、例外；优先写具体的参数、对比、适用边界和限制（如「在 X 工况下用 A，Y 时才考虑 B」），少写空泛形容词。全文至少自然引用 2 条 facts 里的具体信息，used_fact_ids 如实填写。",
    `目标关键词「${topic.keyword}」必须原样出现在标题里，并在标题、描述或开头约 400 字符内自然出现一次；全文自然分布 2–6 次即可，不要堆砌。`,
    `FAQ 是可选的：只有当确有买家会问、且事实库能回答的 2–4 个问题时，才写 "## ${faqHeading}" 小节并用 "### " 问句；没有就不写，别硬凑。`,
    `表格（| 列 | 列 |）、"- " 无序列表按需使用，不必每篇都塞；正文至少 1 个站内链接，只能从这些地址里选（写成 [文字](url)）：${links.join("、")}。`,
    '只使用这些 Markdown 语法：## / ### 标题、普通段落、**加粗**、"- " 无序列表、| 表格 |、[文字](/站内链接)。禁止：H1、####、有序列表（1. 2.）、斜体（单个 *）、代码块 ```、HTML 标签、图片、任何外链 http(s)://。',
    "【事实红线】所有数字（含百分比、年份、温度、尺寸、流量、能耗、价格）、认证（ISO/NSF/CE 等）、客户名、案例、业绩、市场数量都必须来自 facts 原文；不能换算、相加、四舍五入或引申新数字；facts 没提的就定性描述，不要补数字。",
    `used_fact_ids 只填你在正文里真正引用过的 fact 编号（如 F001），不要输出不存在的编号；正文里绝对不能出现 F001 这类编号。`,
    `事实使用轮换（重要，让这篇文章有别的文章没讲过的信息）：事实库共 ${facts.length} 条。尽量优先引用「还没被用过」的事实：${freshFactIds.join(", ") || "（无）"}；其次是用得少的：${lightFactIds.join(", ") || "（无）"}；尽量少用这些已经被反复引用的：${heavyFactIds.join(", ") || "（无）"}。`,
    `自然使用术语表词汇（至少 ${minGlossary} 个，保持原文拼写）：${glossaryTerms.join("；")}`,
    [
      "风格要求（重要，要像目标语言的行业工程师手写，不能像批量生成的模板文）：",
      "- 句子长短要明显交错：短句、带条件/原因的长句交替，别每句都 15–25 词；段落长度也别每段都差不多，不要每段都用「短断言开头 + 解释」的同一种节奏；",
      "- 不要每段/每句都用连接词开头（如 Additionally / Furthermore / Además / Por otro lado / Ngoài ra / Tuy nhiên / De plus / Darüber hinaus 等），靠内容衔接；",
      "- 禁用常见 AI 套话（按目标语言同样避开）：in today's..., delve into, unlock the potential, game-changing, seamless, cutting-edge, when it comes to, it's worth noting, plays a vital role, en el mundo actual, en la actualidad, cabe destacar, es importante señalar, en conclusión, no solo... sino, trong thời đại, không chỉ... mà còn, đóng vai trò quan trọng, tóm lại 等；少用破折号、排比、反问和「不是…而是…」对仗；",
      "- 严禁任何助手/客服口吻和元话术：不要出现「¡Excelente pregunta!」「Espero que esta información te sea útil」「¿Quieres que te ayude con algo más?」「I hope this helps」「Great question」「As an AI」「como IA」「hy vọng thông tin này hữu ích」之类；不要写「本文/下面我们将…」的预告句；不要写知识截止免责声明；",
      "- 不要堆加粗（每篇最多 2–3 处真正关键的），不要把大段内容写成提纲式清单；不要出现零宽字符或不可见字符；",
      "- 结尾自然收束（一个实用提醒或下一步即可）；不要每篇都写 Conclusión / En resumen / In summary / Tóm lại 式总结段，也不要固定用推销式 CTA 反问句收尾，更不要写「未来一片光明/令人期待的时代」这类空泛收尾；",
      "- 不要照搬别篇的开头、句式或小标题，开头别总是同一个套路（如「X 是…的关键」）。",
    ].join("\n"),
    `近期已发标题（只用来避开重复的角度、句式和标题模板，不要续写它们）：${recentTitles.length ? recentTitles.slice(0, 6).map((t) => `「${t}」`).join("、") : "（无）"}`,
    `title：${lang}，必须原样包含关键词，且长度 ≤ ${titleBudget} 字符（构建会自动追加 " | ${brand}"）；避免和近期标题同一句式；description：${lang}，110–155 字符，自然概括、含关键词、不是标题的复读。`,
    "不要写价格、折扣、交付承诺（交期只用 facts 里的数字），不要写“保证排名/第一”等承诺。",
  ];
  const user = JSON.stringify({
    site: { id: site, lang, brand, domain },
    topic: { title: topic.title_native, keyword: topic.keyword, intent: topic.intent || "informational", cluster: topic.cluster || "" },
    facts: facts.map((f) => ({ id: f.id, kind: f.kind, text: f.text })),
    allowed_internal_links: links,
    glossary_terms: glossaryTerms,
    rules,
    output_schema: {
      title: `${lang} title (≤${titleBudget} chars, contains keyword)`,
      description: `${lang} meta description (110–155 chars)`,
      body_markdown: "full article body in markdown",
      used_fact_ids: ["F001"],
    },
  });
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

async function notifyPublished({ site, title, keyword, url, evidenceCount, factsCount, log }) {
  const targets = parseAlertTargets(process.env);
  if (!targets.length) return { delivered: [] };
  const message = [
    "Site Factory 内容工厂 · 新文章已自动发布",
    `站点: ${site}`,
    `标题: ${title}`,
    `关键词: ${keyword}`,
    `链接: ${url}`,
    `校验: 数字/认证已逐条锚定事实库（引用 ${evidenceCount}/${factsCount} 条事实）`,
  ].join("\n");
  const alert = { severity: "info", site, title: "新文章已发布", detail: title, message };
  const delivered = [];
  for (const target of targets) {
    try {
      await sendToTarget({ target, alert });
      delivered.push(target.type);
    } catch (error) {
      if (log) log(`钉钉/告警推送失败（${target.type}）：${error?.message || error}`);
    }
  }
  return { delivered };
}

// ---------------------------------------------------------------------------
// 分级审校层（星核广场 Gemini）：免费事实闸（validateArticle）之后按风险送审。
//   tiered（默认）：新站点前 N 篇门面文章 + 每站点每周第一篇抽审
//   full：全量审；off：关闭。审校结论 fix → 自动修一轮 → 免费闸复核，不过则保留原稿并记录。
//   密钥走 XINGHE_API_KEY / XINGHE_KEY_FILE（对齐 scripts/lib/gemini.mjs），缺 Key 只跳过不阻塞。
// ---------------------------------------------------------------------------

/** ISO 周编号（如 2026-W51），用于周抽审水位。 */
export function isoWeekKey(date = new Date()) {
  const t = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - start) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 纯函数：决定本篇是否送审。publishedCount = 该站已发布文章数；weeklyDone = 本周该站是否已抽审过。 */
export function resolveReviewSelection({ env = {}, publishedCount = 0, weeklyDone = false, weekKey = "" } = {}) {
  const mode = String(env.REVIEW_MODE || "tiered").trim().toLowerCase();
  if (mode === "off") return { selected: false, reasons: [], mode };
  if (mode === "full") return { selected: true, reasons: ["REVIEW_MODE=full 全量审"], mode };
  const parsed = Number.parseInt(env.REVIEW_KEY_ARTICLES, 10);
  const keyArticles = Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
  const reasons = [];
  if (publishedCount < keyArticles) reasons.push(`新站点门面文章（已发布 ${publishedCount} 篇）`);
  if (!weeklyDone && weekKey) reasons.push(`本周抽审（${weekKey}）`);
  return { selected: reasons.length > 0, reasons, mode };
}

function publishedCountOf(reviewState, site) {
  return (Array.isArray(reviewState?.articles) ? reviewState.articles : [])
    .filter((a) => a?.site === site && a?.status === "published").length;
}

async function readReviewState(reviewPath) {
  try {
    const doc = JSON.parse(await fs.readFile(reviewPath, "utf8"));
    return {
      version: 1,
      articles: Array.isArray(doc?.articles) ? doc.articles : [],
      weekly: doc?.weekly && typeof doc.weekly === "object" ? doc.weekly : null,
    };
  } catch {
    return { version: 1, articles: [], weekly: null };
  }
}

function stripFences(text) {
  return String(text || "").trim().replace(/^```(?:markdown)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

/** 对一篇通过免费闸的稿子执行分级审校；返回 reviewInfo 并可能原地修改 candidate.body / reviewState.weekly。 */
async function maybeReviewArticle({
  site, lang, candidate, facts, glossaryTerms, keyword, brand, titleBudget, minGlossary,
  reviewState, env, log, existingArticles = [], maxSimilarity = 0.42, allowedLinks = [],
}) {
  const weekKey = isoWeekKey();
  const selection = resolveReviewSelection({
    env,
    publishedCount: publishedCountOf(reviewState, site),
    weeklyDone: reviewState?.weekly?.week === weekKey && (reviewState.weekly.sites || []).includes(site),
    weekKey,
  });
  const info = { selected: selection.selected, reasons: selection.reasons, mode: selection.mode, weekKey };
  if (!selection.selected) return info;

  const config = await resolveGeminiConfig(env);
  if (!config.ok) {
    info.skipped = "XINGHE_API_KEY 未配置，审校跳过（不影响发布）";
    if (log) log(`审校跳过：${info.skipped}`);
    return info;
  }
  info.model = String(env.REVIEW_MODEL || "gem-3.5-flash").trim();
  const reviewConfig = { ...config, model: info.model };
  const langName = nameZh(lang);
  const factText = (facts || []).map((f) => String(f?.text || "")).join("\n");
  const system = `你是资深的 B2B 工业内容审校，精通${langName}与工业设备行业。审校文章时只关注六类问题：1) 术语误用或明显的直译腔；2) 不自然/别扭的表达；3) 与事实库矛盾的说法；4) 明显的语法错误；5) 明显的模板腔/AI 套话（空泛套话如 "en el mundo actual / in today's / cabe destacar / tóm lại"、机械排比、"不是…而是…"反复出现、每段都是"短断言+解释"同一节奏、编号小标题堆叠、公式化的总结段或推销式 CTA 收尾——只标记读起来像批量生成模板的地方）；6) 助手/客服口吻残留（如 "¡Excelente pregunta!"、"Espero que esta información te sea útil"、"I hope this helps"、"As an AI"、知识截止免责声明、明显的大段加粗/清单堆砌、零宽字符）。不要重写全文，不要吹毛求疵（普通风格偏好不算问题）。输出严格 JSON（不要解释）：{"verdict":"pass"或"fix","issues":[{"severity":"major"或"minor","type":"term|fact|unnatural|grammar|template","quote":"原文摘句","suggestion":"修改建议"}],"summary":"一句话总结"}。没有需要修改的就 verdict=pass。`;
  const user = `【事实库】\n${factText || "（无）"}\n\n【文章（${langName}）】\n${candidate.body}`;
  try {
    if (log) log(`送审星核 Gemini（${info.model}）：${selection.reasons.join("；")}`);
    const verdict = extractJson((await geminiAsk({ config: reviewConfig, messages: [{ role: "system", content: system }, { role: "user", content: user }], maxTokens: 4096 })).content);
    info.verdict = verdict?.verdict === "fix" ? "fix" : "pass";
    info.summary = String(verdict?.summary || "").slice(0, 200);
    if (info.verdict !== "fix" || !Array.isArray(verdict.issues) || !verdict.issues.length) {
      if (log) log(`审校通过${info.summary ? `：${info.summary}` : ""}`);
      return info;
    }
    info.issues = verdict.issues.slice(0, 10).map((i) => ({ severity: i?.severity || "minor", type: i?.type || "", quote: String(i?.quote || "").slice(0, 120) }));
    // 修复道：便宜的 DeepSeek 模型只修列出的问题，再用免费闸复核
    const fixModel = String(env.REVIEW_FIX_MODEL || "deepseek-v4.1-flash").trim();
    const fixConfig = { ...config, model: fixModel };
    const issueLines = verdict.issues.map((i, n) => `${n + 1}. [${i?.severity || "minor"}/${i?.type || ""}] 原句：${i?.quote || ""} → 建议：${i?.suggestion || ""}`).join("\n");
    const fixedRaw = await geminiAsk({
      config: fixConfig,
      messages: [
        { role: "system", content: `你是${langName}的 B2B 工业内容编辑。只修复审校列出的问题，其余内容一字不动；数字与认证只能沿用原稿或事实库，不得新造；保持 markdown 结构与篇幅；修改后的表达要自然平实，不要引入套话、助手口吻、空泛乐观收尾或对话式结尾。只输出修复后的完整正文（markdown），不要解释、不要代码围栏。` },
        { role: "user", content: `【事实库】\n${factText || "（无）"}\n\n【文章】\n${candidate.body}\n\n【问题清单】\n${issueLines}` },
      ],
      maxTokens: 8192,
      temperature: 0.2,
    });
    const fixedBody = normalizeBody(stripFences(fixedRaw.content));
    const recheck = validateArticle({
      title: candidate.title, description: candidate.description, body: fixedBody,
      facts, keyword, lang, brand, glossaryTerms, minGlossary, maxTitleLen: titleBudget,
      existingArticles, maxSimilarity, allowedLinks,
    });
    if (recheck.ok) {
      candidate.body = fixedBody;
      info.fixed = true;
      info.fix_model = fixModel;
      if (log) log(`审校提出 ${verdict.issues.length} 个问题，自动修复并复核通过，已替换正文`);
    } else {
      info.fix_failed = recheck.issues.map((i) => i.code);
      if (log) log(`自动修复未过免费闸（${info.fix_failed.join(", ")}），保留原稿供人工留意`);
    }
    return info;
  } catch (error) {
    info.error = String(error?.message || error).slice(0, 200);
    if (log) log(`审校调用失败（保留原稿）：${info.error}`);
    return info;
  } finally {
    // 周抽审水位：本周该站的抽审名额在本次成功执行审校后消耗掉
    const isWeekly = selection.reasons.some((r) => r.startsWith("本周抽审"));
    if (isWeekly && !info.error) {
      const sites = new Set([...(reviewState?.weekly?.week === weekKey ? reviewState.weekly.sites || [] : []), site]);
      reviewState.weekly = { week: weekKey, sites: [...sites] };
    }
  }
}

export async function writeArticle({
  root = DEFAULT_ROOT,
  site,
  topic = "auto",
  slug = null,
  title = null,
  keyword = null,
  intent = null,
  cluster = null,
  topicId = null,
  publish = false,
  refreshFacts = false,
  factsUrl = null,
  json = false,
  log = null,
} = {}) {
  const say = log || (json ? () => {} : (msg) => console.log(`  · ${msg}`));
  if (!site) throw new Error("缺少 --site <站点id>");

  const config = await readYaml(path.join(root, "sites.config.yaml"), {});
  const siteCfg = (config.sites || []).find((s) => s.id === site);
  if (!siteCfg) throw new Error(`sites.config.yaml 里没有站点: ${site}`);
  const lang = siteCfg.lang || "";
  const profile = await readYaml(path.join(root, "content", "profile.yaml"), {});
  const brand = brandOf(profile);
  const glossary = await readYaml(path.join(root, "content", "glossary.yaml"), {});
  const glossaryTerms = loadGlossaryTerms(glossary, lang);
  const minGlossary = Number((config.defaults?.qa_chain?.min_terms) || 5);
  const titleBudget = Math.max(30, 70 - ` | ${brand}`.length);
  const domainOverride = process.env[`SITE_DOMAIN_OVERRIDE_${site.toUpperCase().replace(/-/g, "_")}`] || "";
  const siteDomain = String(domainOverride || siteCfg.domain || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const links = [];
  // Internal links: product routes actually visible on this site + contact anchor + home
  const catalog = await readYaml(path.join(root, "content", "catalog.yaml"), {});
  for (const product of catalog?.products || []) {
    if (!product || product.status !== "active") continue;
    const sites = product.sites;
    const visible = sites === "*" || (Array.isArray(sites) && (sites.includes("*") || sites.includes(site)));
    if (visible && product.sku) links.push(`/products/${product.sku}/`);
  }
  links.push(`/#${anchorsFor(lang).contact}`, "/");

  // 1) Facts library
  let factsDoc = refreshFacts ? null : await loadFacts(root, site);
  if (!factsDoc) {
    say("事实库不存在或要求刷新 → 先生成 content/facts/" + site + ".yaml");
    const result = await buildFacts({ root, site, url: factsUrl, log: say });
    factsDoc = await loadFacts(root, site);
    for (const w of result.warnings) say(`注意：${w}`);
  } else if (factsUrl) {
    say("提供 --facts-url → 刷新事实库");
    await buildFacts({ root, site, url: factsUrl, log: say });
    factsDoc = await loadFacts(root, site);
  }
  const facts = factsDoc?.facts || [];
  if (!facts.length) throw new Error("事实库为空：请先补充 content/profile.yaml / site-facts.yaml / catalog.yaml 或抓取官网");

  // 2) Pool + existing drafts
  const poolFile = path.join(root, "content", "topics", "pool.yaml");
  const topics = (await readYaml(poolFile, [])) || [];
  const existing = await readDraftMetas(root, site);
  // 文章内链不止能链产品页：信任页（关于/质量/案例/工厂）建立 E-E-A-T，/blog/ 归档与往期文章
  // 把新稿接入站内链接网络（避免旧文章成为只靠 sitemap 的孤岛）。
  for (const route of ["/blog/", "/about/", "/quality/", "/cases/", "/factory/"]) {
    if (!links.includes(route)) links.push(route);
  }
  for (const item of [...existing].sort((a, b) => String(b.slug).localeCompare(String(a.slug))).slice(0, 8)) {
    const route = `/${item.slug}/`;
    if (item.slug && !links.includes(route)) links.push(route);
  }

  const resolved = await resolveTopic({
    root, site, lang, config, topics, args: { topic, slug, title, keyword, intent, cluster, "topic-id": topicId }, factsDoc, existing,
  });
  const t = resolved.topic;
  t.title_native = cleanLine(t.title_native || t.title || title);
  t.keyword = topicKeyword(t, lang);
  if (!t.slug) t.slug = slugify(t.title_native) || `post-${Date.now().toString(36)}`;
  if (existing.some((e) => e.slug === t.slug)) throw new Error(`slug 已存在：${t.slug}`);
  say(`选题：${t.id || "(临时)"} · ${t.slug} · 关键词「${t.keyword}」`);

  // 2.5) 已有文章历史：用于体裁轮换、跨篇查重、事实使用统计
  const history = await readArticleHistory(root, site);
  const recent = history.slice(0, 25);
  const recentFormats = history.slice(0, 3).map((h) => h.format).filter(Boolean);
  const format = pickArticleFormat({ title: t.title_native, keyword: t.keyword, intent: t.intent || "", recentFormats, seed: `${site}:${t.slug}:${todayIso()}` });
  const factUsage = computeFactUsage(history);
  const ranked = rankFactsByUsage(facts, factUsage);
  const heavyIds = [...factUsage.entries()].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 10);
  const recentTitles = history.map((h) => h.title).filter(Boolean).slice(0, 8);
  const existingArticles = recent.filter((h) => h.body && h.body.trim().length > 80).map((h) => ({ slug: h.slug, title: h.title, body: h.body }));
  const maxSimilarity = (() => {
    const v = Number.parseFloat(process.env.CONTENT_MAX_SIMILARITY);
    return Number.isFinite(v) && v >= 0.2 && v <= 0.95 ? v : 0.42;
  })();
  say(`体裁：${format.label}（${format.id}，建议 ${format.wordRange[0]}–${format.wordRange[1]} 词）${recentFormats.length ? `；近期用过：${recentFormats.join(", ")}` : ""}`);

  // 3) Generate + validate (facts hard gate + style polish pass; up to 3 calls total)
  const messages = articlePrompt({
    site, lang, brand, domain: siteDomain, topic: t, facts, glossaryTerms, links, titleBudget,
    minGlossary: minGlossary + 1, format,
    freshFactIds: ranked.fresh.slice(0, 14), lightFactIds: ranked.light.slice(0, 10), heavyFactIds: heavyIds, recentTitles,
  });
  let attempt = 0;
  let candidate = null;
  let validation = null;
  let best = null;
  let styleRetryUsed = false;
  const maxAttempts = 3;
  while (attempt < maxAttempts) {
    attempt += 1;
    say(`调用 DeepSeek 写稿（第 ${attempt}/${maxAttempts} 次）…`);
    const draft = await callDeepSeek(messages, { temperature: 0.35 });
    const titleText = cleanLine(draft.title);
    const descText = fitDescription(draft.description, 160);
    const bodyText = normalizeBody(draft.body_markdown);
    const knownIds = new Set(facts.map((f) => f.id));
    const usedIds = [...new Set((Array.isArray(draft.used_fact_ids) ? draft.used_fact_ids : []).map((x) => String(x).trim().toUpperCase()))].filter((id) => knownIds.has(id));
    validation = validateArticle({
      title: titleText,
      description: descText,
      body: bodyText,
      facts,
      keyword: t.keyword,
      lang,
      brand,
      glossaryTerms,
      minGlossary,
      maxTitleLen: titleBudget,
      existingArticles,
      maxSimilarity,
      allowedLinks: links,
    });
    candidate = { title: titleText, description: descText, body: bodyText, used_fact_ids: usedIds, format: format.id };
    if (validation.ok) {
      const better = !best || (validation.style?.score ?? 100) > (best.validation.style?.score ?? 100);
      if (better) best = { candidate, validation, attempt };
      const styleScore = validation.style?.score ?? 100;
      const warnCodes = (validation.style?.warnings || []).map((w) => w.code);
      if (!styleNeedsRevision(validation.style) || styleRetryUsed || attempt >= maxAttempts) break;
      styleRetryUsed = true;
      say(`事实校验通过，但文风分 ${styleScore}（${warnCodes.join(", ") || "偏低"}），让模型润色一轮…`);
      messages.push({ role: "assistant", content: JSON.stringify(draft) });
      messages.push({
        role: "user",
        content: `内容与事实没问题，但文风有"模板/AI 腔"痕迹，请在不改动任何数字、认证、事实、Markdown 结构和站内链接的前提下重写得更像目标语言的行业工程师手写，输出完整 JSON（同样 schema，不要解释）：\n${(validation.style?.warnings || []).map((w, n) => `${n + 1}. ${w.detail}`).join("\n") || "让句子和段落长短更自然，去掉套话和固定结尾。"}`,
      });
      continue;
    }
    say(`校验未通过（${validation.issues.length} 项）：${validation.issues.map((i) => i.code).join(", ")}`);
    if (attempt < maxAttempts) {
      messages.push({ role: "assistant", content: JSON.stringify(draft) });
      messages.push({
        role: "user",
        content: `上一版校验未通过，请输出修复后的完整 JSON（同样的 schema，不要解释）：\n${validation.issues.map((i, n) => `${n + 1}. [${i.code}] ${i.detail}`).join("\n")}\n注意：只能删改不合规的内容，数字只能来自 facts；不要引入新数字/认证；保持标题含关键词且 ≤ ${titleBudget} 字符；如果提示 too_similar，请换一个切入角度/读者问题并尽量用未用过的事实重写，不要只换关键词。`,
      });
    }
  }

  if (best) {
    candidate = best.candidate;
    validation = best.validation;
    attempt = best.attempt;
  }

  if (!validation?.ok) {
    // Persist rejected candidate for inspection (not built)
    const candDir = path.join(root, "content", "candidates", site);
    await fs.mkdir(candDir, { recursive: true });
    const rejectedPath = path.join(candDir, `${t.slug}.draft.md`);
    if (candidate?.body) await fs.writeFile(rejectedPath, `${buildFrontmatter({ site, topicId: t.id, lang, title: candidate.title, slug: t.slug, keyword: t.keyword, intent: t.intent, date: todayIso(), evidence: candidate.used_fact_ids, description: candidate.description, format: format.id })}\n${candidate.body}\n`, "utf8");
    return {
      ok: false,
      status: "rejected",
      site,
      slug: t.slug,
      format: format.id,
      issues: validation?.issues || [],
      stats: validation?.stats || {},
      rejected_path: path.relative(root, rejectedPath),
    };
  }

  // 3.5) 分级审校层（星核广场 Gemini）：免费事实闸已通过；按风险决定是否加一道跨模型审校。
  //      候选稿（不带 --publish）不送审——不进构建的稿子不花这笔钱。
  const reviewPath = path.join(root, "state", "content_review.json");
  const review = await readReviewState(reviewPath);
  const reviewInfo = publish
    ? await maybeReviewArticle({
        site, lang, candidate, facts, glossaryTerms, keyword: t.keyword, brand, titleBudget, minGlossary,
        reviewState: review, env: process.env, log: say, existingArticles, maxSimilarity, allowedLinks: links,
      })
    : { selected: false, reasons: [], mode: String(process.env.REVIEW_MODE || "tiered").trim().toLowerCase(), skipped: "候选稿不送审（--publish 时才审校）" };

  // 4) Persist
  const date = todayIso();
  const frontmatter = buildFrontmatter({ site, topicId: t.id, lang, title: candidate.title, slug: t.slug, keyword: t.keyword, intent: t.intent, date, evidence: candidate.used_fact_ids, description: candidate.description, format: format.id });
  const md = `${frontmatter}\n${candidate.body}\n`;
  const targetDir = path.join(root, "content", publish ? "drafts" : "candidates", site);
  await fs.mkdir(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, `${t.slug}.md`);
  await fs.writeFile(targetPath, md, "utf8");
  say(`稿件已写入 ${path.relative(root, targetPath)}`);

  let poolInfo = { updated: false, appended: false };
  if (publish) {
    const base = String(lang).split("-")[0].toLowerCase();
    const kwField = `keyword_${base}`;
    if (!t.id) t.id = nextTopicId(topics, site, lang);
    const existsInPool = topics.some((x) => x.id === t.id);
    await updatePool(root, topics, t, { append: !existsInPool, kwField });
    poolInfo = { updated: true, appended: !existsInPool };
  }

  // 5) Review state（review 已在 3.5 读出；weekly 抽审水位可能已被审校层更新）
  const record = {
    site,
    slug: t.slug,
    topic_id: t.id || null,
    title: candidate.title,
    description: candidate.description,
    keyword: t.keyword,
    intent: t.intent || "informational",
    format: format.id,
    status: publish ? "published" : "candidate",
    attempts: attempt,
    words: validation.stats.words,
    glossary_hits: validation.stats.glossary_hits,
    numbers_checked: validation.stats.numbers_checked,
    faq_questions: validation.stats.faq_questions,
    style_score: validation.style?.score ?? null,
    style_warnings: (validation.style?.warnings || []).map((w) => w.code),
    similarity_max: validation.stats.similarity_max ?? null,
    used_fact_ids: candidate.used_fact_ids,
    facts_total: facts.length,
    review: reviewInfo,
    issues: [],
    generated_at: new Date().toISOString(),
    published_path: publish ? path.relative(root, targetPath) : null,
    candidate_path: publish ? null : path.relative(root, targetPath),
  };
  review.updated_at = new Date().toISOString();
  review.articles = [record, ...review.articles.filter((a) => !(a.site === site && a.slug === t.slug))].slice(0, 100);
  await fs.mkdir(path.dirname(reviewPath), { recursive: true });
  await fs.writeFile(reviewPath, JSON.stringify(review, null, 2) + "\n", "utf8");

  let delivery = { delivered: [] };
  if (publish) {
    delivery = await notifyPublished({
      site,
      title: candidate.title,
      keyword: t.keyword,
      url: `https://${siteDomain}/${t.slug}/`,
      evidenceCount: candidate.used_fact_ids.length,
      factsCount: facts.length,
      log: say,
    });
  }

  return {
    ok: true,
    status: record.status,
    site,
    slug: t.slug,
    topic_id: t.id || null,
    title: candidate.title,
    description: candidate.description,
    keyword: t.keyword,
    format: format.id,
    path: path.relative(root, targetPath),
    attempts: attempt,
    published: publish,
    pool: poolInfo,
    stats: validation.stats,
    style: validation.style ? { score: validation.style.score, warnings: validation.style.warnings } : null,
    used_fact_ids: candidate.used_fact_ids,
    facts_total: facts.length,
    review: reviewInfo,
    delivery,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2), ["publish", "json", "help", "refresh-facts"]);
  if (args.help) {
    console.log([
      "用法: node scripts/content_write.mjs --site <id> [--topic auto|<选题id|slug>] [--publish]",
      "      [--title <标题> --keyword <关键词> --slug <slug> [--intent informational|commercial]]",
      "      [--refresh-facts] [--facts-url <官网URL>] [--json]",
      "不传 --publish 时只写候选 content/candidates/<site>/<slug>.md，不进入构建。",
    ].join("\n"));
    return;
  }
  const result = await writeArticle({
    root: DEFAULT_ROOT,
    site: args.site,
    topic: args.topic || "auto",
    slug: args.slug || null,
    title: args.title || null,
    keyword: args.keyword || null,
    intent: args.intent || null,
    cluster: args.cluster || null,
    topicId: args["topic-id"] || null,
    publish: Boolean(args.publish),
    refreshFacts: Boolean(args["refresh-facts"]),
    factsUrl: args["facts-url"] || null,
    json: Boolean(args.json),
    log: args.json ? null : (msg) => console.log(`  · ${msg}`),
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  }
  if (!result.ok) {
    console.error(`[content_write] 校验未通过（已存 ${result.rejected_path}）：`);
    for (const issue of result.issues) console.error(`  - [${issue.code}] ${issue.detail}`);
    process.exit(2);
  }
  if (!args.json) {
    console.log(`[content_write] ${result.published ? "已发布到 drafts" : "已生成候选"}：${result.path}（${result.stats.words} 词，第 ${result.attempts} 次通过，引用事实 ${result.used_fact_ids.length}/${result.facts_total}）`);
    if (result.delivery?.delivered?.length) console.log(`  钉钉推送: ${result.delivery.delivered.join(", ")}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[content_write] 失败：${error?.message || error}`);
    process.exit(1);
  });
}
