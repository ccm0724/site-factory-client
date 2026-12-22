#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
01_topic.py — 选题引擎（模拟 AI 选题 + 搜索意图分类）

职责：
1. 读选题池 content/topics/pool.yaml，挑出各站 status=available 的选题
2. 按各站每周产出配额（posts_per_week）排期，写入 state/schedule.json
3. 排期时按站错峰（模拟反 footprint 的发布窗口）

正式版差异：选题由 LLM 按关键词工具（GSC/keyword planner）输入生成，本模拟版用预置池。
"""
import json, os, sys, datetime as dt

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml   # 极简 yaml 读取（见 pipelines/lib_yaml.py）

def main():
    cfg = load_yaml(os.path.join(BASE, "sites.config.yaml"))
    pool = load_yaml(os.path.join(BASE, "content", "topics", "pool.yaml"))

    # 简单 YAML 读取器返回 dict；pool 是列表 → 兼容处理
    topics = pool if isinstance(pool, list) else pool.get("topics", [])
    state_dir = os.path.join(BASE, "state")
    os.makedirs(state_dir, exist_ok=True)

    today = dt.date.today()
    schedule = []
    per_week = cfg.get("defaults", {}).get("posts_per_week", 2)

    # 按站分组排期：每站每周 per_week 篇（available 优先，planned 兜底——重跑幂等）
    by_site = {}
    for t in topics:
        if t.get("status") in ("available", "planned"):
            by_site.setdefault(t["site"], []).append(t)

    # 排期表：D0 = 今天（模拟上线日）
    day_slots = [0, 3]  # 本周：今天、+3天
    plan = {}
    for site_id, items in by_site.items():
        site_cfg = next(s for s in cfg["sites"] if s["id"] == site_id)
        for i, t in enumerate(items[:per_week]):
            d = today + dt.timedelta(days=day_slots[i % len(day_slots)])
            hh, mm = site_cfg.get("publish_window", "09:00-11:00").split("-")[0].split(":")
            when = dt.datetime(d.year, d.month, d.day, int(hh), int(mm))
            plan.setdefault(site_id, []).append({
                "topic_id": t["id"],
                "title_native": t.get("title_native", ""),
                "run_at": when.isoformat(timespec="minutes"),
                "window": site_cfg.get("publish_window", ""),
            })

    out = {
        "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
        "mode": "SIMULATED-LAUNCH",
        "week_plan": plan,
    }
    with open(os.path.join(state_dir, "schedule.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    # 排期即落 planned 状态（回写选题池）
    planned_ids = {it["topic_id"] for items in plan.values() for it in items}
    lines = ["# 选题池 — 由 01_topic.py 消费与补充（自动回写，勿手改 status）", ""]
    for t in topics:
        st = "planned" if t["id"] in planned_ids and t.get("status") == "available" else t.get("status", "available")
        lines.append(f"- id: {t['id']}")
        for k in ("site", "slug", "cluster", "intent"):
            lines.append(f"  {k}: {t.get(k, '')}")
        lines.append(f"  title_zh: \"{t.get('title_zh', '')}\"")
        lines.append(f"  title_native: \"{t.get('title_native', '')}\"")
        kw_keys = [k for k in t.keys() if str(k).startswith("keyword_") and t.get(k)]
        if not kw_keys and t.get("keyword"):
            kw_keys = ["keyword"]
        for k in sorted(kw_keys):
            lines.append(f"  {k}: \"{t[k]}\"")
        lines.append(f"  status: {st}")
        lines.append("")
    open(os.path.join(BASE, "content", "topics", "pool.yaml"), "w", encoding="utf-8").write("\n".join(lines))

    # 控制台摘要（写入日志文件，防 stdout 吞字）
    lines = ["[01_topic] 选题排期完成："]
    for site_id, items in plan.items():
        lines.append(f"  {site_id}: {len(items)} 篇")
        for it in items:
            lines.append(f"    - {it['run_at']}  {it['title_native'][:46]}")
    with open(os.path.join(state_dir, "pipeline.log"), "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines))

if __name__ == "__main__":
    main()
