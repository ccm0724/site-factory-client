#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
lib_review.py — 分级审校层（免费事实闸 + 按风险送审）

设计（2026-12-20 与用户确认的方案）：
  1) 免费闸（纯规则，零成本）：正文/标题里的每个数字都必须能在事实库
     （content/facts/<site>.yaml）原文找到（千分位/小数写法归一）。
     对齐 scripts/lib/content_evidence.mjs 的 NUMBER_RE / normalizeNumberToken 实现。
  2) 分级送审（星核广场 Gemini，OpenAI 兼容接口）：
     - 触发审：免费闸报了未锚定数字的稿子（必须送审）
     - 门面审：新站点前 N 篇（按 state/publish_state.jsonl 的 PUBLISHED 计数）
     - 周抽审：每周每个发布组随机抽 1 篇做审校 + 回译（确定性选取，周内不重复）
     - REVIEW_MODE=full 全量审 / off 关闭；默认 tiered
  3) 审校结论 fix → 自动用便宜的 DeepSeek 模型修一轮 → 免费闸复核；
     复核仍不过 → 退回 _rejected（同时从 qa_report.passed 移除，全链路拦截）。
  4) 密钥只走环境变量（对齐 scripts/lib/gemini.mjs 的约定），不进仓库。

环境变量：
  REVIEW_MODE                tiered(默认) / full / off
  REVIEW_MODEL               审校模型，默认 gem-3.5-flash（跨模型挑错）
  REVIEW_FIX_MODEL           修复模型，默认 deepseek-v4.1-flash（实测性价比最好）
  REVIEW_BACKTRANSLATE_MODEL 回译模型，默认 deepseek-v4-flash
  REVIEW_KEY_ARTICLES        新站点门面审校篇数阈值，默认 3
  XINGHE_API_KEY / XINGHE_API_BASE / XINGHE_KEY_FILE   星核广场密钥（KEY_FILE 本机调试用）
"""
import os, re, json, time, hashlib, datetime as dt
import urllib.request, urllib.error

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DEFAULT_API_BASE = "https://api.lk888.ai/api"
MIN_WORDS = 550  # 与 03_qa.py 保持一致


# ---------- 配置 ----------
def _load_env_file(base=None):
    env = {}
    path = os.path.join(base or BASE, ".env")
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


def resolve_review_config(env=None):
    env = dict(os.environ if env is None else env)
    for k, v in _load_env_file().items():
        env.setdefault(k, v)  # 进程环境变量优先
    mode = (env.get("REVIEW_MODE") or "tiered").strip().lower()
    if mode not in ("tiered", "full", "off"):
        mode = "tiered"

    api_key = (env.get("XINGHE_API_KEY") or env.get("LK888_API_KEY") or "").strip()
    api_base = (env.get("XINGHE_API_BASE") or "").strip()
    key_file = (env.get("XINGHE_KEY_FILE") or "").strip()
    key_file_error = ""
    if (not api_key or not api_base) and key_file:
        try:
            doc = json.load(open(key_file, encoding="utf-8"))
            api_key = api_key or str(doc.get("api_key") or doc.get("apiKey") or "").strip()
            api_base = api_base or str(doc.get("api_base") or doc.get("apiBase") or "").strip()
        except Exception as exc:
            key_file_error = f"读取 XINGHE_KEY_FILE 失败：{exc}"

    def _int(name, default):
        try:
            return max(0, int(env.get(name, default)))
        except (TypeError, ValueError):
            return default

    return {
        "mode": mode,
        "api_key": api_key,
        "api_base": (api_base or DEFAULT_API_BASE).rstrip("/"),
        "review_model": (env.get("REVIEW_MODEL") or "gem-3.5-flash").strip(),
        "fix_model": (env.get("REVIEW_FIX_MODEL") or "deepseek-v4.1-flash").strip(),
        "backtranslate_model": (env.get("REVIEW_BACKTRANSLATE_MODEL") or "deepseek-v4-flash").strip(),
        "key_articles": _int("REVIEW_KEY_ARTICLES", 3),
        "ok": bool(api_key),
        "key_file_error": key_file_error,
    }


# ---------- 星核广场对话（OpenAI 兼容） ----------
def chat(cfg, model, system, user, max_tokens=8192, temperature=0.2, timeout=300, retries=2):
    """返回正文；失败抛 RuntimeError。空正文（思考吃掉预算）自动加倍重试；429/5xx 退避重试。"""
    if not cfg.get("api_key"):
        raise RuntimeError("缺少 XINGHE_API_KEY")
    url = cfg["api_base"] + "/v1/chat/completions"
    attempt = 0
    last_err = ""
    while attempt <= retries:
        body = json.dumps({
            "model": model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }).encode("utf-8")
        req = urllib.request.Request(url, data=body, headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + cfg["api_key"],
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            msg = (data.get("choices") or [{}])[0].get("message") or {}
            content = (msg.get("content") or "").strip()
            if content:
                return content
            last_err = "模型只输出了思考过程/内容为空"
            max_tokens = min(max_tokens * 2, 16384)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "ignore")[:160]
            last_err = f"HTTP {exc.code}: {detail}"
            if exc.code not in (429,) and not (500 <= exc.code < 600):
                break
        except Exception as exc:
            last_err = f"{type(exc).__name__}: {str(exc)[:160]}"
        attempt += 1
        if attempt <= retries:
            time.sleep(1.5 * attempt)
    raise RuntimeError(f"星核广场调用失败（{model}）：{last_err}")


def parse_json_loose(text):
    """从模型输出里抠 JSON（容忍 ```json 围栏与寒暄）。失败返回 None。"""
    text = (text or "").strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    candidates = [text]
    start, end = text.find("{"), text.rfind("}")
    if 0 <= start < end:
        candidates.append(text[start:end + 1])
    for item in candidates:
        try:
            return json.loads(item)
        except Exception:
            continue
    return None


# ---------- 免费数字闸（对齐 content_evidence.mjs） ----------
NUMBER_RE = re.compile(r"\d+(?:[., \u00a0\u202f]\d+)*")


def strip_markdown_numbering(text):
    text = re.sub(r"^#{1,6}\s*\d+[.)]\s+", lambda m: re.sub(r"\d+[.)]\s+", "", m.group(0)), text, flags=re.M)
    text = re.sub(r"^\s*\d+[.)]\s+", " ", text, flags=re.M)
    text = re.sub(r"^\s*[-*+]\s+", " ", text, flags=re.M)
    return text


def normalize_number_token(raw):
    s = re.sub(r"[\s\u00a0\u202f]", "", raw or "")
    if not s:
        return ""
    has_dot, has_comma = "." in s, "," in s
    if has_dot and has_comma:
        dec = "." if s.rfind(".") > s.rfind(",") else ","
        thou = "," if dec == "." else "."
        s = s.replace(thou, "")
        if dec == ",":
            s = s.replace(",", ".")
    elif has_dot or has_comma:
        sep = "." if has_dot else ","
        parts = s.split(sep)
        if len(parts) > 2:
            s = "".join(parts)
        else:
            a, b = parts[0], parts[1]
            if a and a != "0" and len(a) <= 3 and len(b) == 3:
                s = a + b  # 千分位
            else:
                s = a + "." + b  # 小数
    try:
        n = float(s)
        if n == int(n):
            return str(int(n))
        return repr(n)
    except (ValueError, OverflowError):
        return re.sub(r"^0+(?=\d)", "", s) or "0"


def extract_numbers(text):
    out = set()
    for m in NUMBER_RE.finditer(strip_markdown_numbering(text or "")):
        token = normalize_number_token(m.group(0))
        if token:
            out.add(token)
    return out


def fact_numbers(facts_text):
    return extract_numbers(facts_text or "")


def ungrounded_numbers(analysis_text, fact_nums, max_flags=8):
    """返回未锚定数字列表：[{token, raw, context}]。标题/正文里出现、事实库找不到的数字。"""
    text = analysis_text or ""
    flags, seen = [], set()
    for m in NUMBER_RE.finditer(text):
        raw = m.group(0)
        token = normalize_number_token(raw)
        if not token or token in fact_nums:
            continue
        # 年份（19xx/20xx）不算数据主张
        if re.fullmatch(r"(19|20)\d{2}", raw.strip()):
            continue
        line_start = text.rfind("\n", 0, m.start()) + 1
        before = text[line_start:m.start()]
        after = text[m.end():m.end() + 2]
        # 行首的标题/列表编号不算数据主张：标记在数字前（### 2.）或数字本身是编号（1. / 2)）
        if re.fullmatch(r"\s{0,3}(?:#{1,6}\s*|\d+[.)]\s*|[-*+]\s*)", before) or re.match(r"[.)]\s", after):
            continue
        if token in seen:
            continue
        seen.add(token)
        ctx = re.sub(r"\s+", " ", text[max(0, m.start() - 30):m.end() + 30]).strip()
        flags.append({"token": token, "raw": raw.strip(), "context": ctx})
        if len(flags) >= max_flags:
            break
    return flags


def load_facts_corpus(base, site_id):
    """读取 content/facts/<site>.yaml 的 facts[].text 拼接；文件缺失返回空串。"""
    from lib_yaml import load_yaml
    path = os.path.join(str(base), "content", "facts", f"{site_id}.yaml")
    if not os.path.exists(path):
        return ""
    try:
        doc = load_yaml(path)
    except Exception:
        return ""
    lines = []
    for f in (doc or {}).get("facts", []):
        text = str(f.get("text") or "").strip()
        if text:
            lines.append(text)
    return "\n".join(lines)


# ---------- 送审选择 ----------
def week_key(now=None):
    iso = (now or dt.datetime.now()).isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def published_counts(state_path):
    """从 state/publish_state.jsonl 统计每站点已发布文章数（按 topic_id 去重）。"""
    counts = {}
    if not os.path.exists(state_path):
        return counts
    seen = set()
    for line in open(state_path, encoding="utf-8"):
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("status") != "PUBLISHED":
            continue
        key = (rec.get("site"), rec.get("topic_id"))
        if key in seen:
            continue
        seen.add(key)
        counts[rec.get("site")] = counts.get(rec.get("site"), 0) + 1
    return counts


def select_review(entries, cfg, published, last_weekly_week=None, now=None):
    """决定哪些稿子送 Gemini 审校。entries: [{key, site, number_flags}]（顺序稳定）。
    返回 {key: [reason, ...]}。"""
    mode = cfg.get("mode", "tiered")
    if mode == "off":
        return {}
    if mode == "full":
        return {e["key"]: ["REVIEW_MODE=full 全量审"] for e in entries}
    selected = {}
    for e in entries:
        if e.get("number_flags"):
            selected[e["key"]] = [f"免费闸发现 {e['number_flags']} 个未锚定数字"]
        elif published.get(e["site"], 0) < cfg.get("key_articles", 3):
            selected[e["key"]] = [f"新站点门面文章（该站已发布 {published.get(e['site'], 0)} 篇）"]
    wk = week_key(now)
    if last_weekly_week != wk and entries:
        # 确定性抽 1 篇（同周重跑结果一致）
        pick = max(entries, key=lambda e: hashlib.md5(f"{wk}:{e['key']}".encode()).hexdigest())
        selected.setdefault(pick["key"], []).append(f"本周抽审（{wk}）")
    return selected


# ---------- 审校 / 修复 / 回译 ----------
from lib_langs import get_lang, lang_display, lang_zh


def lang_name(lang):
    if not lang:
        return "目标语言"
    if get_lang(lang):
        return f"{lang_zh(lang)}（{lang_display(lang)}）"
    return lang


REVIEW_SYSTEM = (
    "你是资深的 B2B 工业内容审校，精通{lang}与工业设备行业，熟悉当地工程师和采购的表达习惯。"
    "审校文章时只关注六类问题：1) 术语误用或明显的直译腔；2) 不自然/别扭的表达；"
    "3) 与事实库矛盾的说法；4) 明显的语法错误；5) 明显的模板腔/AI 套话（空泛套话、机械排比、"
    "「不是…而是…」反复出现、每段都是同一节奏、编号小标题堆叠、公式化总结段或推销式 CTA 收尾——"
    "只标记读起来像批量生成模板的地方）；6) 助手/客服口吻残留（如「¡Excelente pregunta!」、"
    "「Espero que esta información te sea útil」「I hope this helps」「As an AI」、"
    "知识截止免责声明、大段加粗/清单堆砌、零宽字符）。不要重写全文，不要吹毛求疵（普通风格偏好不算问题）。"
    '输出严格 JSON（不要解释）：{{"verdict":"pass"或"fix","issues":[{{"severity":"major"或"minor",'
    '"type":"term|fact|unnatural|grammar|template","quote":"原文摘句","suggestion":"修改建议"}}],"summary":"一句话总结"}}。'
    "没有需要修改的就 verdict=pass。"
)


def review_article(cfg, lang, body, facts_corpus, max_tokens=4096):
    """返回 {verdict, issues, summary, raw}；解析失败返回 verdict=error。"""
    system = REVIEW_SYSTEM.format(lang=lang_name(lang))
    user = f"【事实库】\n{facts_corpus or '（无）'}\n\n【文章（{lang_name(lang)}）】\n{body}"
    raw = chat(cfg, cfg["review_model"], system, user, max_tokens=max_tokens, temperature=0.2)
    data = parse_json_loose(raw)
    if not isinstance(data, dict) or data.get("verdict") not in ("pass", "fix"):
        return {"verdict": "error", "issues": [], "summary": "审校输出不是合法 JSON", "raw": raw[:400]}
    data.setdefault("issues", [])
    data.setdefault("summary", "")
    data["raw"] = raw[:400]
    return data


def fix_article(cfg, lang, body, issues, facts_corpus):
    """按审校意见修一轮，返回修复后的正文（markdown）。"""
    lines = []
    for i, issue in enumerate(issues, 1):
        lines.append(f"{i}. [{issue.get('severity', 'minor')}/{issue.get('type', '')}] "
                     f"原句：{issue.get('quote', '')} → 建议：{issue.get('suggestion', '')}")
    system = (f"你是{lang_name(lang)}的 B2B 工业内容编辑。只修复审校列出的问题，其余内容一字不动；"
              "数字与认证只能沿用原稿或事实库，不得新造；保持 markdown 结构与篇幅；修改后的表达自然平实，"
              "不要引入套话、助手口吻、空泛乐观收尾或对话式结尾。"
              "只输出修复后的完整正文（markdown），不要解释、不要代码围栏。")
    user = (f"【事实库】\n{facts_corpus or '（无）'}\n\n【文章】\n{body}\n\n【问题清单】\n" + "\n".join(lines))
    out = chat(cfg, cfg["fix_model"], system, user, max_tokens=8192, temperature=0.2)
    out = re.sub(r"^```(?:markdown)?\s*", "", out.strip())
    out = re.sub(r"\s*```$", "", out)
    return out.strip()


def backtranslate(cfg, lang, body, max_tokens=8192):
    system = "你是专业译者。忠实直译，保留结构，不润色，不评论，只输出译文。"
    user = f"把下面的{lang_name(lang)}文章逐段回译成中文：\n\n{body}"
    return chat(cfg, cfg["backtranslate_model"], system, user, max_tokens=max_tokens, temperature=0.1)
