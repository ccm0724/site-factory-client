#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Daily metrics snapshot for the operations dashboard."""
from datetime import date, datetime
from pathlib import Path
import hashlib
import json
import os
import sys

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"
sys.path.insert(0, str(BASE / "pipelines"))
from lib_sites import site_dist_dir  # noqa: E402


def read_json(name):
    path = STATE / name
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None


def file_fingerprint(path):
    data = path.read_bytes()
    return {
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def geo_files(site_id, site=None):
    """SEO/GEO artifacts: per-language llms files, group-root sitemap/robots."""
    site = site or {"id": site_id, "base_path": "/", "group_root": site_id}
    dist = site_dist_dir(site, BASE)
    group_root = site.get("group_root") or site_id
    group_dir = BASE / "dist" / group_root
    output = []
    for name in ("sitemap.xml", "robots.txt", "llms.txt", "llms-full.txt"):
        base = group_dir if name in ("sitemap.xml", "robots.txt") else dist
        path = base / name
        if not path.is_file():
            continue
        output.append({"name": name, **file_fingerprint(path)})
    return output


def site_config_map():
    """Best-effort map of site id -> annotated site config (for dist paths)."""
    try:
        from lib_yaml import load_yaml
        from lib_sites import plan_groups
        cfg = load_yaml(str(BASE / "sites.config.yaml"))
        sites = cfg.get("sites") or []
        try:
            plan_groups(sites)
        except Exception:
            pass
        return {
            site.get("id"): site
            for site in sites
            if isinstance(site, dict) and site.get("id")
        }
    except Exception:
        return {}


def route_counts(routes):
    counts = {"home": 0, "articles": 0, "products": 0, "tools": 0, "other": 0}
    for route in routes:
        if route == "/":
            counts["home"] += 1
        elif route.startswith("/products/"):
            counts["products"] += 1
        elif route.startswith("/tools/"):
            counts["tools"] += 1
        elif route.startswith("/es-") or route.startswith("/vi-"):
            counts["articles"] += 1
        else:
            counts["other"] += 1
    return counts


def previous_snapshot(history, today):
    for item in reversed(history):
        if item.get("date") and item["date"] != today.isoformat():
            return item
    return None


def compare_geo(files, previous_files):
    old = {item["name"]: item["sha256"] for item in previous_files or []}
    output = []
    changed = []
    status = "baseline"
    for item in files:
        changed_file = item["name"] in old and old[item["name"]] != item["sha256"]
        if changed_file:
            changed.append(item["name"])
        output.append({**item, "changed": changed_file, "previous_sha256": old.get(item["name"])})
    if changed:
        status = "changed"
    elif old:
        status = "unchanged"
    return output, changed, status


def compact_history(records, limit=60):
    return records[-limit:]


ONBOARDING_STAGES = ["site_config", "deploy", "gsc_owner", "ga4", "metrics", "verify"]


def onboarding_summary(raw):
    """Summarize state/onboarding.json for the ops dashboard (pending confirmations / blockers)."""
    output = {"sites": [], "pending_confirmations": [], "blocked": []}
    sites = raw.get("sites") if isinstance(raw, dict) else None
    if not isinstance(sites, dict):
        return output
    for site_id, state in sorted(sites.items()):
        if not isinstance(state, dict):
            continue
        stages = state.get("stages") if isinstance(state.get("stages"), dict) else {}
        next_stage = None
        for stage_id in ONBOARDING_STAGES:
            stage = stages.get(stage_id) if isinstance(stages.get(stage_id), dict) else {}
            status = stage.get("status") or "PENDING"
            if status != "DONE":
                next_stage = {
                    "id": stage_id,
                    "status": status,
                    "detail": stage.get("detail") or "",
                    "confirm_id": stage.get("confirm_id") or None,
                }
                break
        output["sites"].append({
            "site": site_id,
            "domain": state.get("domain") or "",
            "live_url": state.get("live_url") or "",
            "ready": next_stage is None,
            "next": next_stage,
        })
        for stage_id in ONBOARDING_STAGES:
            stage = stages.get(stage_id) if isinstance(stages.get(stage_id), dict) else {}
            status = stage.get("status")
            if status == "NEED_CONFIRM":
                output["pending_confirmations"].append({
                    "site": site_id,
                    "stage": stage_id,
                    "confirm_id": stage.get("confirm_id") or stage_id,
                    "detail": stage.get("detail") or "",
                })
            elif status == "BLOCKED":
                output["blocked"].append({
                    "site": site_id,
                    "stage": stage_id,
                    "detail": stage.get("detail") or "",
                })
    return output


def main():
    visibility = read_json("visibility_report.json") or {}
    monitor = read_json("monitor_latest.json") or {}
    build = read_json("build_report.json") or {}
    indexnow = read_json("indexnow_report.json") or {}
    google_metrics = read_json("google_metrics.json") or {}
    onboarding = read_json("onboarding.json") or {}

    visibility_sites = {item.get("site"): item for item in visibility.get("sites", [])}
    monitor_sites = {item.get("site"): item for item in monitor.get("sites", [])}
    indexnow_sites = {}
    for item in indexnow.get("submissions", []):
        indexnow_sites.setdefault(item.get("site"), item)
        for member in item.get("sites", []) or []:
            indexnow_sites.setdefault(member, item)
    google_sites = {item.get("site"): item for item in google_metrics.get("sites", [])}
    configs = site_config_map()

    history_path = STATE / "metrics_history.jsonl"
    history = []
    if history_path.is_file():
        for line in history_path.read_text(encoding="utf-8").splitlines():
            try:
                history.append(json.loads(line))
            except json.JSONDecodeError:
                continue

    today = date.today()
    previous = previous_snapshot(history, today)
    sites = []
    for site_id in sorted(visibility_sites):
        site = visibility_sites[site_id]
        routes = list(build.get("routes", {}).get(site_id, {}))
        previous_geo = (previous or {}).get("geo") or {}
        site_cfg = configs.get(site_id)
        files, changed_files, geo_status = compare_geo(
            geo_files(site_id, site_cfg), previous_geo.get("files")
        )
        monitor_site = monitor_sites.get(site_id) or {}
        indexnow_site = indexnow_sites.get(site_id) or {}
        google_site = google_sites.get(site_id) or {}
        empty_google = {
            "status": "NOT_CONNECTED",
            "average_position": None,
            "impressions": None,
            "clicks": None,
            "ctr": None,
            "top_queries": [],
        }
        empty_indexing = {
            "status": "NOT_CONNECTED",
            "submitted_urls": None,
            "indexed_urls": None,
        }
        empty_traffic = {
            "status": "NOT_CONNECTED",
            "sessions": None,
            "users": None,
            "pageviews": None,
        }
        sites.append({
            "site": site_id,
            "domain": site.get("domain", ""),
            "language": site.get("language", ""),
            "seo_score": site.get("score"),
            "seo_grade": site.get("grade", ""),
            "failed_checks": len([item for item in site.get("checks", []) if item.get("status") != "PASS"]),
            "pages_audited": len(site.get("pages", [])),
            "routes": {
                "total": len(routes),
                **route_counts(routes),
            },
            "monitor": {
                "mode": monitor_site.get("mode", "NOT_CHECKED"),
                "ok": monitor_site.get("ok"),
                "routes_passed": monitor_site.get("routes_passed"),
                "routes_total": monitor_site.get("routes_total"),
                "assets_passed": monitor_site.get("assets_passed"),
                "assets_total": len(monitor_site.get("assets", {}) or {}),
            },
            "geo": {
                "status": geo_status,
                "changed_files": changed_files,
                "files": files,
            },
            "google": {
                **empty_google,
                **(google_site.get("google") or {}),
            },
            "indexing": {
                **empty_indexing,
                **(google_site.get("indexing") or {}),
            },
            "traffic": {
                **empty_traffic,
                **(google_site.get("traffic") or {}),
            },
            "indexnow": {
                "status": indexnow_site.get("status", "NOT_CONFIGURED"),
                "submitted_urls": len(indexnow_site.get("urls", []) or []),
            },
        })

    scores = [item["seo_score"] for item in sites if isinstance(item.get("seo_score"), (int, float))]
    online = [item for item in sites if item["monitor"].get("ok") is True]
    snapshot = {
        "mode": "daily",
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "date": today.isoformat(),
        "network": {
            "seo_score_average": round(sum(scores) / len(scores), 1) if scores else None,
            "live_sites": len(online),
            "total_sites": len(sites),
            "geo_changed_files": sorted({file for item in sites for file in item["geo"]["changed_files"]}),
        },
        "sites": sites,
        "onboarding": onboarding_summary(onboarding),
        "data_sources": {
            "seo_score": {"connected": bool(sites), "source": "09_visibility_audit"},
            "geo_files": {"connected": bool(sites), "source": "dist SEO/GEO files"},
            **(google_metrics.get("data_sources") or {
                "google_ranking": {
                    "connected": False,
                    "source": "Google Search Console API",
                    "note": "Google 凭据未配置（GOOGLE_CREDENTIALS_JSON / GSC_SERVICE_ACCOUNT_JSON）",
                },
                "indexed_pages": {
                    "connected": False,
                    "source": "Google Search Console Sitemaps API",
                    "note": "Google 凭据未配置（GOOGLE_CREDENTIALS_JSON / GSC_SERVICE_ACCOUNT_JSON）",
                },
                "traffic": {
                    "connected": False,
                    "source": "Google Analytics 4 API",
                    "note": "GA4_PROPERTY_ID_<SITE_ID> 未配置",
                },
            }),
        },
        "history": compact_history(history),
    }

    record = {
        "date": today.isoformat(),
        "generated_at": snapshot["generated_at"],
        "network": snapshot["network"],
        "sites": [{
            "site": item["site"],
            "seo_score": item["seo_score"],
            "seo_grade": item["seo_grade"],
            "routes_total": item["routes"]["total"],
            "monitor_ok": item["monitor"].get("ok"),
            "geo_status": item["geo"]["status"],
            "geo_changed_files": item["geo"]["changed_files"],
            "google_status": item["google"]["status"],
            "indexing_status": item["indexing"]["status"],
            "traffic_status": item["traffic"]["status"],
        } for item in sites],
    }
    history = [item for item in history if item.get("date") != today.isoformat()]
    history.append(record)

    (STATE / "metrics_report.json").write_text(
        json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    history_path.write_text(
        "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in compact_history(history)),
        encoding="utf-8",
    )
    (STATE / "pipeline.log").open("a", encoding="utf-8").write(
        f"[10_metrics] score={snapshot['network']['seo_score_average']} "
        f"live={snapshot['network']['live_sites']}/{snapshot['network']['total_sites']} "
        f"geo_changed={','.join(snapshot['network']['geo_changed_files']) or 'none'}\n"
    )
    print(f"[10_metrics] {snapshot['network']['seo_score_average']} score; "
          f"{snapshot['network']['live_sites']}/{snapshot['network']['total_sites']} live; "
          f"geo changed: {', '.join(snapshot['network']['geo_changed_files']) or 'none'}")


if __name__ == "__main__":
    main()
