#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
02_draft.py — AI 初稿生成（模拟版的"内容引擎"接口）

职责：
1. 读 state/schedule.json 里今天的排期
2. 对每条选题，产出符合 frontmatter 规范的初稿文件（content/drafts/<site>/<slug>.md）
3. 初稿正文 = 调用 LLM 的产物。模拟版：检查 content/i18n/<site>/<slug>.md 是否已有人工/AI 预置稿，
   有则采用（模拟"AI 已生成"），无则本脚本用结构化骨架生成占位框架并标记 needs_llm=true

正式版差异：接 DeepSeek/OpenAI API（llmcfg 同款链路），按选题簇 + 站点语种生成 900-1400 词初稿。
"""
import json, os, sys, datetime as dt

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml

def main():
    state_dir = os.path.join(BASE, "state")
    log = ["[02_draft] 初稿生成："]

    sched = json.load(open(os.path.join(state_dir, "schedule.json"), encoding="utf-8"))
    pool = load_yaml(os.path.join(BASE, "content", "topics", "pool.yaml"))
    cfg = load_yaml(os.path.join(BASE, "sites.config.yaml"))
    topics = pool if isinstance(pool, list) else pool.get("topics", [])
    tmap = {t["id"]: t for t in topics}

    made, skipped = [], []
    sites_cfg = {s["id"]: s for s in cfg.get("sites", [])}
    for site_id, items in sched["week_plan"].items():
        lang = sites_cfg.get(site_id, {}).get("lang", "")
        for it in items:
            t = tmap.get(it["topic_id"], {})
            slug = t.get("slug") or (it["topic_id"] + "-post")
            draft_dir = os.path.join(BASE, "content", "drafts", site_id)
            os.makedirs(draft_dir, exist_ok=True)
            out_path = os.path.join(draft_dir, slug + ".md")

            # 已有预置 i18n 稿（模拟 LLM 产物）→ 直接采用
            preset = os.path.join(BASE, "content", "i18n", site_id, slug + ".md")
            if os.path.exists(preset):
                body = open(preset, encoding="utf-8").read()
                open(out_path, "w", encoding="utf-8").write(body)
                made.append((site_id, slug, "from-preset(llm)"))
                t["status"] = "drafted"
                continue

            # 无预置稿 → 走三模型翻译链（A 出稿；B/C 未配置自动降级）
            # 输入：选题的 title_zh + 主题簇大纲（正式版由 01 生成的中文大纲）
            from translate_chain import translate_chain, append_ledger
            zh_brief = (f"# {t.get('title_zh', t.get('title_native', slug))}\n\n"
                        f"主题簇：{t.get('cluster', '')}\n搜索意图：{t.get('intent', '')}\n目标关键词：{t.get('keyword_es') or t.get('keyword_vi', '')}\n\n"
                        "请按 B2B 工业内容标准写一篇 900-1200 词的 SEO 文章（markdown，含 h2/h3、列表、常见问题），"
                        "面向该语种目标市场的工程师/采购决策者，包含技术参数、选型建议与询盘引导。")
            led = translate_chain(zh_brief, lang, purpose=f"post:{slug}")
            append_ledger(led)
            if led.get("ok"):
                fm = f"""---
site: {site_id}
topic_id: {it['topic_id']}
lang: {lang}
title: "{(t.get('title_native') or '').replace(chr(34), chr(39))}"
slug: {slug}
keyword: "{(t.get('keyword_es') or t.get('keyword_vi') or '').replace(chr(34), chr(39))}"
intent: {t.get('intent', 'informational')}
word_target: 1100
chain_mode: {led.get('mode', '')}
status: chain-draft
---

{led['final']}
"""
                open(out_path, "w", encoding="utf-8").write(fm)
                made.append((site_id, slug, f"chain[{led.get('mode','')}]"))
                t["status"] = "drafted"
            else:
                made.append((site_id, slug, f"chain-failed({led.get('stage')})"))

    # 回写选题池状态
    _rewrite_pool(os.path.join(BASE, "content", "topics", "pool.yaml"), topics)
    for site_id, slug, kind in made:
        log.append(f"  {site_id}: {slug} [{kind}]")
    with open(os.path.join(state_dir, "pipeline.log"), "a", encoding="utf-8") as f:
        f.write("\n".join(log) + "\n")
    print("\n".join(log))

def _slugify(s):
    import re
    s = re.sub(r"[^a-z0-9\s\-]", "", (s or "").lower())
    return re.sub(r"[\s\-]+", "-").strip("-") or "post" if s else "post"

def _rewrite_pool(path, topics):
    # 用原始字段重写（保持手工可读格式）
    lines = ["# 选题池 — 由 01_topic.py 消费与补充（自动回写，勿手改 status）", ""]
    for t in topics:
        lines.append(f"- id: {t['id']}")
        for k in ("site", "slug", "cluster", "intent"):
            v = t.get(k, "")
            lines.append(f"  {k}: {v}")
        lines.append(f"  title_zh: \"{t.get('title_zh','')}\"")
        lines.append(f"  title_native: \"{t.get('title_native','')}\"")
        if t.get("keyword_es"):
            lines.append(f"  keyword_es: \"{t['keyword_es']}\"")
        if t.get("keyword_vi"):
            lines.append(f"  keyword_vi: \"{t['keyword_vi']}\"")
        lines.append(f"  status: {t.get('status','available')}")
        lines.append("")
    open(path, "w", encoding="utf-8").write("\n".join(lines))

if __name__ == "__main__":
    main()
