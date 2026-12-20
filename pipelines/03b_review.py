#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
03b_review.py — 分级审校层（在 03_qa 之后、04_build 之前）

三层闸门：
  1) 免费事实闸（纯规则，零成本）：每篇 QA 通过稿的标题/正文数字必须能在
     content/facts/<site>.yaml 里找到（写法归一）。有未锚定数字 → 触发送审。
  2) 分级送审（星核广场 Gemini，默认 gem-3.5-flash）：
     触发审 + 新站点前 N 篇门面审 + 每周确定性抽 1 篇（含回译存档）。
     REVIEW_MODE=full 全量 / off 关闭；未配置 XINGHE_API_KEY 时跳过审校但免费闸照跑。
  3) 审校 verdict=fix → 自动用便宜模型修一轮 → 免费闸复核；
     复核不过 → 退回 content/drafts/<site>/_rejected/ 并从 qa_report.passed 移除
     （04_build/06_publish 都以 qa_report.passed 为准，全链路拦截）。

产物：state/review_report.json（本次结果）+ state/review_state.json（周抽审水位/历史）。
密钥只走环境变量（XINGHE_API_KEY / XINGHE_KEY_FILE），不进仓库。
"""
import os, re, sys, json, shutil, datetime as dt

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml
import lib_review as lr


def main(base=None):
    base = os.path.abspath(base) if base else BASE
    state_dir = os.path.join(base, "state")
    log = ["[03b_review] 分级审校层："]

    cfg = load_yaml(os.path.join(base, "sites.config.yaml"))
    lang_map = {s.get("id"): s.get("lang", "") for s in (cfg.get("sites") or [])}
    rcfg = lr.resolve_review_config()

    qa_path = os.path.join(state_dir, "qa_report.json")
    qa = {"passed": [], "rejected": [], "articles": []}
    if os.path.exists(qa_path):
        try:
            qa = json.load(open(qa_path, encoding="utf-8"))
        except Exception:
            qa = {"passed": [], "rejected": [], "articles": []}
    meta = {(a.get("site"), a.get("file")): a for a in qa.get("articles", [])}

    # ---- 免费事实闸（全量检查，零成本） ----
    entries = []
    corpus_cache = {}
    for site, fn in qa.get("passed", []):
        path = os.path.join(base, "content", "drafts", site, fn)
        if not os.path.isfile(path):
            continue
        text = open(path, encoding="utf-8").read()
        fm = _frontmatter(text)
        body = _body(text)
        if site not in corpus_cache:
            corpus_cache[site] = lr.load_facts_corpus(base, site)
        corpus = corpus_cache[site]
        flags = lr.ungrounded_numbers(f"{fm.get('title', '')}\n{body}", lr.fact_numbers(corpus))
        entries.append({
            "key": f"{site}/{fn}", "site": site, "file": fn, "fm": fm, "body": body,
            "lang": fm.get("lang") or lang_map.get(site, ""),
            "number_flags": flags, "corpus": corpus,
            "words": len(body.split()),
        })
        if flags:
            log.append(f"  ⚠ {site}/{fn}：{len(flags)} 个未锚定数字（{', '.join(f['raw'] for f in flags[:4])}…）")

    published = lr.published_counts(os.path.join(state_dir, "publish_state.jsonl"))
    review_state_path = os.path.join(state_dir, "review_state.json")
    review_state = _read_json(review_state_path, {"version": 1, "history": []})
    selected = lr.select_review(entries, rcfg, published,
                                last_weekly_week=review_state.get("last_weekly_week"))
    wk = lr.week_key()

    report = {
        "mode": rcfg["mode"],
        "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
        "config": {
            "review_model": rcfg["review_model"], "fix_model": rcfg["fix_model"],
            "backtranslate_model": rcfg["backtranslate_model"],
            "key_articles": rcfg["key_articles"], "key_configured": rcfg["ok"],
        },
        "published_counts": published,
        "week": wk,
        "checked": [{"key": e["key"], "words": e["words"], "number_flags": e["number_flags"]} for e in entries],
        "reviewed": [], "fixed": [], "blocked": [], "errors": [],
        "weekly_sample": None, "backtranslation": None, "skipped_no_key": [],
    }

    if rcfg["mode"] == "off":
        log.append("  REVIEW_MODE=off：审校层关闭（免费数字闸照常运行并记录）")
    elif not rcfg["ok"]:
        if selected:
            report["skipped_no_key"] = sorted(selected)
            log.append(f"  未配置 XINGHE_API_KEY：审校跳过（不影响发布）；{len(selected)} 篇本应送审，建议人工过目")
    else:
        for key, reasons in sorted(selected.items()):
            e = next(x for x in entries if x["key"] == key)
            site, fn, lang = e["site"], e["file"], e["lang"]
            log.append(f"  → 送审 {key}（{'；'.join(reasons)}）")
            try:
                verdict = lr.review_article(rcfg, lang, e["body"], e["corpus"])
            except Exception as exc:
                report["errors"].append({"key": key, "stage": "review", "error": str(exc)[:300]})
                log.append(f"    ✗ 审校调用失败（保留原稿）：{str(exc)[:120]}")
                continue
            entry = {"key": key, "reasons": reasons, "verdict": verdict["verdict"],
                     "summary": verdict.get("summary", ""), "model": rcfg["review_model"]}
            if verdict["verdict"] == "pass":
                report["reviewed"].append(entry)
                log.append(f"    ✓ 审校通过：{verdict.get('summary', '')[:80]}")
            else:
                try:
                    fixed = lr.fix_article(rcfg, lang, e["body"], verdict["issues"], e["corpus"])
                except Exception as exc:
                    report["errors"].append({"key": key, "stage": "fix", "error": str(exc)[:300]})
                    log.append(f"    ✗ 自动修复调用失败（保留原稿）：{str(exc)[:120]}")
                    report["reviewed"].append({**entry, "note": "fix 调用失败，保留原稿"})
                    continue
                reflags = lr.ungrounded_numbers(fixed, lr.fact_numbers(e["corpus"]))
                if fixed and len(fixed.split()) >= lr.MIN_WORDS and not reflags:
                    _write_back(os.path.join(base, "content", "drafts", site, fn), fixed)
                    report["fixed"].append({**entry, "model": rcfg["fix_model"]})
                    log.append(f"    ✓ 审校提出 {len(verdict['issues'])} 个问题，自动修复并复核通过，已回写稿件")
                else:
                    _reject(base, site, fn, f"审校未通过（自动修复后仍有问题："
                            f"{len(reflags)} 个未锚定数字 / 字数 {len(fixed.split())}）")
                    report["blocked"].append({**entry, "issues": verdict["issues"]})
                    log.append(f"    ✗ 自动修复后仍未过免费闸 → 已退回 _rejected 并从构建清单移除")
            if "本周抽审" in "；".join(reasons):
                report["weekly_sample"] = {**entry, "key": key}
                try:
                    zh = lr.backtranslate(rcfg, lang, e["body"])
                    report["backtranslation"] = {"key": key, "lang": lang, "zh": zh[:6000]}
                    log.append(f"    ↳ 已回译存档（供人工比对，{len(zh)} 字）")
                except Exception as exc:
                    report["errors"].append({"key": key, "stage": "backtranslate", "error": str(exc)[:300]})

    # ---- 周抽审水位：只有真正完成了本周抽审才推进 ----
    if report["weekly_sample"]:
        review_state["last_weekly_week"] = wk
    history = review_state.setdefault("history", [])
    history.append({
        "generated_at": report["generated_at"], "mode": report["mode"], "week": wk,
        "checked": len(entries), "selected": len(selected),
        "reviewed": len(report["reviewed"]), "fixed": len(report["fixed"]),
        "blocked": len(report["blocked"]),
        "flagged": sum(1 for c in report["checked"] if c["number_flags"]),
    })
    review_state["history"] = history[-50:]
    _write_json(review_state_path, review_state)

    _write_json(os.path.join(state_dir, "review_report.json"), report)
    log.append(f"  汇总：检查 {len(entries)} 篇；送审 {len(selected)}；通过 {len(report['reviewed'])}；"
               f"修复 {len(report['fixed'])}；拦截 {len(report['blocked'])}")
    with open(os.path.join(state_dir, "pipeline.log"), "a", encoding="utf-8") as f:
        f.write("\n".join(log) + "\n")
    print("\n".join(log))


def _write_back(path, new_body):
    text = open(path, encoding="utf-8").read()
    m = re.match(r"^---\n.*?\n---\n", text, re.S)
    head = m.group(0) if m else ""
    open(path, "w", encoding="utf-8").write(head + new_body.rstrip() + "\n")  # frontmatter 保持原样


def _reject(base, site, fn, reason):
    qa_path = os.path.join(str(base), "state", "qa_report.json")
    try:
        qa = json.load(open(qa_path, encoding="utf-8"))
    except Exception:
        qa = {"passed": [], "rejected": [], "articles": []}
    qa["passed"] = [x for x in qa.get("passed", []) if not (x[0] == site and x[1] == fn)]
    qa.setdefault("rejected", []).append({"site": site, "file": fn, "issues": [reason]})
    _write_json(qa_path, qa)
    src = os.path.join(str(base), "content", "drafts", site, fn)
    if os.path.isfile(src):
        rej = os.path.join(str(base), "content", "drafts", site, "_rejected")
        os.makedirs(rej, exist_ok=True)
        shutil.move(src, os.path.join(rej, fn))


def _frontmatter(text):
    m = re.match(r"^---\n(.*?)\n---", text, re.S)
    d = {}
    if m:
        for line in m.group(1).splitlines():
            mm = re.match(r"^([\w-]+):\s*(.*)$", line)
            if mm:
                d[mm.group(1)] = mm.group(2).strip().strip('"').strip("'")
    return d


def _body(text):
    m = re.search(r"^---\n.*?\n---\n(.*)$", text, re.S)
    return m.group(1) if m else text


def _read_json(path, fallback):
    try:
        return json.load(open(path, encoding="utf-8"))
    except Exception:
        return fallback


def _write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")


if __name__ == "__main__":
    main()
