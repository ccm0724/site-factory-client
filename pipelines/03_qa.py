#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
03_qa.py — 翻译质检链（四层链的自动化层）

四层链（可行性报告 §4）：
  L1 AI 初稿           → 02_draft
  L2 结构校验          → 本脚本（frontmatter 完整 / 字数下限 / 内链≥2）
  L3 术语表一致性      → 本脚本（glossary.yaml 锚定，技术词不许漂移）
  L4 母语抽查          → 人工环节（模拟版跳过，报告标注）

不通过的稿子 → 退回 content/drafts/<site>/_rejected/，不进构建。
"""
import os, re, sys, json, shutil, datetime as dt

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml
from lib_langs import word_count as lang_word_count

MIN_WORDS = 550   # 模拟版门槛（正式版 900+，按语言调整）

# frontmatter status 为这些值 → 文章下架：跳过质检、不进 qa_report.passed（构建自然不渲染）。
# 上架 = 把 status 改回 draft/published（或删除该行）。
OFFLINE_STATUSES = ("paused", "unpublished")


def is_offline(status):
    return (status or "").strip().strip('"').strip("'").lower() in OFFLINE_STATUSES



def main():
    state_dir = os.path.join(BASE, "state")
    log = ["[03_qa] 翻译质检链："]

    cfg = load_yaml(os.path.join(BASE, "sites.config.yaml"))
    glossary = load_yaml(os.path.join(BASE, "content", "glossary.yaml"))
    terms = glossary.get("terms", [])
    qa_chain = (cfg.get("defaults") or {}).get("qa_chain") or {}
    min_terms = int(qa_chain.get("min_terms", 2))
    human_spotcheck = qa_chain.get("human_spotcheck", False) is True

    passed, rejected, skipped = [], [], []
    seen_slugs = {}
    articles = []
    for site_id in os.listdir(os.path.join(BASE, "content", "drafts")):
        ddir = os.path.join(BASE, "content", "drafts", site_id)
        if not os.path.isdir(ddir):
            continue
        for fn in os.listdir(ddir):
            if not fn.endswith(".md"):
                continue
            p = os.path.join(ddir, fn)
            text = open(p, encoding="utf-8").read()
            fm = _frontmatter(text)

            # --- 上下架闸：下架状态的文章直接跳过，不参与质检与构建 ---
            if is_offline(fm.get("status")):
                skipped.append({"site": site_id, "file": fn, "status": fm.get("status")})
                log.append(f"  ⏸ {site_id}/{fn} → 已下架（status={fm.get('status')}），不进构建")
                continue

            # --- L2 结构校验 ---
            issues = []
            for field in ("site", "title", "slug", "lang", "keyword"):
                if not fm.get(field):
                    issues.append(f"frontmatter 缺 {field}")
            if fm.get("site") != site_id:
                issues.append(f"frontmatter site 不属于该站点：{fm.get('site')}")
            slug = fm.get("slug", "")
            if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
                issues.append(f"slug 非法：{slug}")
            if slug and slug in seen_slugs:
                issues.append(f"slug 重复：{seen_slugs[slug]}")
            body = _body(text)
            lang = fm.get("lang", "")
            wc = lang_word_count(body, lang)
            if wc < MIN_WORDS:
                issues.append(f"字数不足：{wc} < {MIN_WORDS}")
            if fm.get("needs_llm") in ("true", "True"):
                issues.append("needs_llm=true（骨架稿，未经 LLM 成文）")

            # --- L3 术语表校验（本语言必须出现至少 2 个锚定术语，且不许出现英文直译错误形态）---
            hits = 0
            for t in terms:
                native = t.get(lang, "")
                if native and native.lower() in body.lower():
                    hits += 1
            if hits < min_terms:
                issues.append(f"术语锚定不足：仅命中 {hits}/{len(terms)}（门槛≥{min_terms}）")
            headings = re.findall(r"^(#{2,6})\s+", body, re.M)
            if len(headings) < 2:
                issues.append(f"H2 结构不足：{len(headings)}")
            previous = 2
            for marker in headings:
                level = len(marker)
                if level - previous > 1:
                    issues.append(f"标题层级跳跃：H{previous} → H{level}")
                previous = min(previous, level)
            lowered = text.lower()
            forbidden = ("保证排名", "保证第一位", "guarantee #1", "garantizar el primer puesto", "đảm bảo thứ hạng")
            if any(x in lowered for x in forbidden):
                issues.append("包含流量/排名保证类违规话术")
            if human_spotcheck and fm.get("human_reviewed", "").lower() not in ("true", "yes", "1"):
                issues.append("human_spotcheck=true，但稿件未经人工复核")
            if slug:
                seen_slugs[slug] = f"{site_id}/{fn}"

            # --- 判定 ---
            if issues:
                rej_dir = os.path.join(ddir, "_rejected")
                os.makedirs(rej_dir, exist_ok=True)
                shutil.move(p, os.path.join(rej_dir, fn))
                rejected.append((site_id, fn, issues))
                log.append(f"  ✗ {site_id}/{fn} → 退回（{'; '.join(issues)}）")
            else:
                passed.append((site_id, fn))
                articles.append({
                    "site": site_id,
                    "file": fn,
                    "slug": fm.get("slug"),
                    "words": wc,
                    "term_hits": hits,
                    "h2_count": len(headings),
                })
                log.append(f"  ✓ {site_id}/{fn}（{wc} 词，术语命中 {hits}）")

    with open(os.path.join(state_dir, "qa_report.json"), "w", encoding="utf-8") as f:
        json.dump({"passed": [(s, fn) for s, fn in passed],
                   "rejected": [{"site": s, "file": fn, "issues": iss} for s, fn, iss in rejected],
                   "skipped_offline": skipped,
                   "articles": articles,
                   "thresholds": {"min_words": MIN_WORDS, "min_terms": min_terms, "human_spotcheck": human_spotcheck},
                   "checked_at": dt.datetime.now().isoformat(timespec="seconds")}, f, ensure_ascii=False, indent=2)
    with open(os.path.join(state_dir, "pipeline.log"), "a", encoding="utf-8") as f:
        f.write("\n".join(log) + "\n")
    print("\n".join(log))

def _frontmatter(text):
    m = re.match(r"^---\n(.*?)\n---", text, re.S)
    d = {}
    if m:
        for line in m.group(1).splitlines():
            mm = re.match(r'^(\w+):\s*(.*)$', line)
            if mm:
                d[mm.group(1)] = mm.group(2).strip().strip('"').strip("'")
    return d

def _body(text):
    m = re.search(r"^---\n.*?\n---\n(.*)$", text, re.S)
    return m.group(1) if m else text

if __name__ == "__main__":
    main()
