#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Submit genuinely new or changed indexable URLs to IndexNow, or report an explicit dry run.

IndexNow 决定 Bing / Yandex / Naver / Seznam 等引擎多快发现新页面。旧实现只提交发布计划里
状态为 PUBLISHED 的文章路由，产品页 / 工具页 / 信任页 / 归档页以及任何内容更新都不会提交，
日常站点（计划为空或当天无新文章）等于完全没提交。现在改为按构建产物逐页比对指纹：
  · 首次运行：提交全站所有可收录（非 noindex）URL；
  · 之后每次：只提交新增或内容发生变化的 URL；
  · noindex 页面（未核验信任页、占位保护页）永不提交。
提交成功后才把本次指纹写入 state/indexnow_state.json，失败/被拒的 URL 下次自动重试。
"""
from pathlib import Path
import datetime as dt
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"
ENDPOINT = "https://api.indexnow.org/indexnow"
STATE_FILE = "indexnow_state.json"
SKIP_ROUTES = {"/404", "/404.html"}


def main():
    live = "--live" in sys.argv
    log = [f"[07_indexnow] {'LIVE' if live else 'dry-run'}:"]
    report = {"mode": "LIVE" if live else "DRY-RUN", "generated_at": now(), "submissions": []}
    plan = json.loads((STATE / "publish_plan.json").read_text(encoding="utf-8"))
    by_site = {}
    for item in plan:
        if item.get("route") and item.get("status") == "PUBLISHED":
            by_site.setdefault(item["site"], []).append(item)

    cfg = load_config()
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_sites import ConfigError, plan_groups, public_path, site_url
    try:
        groups = plan_groups(cfg.get("sites") or [])
    except ConfigError as exc:
        raise SystemExit(f"IndexNow blocked: invalid site config: {exc}")
    build = read_json("build_report.json") or {}
    routes_by_site = build.get("routes") or {}
    state = load_state()

    for group in groups:
        gid = group["id"]
        group_dir = BASE / "dist" / gid
        if not group_dir.is_dir():
            continue
        domain = group["domain"]
        key_env = "INDEXNOW_KEY_" + gid.upper().replace("-", "_")
        # Per-group key (multi-site / multi-language mode) wins;
        # single-site client repos use INDEXNOW_KEY.
        key = (os.environ.get(key_env) or os.environ.get("INDEXNOW_KEY") or "").strip()
        member_ids = [site["id"] for site in group["sites"]]

        current = {}
        for site in group["sites"]:
            site_routes = routes_by_site.get(site["id"]) or {}
            for route, meta in site_routes.items():
                if route in SKIP_ROUTES:
                    continue
                path = route_path(group_dir, site, route, public_path)
                if path is None:
                    continue
                html = read_html(path)
                if html is None or is_noindex(html):
                    continue
                url = site_url(site, route)
                if url not in current:
                    current[url] = fingerprint(html, (meta or {}).get("lastmod"))
        # Fallback: no route manifest (older builds) -> use published plan records.
        if not current and not routes_by_site:
            for site in group["sites"]:
                for item in by_site.get(site["id"], []):
                    url = item.get("public_url") or site_url(site, item["route"])
                    fp = f"{item.get('published_at') or ''}:{item.get('slug') or ''}"
                    current.setdefault(url, fp)

        previous = (state.get("groups") or {}).get(gid) or {}
        urls = [url for url, fp in current.items() if previous.get(url) != fp]

        if not key:
            submission = {
                "site": gid,
                "sites": member_ids,
                "engine": "indexnow",
                "key_configured": False,
                "urls": urls,
                "tracked_urls": len(current),
                "status": "BLOCKED_KEY_MISSING",
            }
        elif not urls:
            submission = {
                "site": gid,
                "sites": member_ids,
                "engine": "indexnow",
                "key_configured": True,
                "urls": [],
                "tracked_urls": len(current),
                "status": "SKIPPED_NO_NEW_URLS",
            }
        else:
            # IndexNow requires the key file at the host root, i.e. the group dir.
            key_file = group_dir / f"{key}.txt"
            if not key_file.is_file() or key_file.read_text(encoding="utf-8").strip() != key:
                submission = {
                    "site": gid,
                    "sites": member_ids,
                    "engine": "indexnow",
                    "key_configured": True,
                    "urls": urls,
                    "tracked_urls": len(current),
                    "key_file": key_file.name,
                    "status": "BLOCKED_KEY_FILE_NOT_DEPLOYED",
                }
            elif not live:
                submission = {
                    "site": gid,
                    "sites": member_ids,
                    "engine": "indexnow",
                    "key_configured": True,
                    "urls": urls,
                    "tracked_urls": len(current),
                    "key_file": key_file.name,
                    "endpoint": ENDPOINT,
                    "status": "DRY-RUN",
                }
            else:
                submission = submit(gid, domain, key, urls)
                submission["sites"] = member_ids
                submission["tracked_urls"] = len(current)
                if submission.get("status") == "SUBMITTED":
                    state.setdefault("groups", {})[gid] = current

        report["submissions"].append(submission)
        log.append(f"  {gid}: {len(urls)} new/changed URL(s) of {len(current)} indexable → {submission['status']}")

    if live and (state.get("groups") or (STATE / STATE_FILE).is_file()):
        save_state(state)
    (STATE / "indexnow_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (STATE / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))
    blocking = [x for x in report["submissions"] if x["status"].startswith("BLOCKED_")]
    if live and blocking:
        raise SystemExit(1)


def route_path(group_dir, site, route, public_path):
    """Map a site route to its built HTML file under the deploy group root."""
    public = public_path(site, route)
    rel = public.strip("/")
    if rel:
        path = group_dir / rel / "index.html"
    else:
        path = group_dir / "index.html"
    return path if path.is_file() else None


def read_html(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    except OSError:
        return None


def is_noindex(html):
    head = html.split("</head>", 1)[0] if "</head>" in html else html
    return bool(re.search(r"<meta[^>]+robots[^>]+noindex", head, re.I))


def fingerprint(html, lastmod=None):
    digest = hashlib.sha256(html.encode("utf-8")).hexdigest()[:16]
    return f"{lastmod or ''}:{digest}"


def load_state():
    data = read_json(STATE_FILE)
    if isinstance(data, dict) and isinstance(data.get("groups"), dict):
        return data
    return {"version": 1, "groups": {}}


def save_state(state):
    state["version"] = 1
    state["updated_at"] = now()
    (STATE / STATE_FILE).write_text(
        json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def read_json(name):
    path = STATE / name
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def load_config():
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_yaml import load_yaml
    return load_yaml(str(BASE / "sites.config.yaml"))


def submit(sid, domain, key, urls):
    payload = json.dumps({"host": domain, "key": key, "urlList": urls}).encode("utf-8")
    request = urllib.request.Request(
        ENDPOINT,
        data=payload,
        headers={"Content-Type": "application/json; charset=utf-8", "User-Agent": "site-factory/1.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = response.read(4096).decode("utf-8", "replace")
            status = response.status
    except urllib.error.HTTPError as exc:
        body = exc.read(4096).decode("utf-8", "replace")
        return {
            "site": sid,
            "engine": "indexnow",
            "urls": urls,
            "status": f"REJECTED_HTTP_{exc.code}",
            "response": body,
        }
    except Exception as exc:
        return {
            "site": sid,
            "engine": "indexnow",
            "urls": urls,
            "status": "FAILED",
            "error": f"{type(exc).__name__}: {exc}",
        }
    accepted = status in (200, 202)
    return {
        "site": sid,
        "engine": "indexnow",
        "urls": urls,
        "http_status": status,
        "response": body,
        "status": "SUBMITTED" if accepted else f"REJECTED_HTTP_{status}",
    }


def site_config(sid):
    import sys as _sys
    _sys.path.insert(0, str(BASE / "pipelines"))
    from lib_yaml import load_yaml
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    return next((x for x in cfg.get("sites", []) if x.get("id") == sid), None)


def now():
    return dt.datetime.now().isoformat(timespec="seconds")


if __name__ == "__main__":
    main()
