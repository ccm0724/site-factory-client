#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Submit genuinely new site routes to IndexNow, or report an explicit dry run."""
from pathlib import Path
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"
ENDPOINT = "https://api.indexnow.org/indexnow"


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
    from lib_sites import ConfigError, plan_groups, site_url
    try:
        groups = plan_groups(cfg.get("sites") or [])
    except ConfigError as exc:
        raise SystemExit(f"IndexNow blocked: invalid site config: {exc}")
    sites_by_id = {site["id"]: site for site in cfg["sites"]}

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
        items = []
        for site in group["sites"]:
            for item in by_site.get(site["id"], []):
                items.append((site, item))
        urls = []
        for site, item in items:
            url = item.get("public_url") or site_url(site, item["route"])
            if url not in urls:
                urls.append(url)
        member_ids = [site["id"] for site in group["sites"]]

        if not key:
            submission = {
                "site": gid,
                "sites": member_ids,
                "engine": "indexnow",
                "key_configured": False,
                "urls": urls,
                "status": "BLOCKED_KEY_MISSING",
            }
        elif not urls:
            submission = {
                "site": gid,
                "sites": member_ids,
                "engine": "indexnow",
                "key_configured": True,
                "urls": [],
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
                    "key_file": key_file.name,
                    "endpoint": ENDPOINT,
                    "status": "DRY-RUN",
                }
            else:
                submission = submit(gid, domain, key, urls)
                submission["sites"] = member_ids

        report["submissions"].append(submission)
        log.append(f"  {gid}: {len(urls)} URL(s) → {submission['status']}")

    (STATE / "indexnow_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (STATE / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))
    blocking = [x for x in report["submissions"] if x["status"].startswith("BLOCKED_")]
    if live and blocking:
        raise SystemExit(1)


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
