#!/usr/bin/env node
/**
 * content_write.mjs — 内容工厂第 2 步：基于事实库，让 AI 写出「每条数字/认证都有出处」的文章
 *
 * 流程：
 *   1) 读/建 content/facts/<site>.yaml（事实库）；缺则自动调用 content_facts.mjs 生成
 *   2) 确定选题：--topic auto（先选题池里 available/planned 的；没有就让 LLM 从事实库新提一个）
 *      / --topic <id|slug> / 或直接 --title --keyword --slug
 *   3) 调星核广场的 DeepSeek-V4.1-Flash 生成 {title, description, body_markdown, used_fact_ids}
 *   4) 用 content_evidence.validateArticle 校验（数字/认证锚定、结构、FAQ、术语、站内链接、字数…）；不通过自动让模型修一次
 *   5) 通过后：
 *      - 默认写候选 content/candidates/<site>/<slug>.md
 *      - --publish 写正式稿 content/drafts/<site>/<slug>.md、回写选题池、记录 state/content_review.json、推钉钉
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY（或 XINGHE_API_KEY，优先 DEEPSEEK_API_KEY）/ RADAR_LLM_BASE（默认 https://api.lk888.ai/api/v1）/ RADAR_LLM_MODEL（默认 deepseek-v4.1-flash）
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
      const m = text.match(/^---\n([\s\S]*?)\n---/);
      const fm = {};
      if (m) {
        for (const line of m[1].split("\n")) {
          const mm = line.match(/^(\w+):\s*(.*)$/);
          if (mm) fm[mm[1]] = mm[2].trim().replace(/^["']|["']$/g, "");
        }
      }
      items.push({ slug: fm.slug || name.replace(/\.md$/, ""), title: fm.title || "", keyword: fm.keyword || "" });
    } catch {
      // ignore unreadable draft
    }
  }
  return items;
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
      "从上述事实库出发，提出 1 个全新的文章选题（必须与 existing_articles 不重复、不覆盖同一搜索意图）。",
      "要求：只围绕事实库能支撑的主题（选型、材质对比、运维清洗、安装调试、能耗、膜更换、验收等）；面向目标市场的工程/采购决策者。",
      `keyword：目标语言里买家会真实输入的搜索词（3–7 个词），不要带品牌名；title_native：${lang} 标题，必须原样包含 keyword，且长度 ≤ ${titleBudget} 字符；`,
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

function buildFrontmatter({ site, topicId, lang, title, slug, keyword, intent, date, evidence, description }) {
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
    "word_target: 1100",
    `date: ${date}`,
    "status: evidence-checked",
    `evidence: "${(evidence || []).join(",")}"`,
    `description: "${safe(description)}"`,
    "---",
    "",
  ].join("\n");
}

function articlePrompt({ site, lang, brand, domain, topic, facts, glossaryTerms, links, titleBudget, minGlossary }) {
  const system = [
    "你是资深 B2B 工业 SEO/GEO 内容编辑，为中国制造企业的外贸独立站写稿。",
    "硬约束：文章里的每个数字、规格、认证、年份、业绩、产能、市场都必须来自用户给的 facts 列表；facts 没有的绝不编造。只输出 JSON 对象，不要任何解释。",
  ].join("\n");
  const rules = [
    `语言：用 ${lang} 写作，读者是目标市场的工程师/采购/运维负责人。正文 900–1300 词（英文/西语按空格分词）。`,
    `开头第一段（40–70 词）直接回答标题里的问题，并原样包含目标关键词「${topic.keyword}」。`,
    `结构：至少 4 个 "## " 二级标题（可用问题式）；必须有一个 FAQ 小节，标题必须写成 "## ${uiFor(lang).faq_heading || "FAQ"}"，其下至少 3 个 "### " 问句小标题 + 答案。`,
    `至少包含 1 个 Markdown 表格（| 列 | 列 |）和至少 1 个 "- " 无序列表；正文至少 1 个站内链接，只能从这些地址里选：${links.map((l) => `[文字](${l})`).join("、")}。`,
    '只使用这些 Markdown 语法：## / ### 标题、普通段落、**加粗**、"- " 无序列表、| 表格 |、[文字](/站内链接)。禁止：H1、####、有序列表（1. 2.）、斜体（单个 *）、代码块 ```、HTML 标签、图片、任何外链 http(s)://。',
    "【事实红线】所有数字（含百分比、年份、温度、尺寸、流量、能耗、价格）、认证（ISO/NSF/CE 等）、客户名、案例、业绩、市场数量都必须来自 facts 原文；不能换算、相加、四舍五入或引申新数字；facts 没提的就定性描述，不要补数字。",
    `used_fact_ids 只填你在正文里真正引用过的 fact 编号（如 F001），不要输出不存在的编号；正文里绝对不能出现 F001 这类编号。`,
    `自然使用术语表词汇（至少 ${minGlossary} 个，保持原文拼写）：${glossaryTerms.join("；")}`,
    `title：${lang}，必须原样包含关键词，且长度 ≤ ${titleBudget} 字符（构建会自动追加 " | ${brand}"）；description：${lang}，110–155 字符，含关键词、不是标题的复读。`,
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
  reviewState, env, log,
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
  const system = `你是资深的 B2B 工业内容审校，精通${langName}与工业设备行业。审校文章时只关注：1) 术语误用或明显的直译腔；2) 不自然/别扭的表达；3) 与事实库矛盾的说法；4) 明显的语法错误。不要重写全文，不要吹毛求疵（个人风格偏好不算问题）。输出严格 JSON（不要解释）：{"verdict":"pass"或"fix","issues":[{"severity":"major"或"minor","type":"term|fact|unnatural|grammar","quote":"原文摘句","suggestion":"修改建议"}],"summary":"一句话总结"}。没有需要修改的就 verdict=pass。`;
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
        { role: "system", content: `你是${langName}的 B2B 工业内容编辑。只修复审校列出的问题，其余内容一字不动；数字与认证只能沿用原稿或事实库，不得新造；保持 markdown 结构与篇幅。只输出修复后的完整正文（markdown），不要解释、不要代码围栏。` },
        { role: "user", content: `【事实库】\n${factText || "（无）"}\n\n【文章】\n${candidate.body}\n\n【问题清单】\n${issueLines}` },
      ],
      maxTokens: 8192,
      temperature: 0.2,
    });
    const fixedBody = normalizeBody(stripFences(fixedRaw.content));
    const recheck = validateArticle({
      title: candidate.title, description: candidate.description, body: fixedBody,
      facts, keyword, lang, brand, glossaryTerms, minGlossary, maxTitleLen: titleBudget,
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

  const resolved = await resolveTopic({
    root, site, lang, config, topics, args: { topic, slug, title, keyword, intent, cluster, "topic-id": topicId }, factsDoc, existing,
  });
  const t = resolved.topic;
  t.title_native = cleanLine(t.title_native || t.title || title);
  t.keyword = topicKeyword(t, lang);
  if (!t.slug) t.slug = slugify(t.title_native) || `post-${Date.now().toString(36)}`;
  if (existing.some((e) => e.slug === t.slug)) throw new Error(`slug 已存在：${t.slug}`);
  say(`选题：${t.id || "(临时)"} · ${t.slug} · 关键词「${t.keyword}」`);

  // 3) Generate + validate (up to 2 attempts)
  const messages = articlePrompt({ site, lang, brand, domain: siteDomain, topic: t, facts, glossaryTerms, links, titleBudget, minGlossary: minGlossary + 1 });
  let attempt = 0;
  let candidate = null;
  let validation = null;
  const maxAttempts = 2;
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
    });
    candidate = { title: titleText, description: descText, body: bodyText, used_fact_ids: usedIds };
    if (validation.ok) break;
    say(`校验未通过（${validation.issues.length} 项）：${validation.issues.map((i) => i.code).join(", ")}`);
    if (attempt < maxAttempts) {
      messages.push({ role: "assistant", content: JSON.stringify(draft) });
      messages.push({
        role: "user",
        content: `上一版校验未通过，请输出修复后的完整 JSON（同样的 schema，不要解释）：\n${validation.issues.map((i, n) => `${n + 1}. [${i.code}] ${i.detail}`).join("\n")}\n注意：只能删改不合规的内容，数字只能来自 facts；不要引入新数字/认证；保持标题含关键词且 ≤ ${titleBudget} 字符。`,
      });
    }
  }

  if (!validation?.ok) {
    // Persist rejected candidate for inspection (not built)
    const candDir = path.join(root, "content", "candidates", site);
    await fs.mkdir(candDir, { recursive: true });
    const rejectedPath = path.join(candDir, `${t.slug}.draft.md`);
    if (candidate?.body) await fs.writeFile(rejectedPath, `${buildFrontmatter({ site, topicId: t.id, lang, title: candidate.title, slug: t.slug, keyword: t.keyword, intent: t.intent, date: todayIso(), evidence: candidate.used_fact_ids, description: candidate.description })}\n${candidate.body}\n`, "utf8");
    return {
      ok: false,
      status: "rejected",
      site,
      slug: t.slug,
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
        reviewState: review, env: process.env, log: say,
      })
    : { selected: false, reasons: [], mode: String(process.env.REVIEW_MODE || "tiered").trim().toLowerCase(), skipped: "候选稿不送审（--publish 时才审校）" };

  // 4) Persist
  const date = todayIso();
  const frontmatter = buildFrontmatter({ site, topicId: t.id, lang, title: candidate.title, slug: t.slug, keyword: t.keyword, intent: t.intent, date, evidence: candidate.used_fact_ids, description: candidate.description });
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
    status: publish ? "published" : "candidate",
    attempts: attempt,
    words: validation.stats.words,
    glossary_hits: validation.stats.glossary_hits,
    numbers_checked: validation.stats.numbers_checked,
    faq_questions: validation.stats.faq_questions,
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
    path: path.relative(root, targetPath),
    attempts: attempt,
    published: publish,
    pool: poolInfo,
    stats: validation.stats,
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
