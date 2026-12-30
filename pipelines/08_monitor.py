#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Route-level local/live health checks for the site factory."""
from pathlib import Path
from urllib.parse import urlparse
import datetime as dt
import json
import os
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"


def apply_site_domain_overrides(cfg):
    """Match generated/deployment domains when testing on temporary hosts."""
    for site in cfg["sites"]:
        env_name = "SITE_DOMAIN_OVERRIDE_" + site["id"].upper().replace("-", "_")
        domain = os.environ.get(env_name)
        if domain:
            site["domain"] = domain.split("://", 1)[-1].rstrip("/")


def main():
    live = "--live" in sys.argv
    cfg = load_config()
    apply_site_domain_overrides(cfg)
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_sites import ConfigError, plan_groups
    try:
        plan_groups(cfg["sites"])
    except ConfigError as exc:
        raise SystemExit(f"monitor blocked: invalid site config: {exc}")
    if live:
        wanted = {s.strip() for s in os.environ.get("MONITOR_SITES", "").split(",") if s.strip()}
        if wanted:
            live_sites = wanted
        else:
            live_sites = set()
            for site in cfg["sites"]:
                provider = (site.get("deploy") or {}).get("provider", "")
                if provider == "cloudflare-pages" and os.environ.get("CF_ENABLED") == "1":
                    live_sites.add(site["id"])
                elif provider == "vercel" and os.environ.get("VERCEL_ENABLED") == "1":
                    live_sites.add(site["id"])
        cfg["sites"] = [site for site in cfg["sites"] if site["id"] in live_sites]
    build = json.loads((STATE / "build_report.json").read_text(encoding="utf-8"))
    if build.get("failures"):
        raise SystemExit("monitor blocked: build failed")

    results = []
    for site in cfg["sites"]:
        result = check_site(site, build.get("routes", {}).get(site["id"], {}), live)
        results.append(result)

    healthy = sum(1 for item in results if item["ok"])
    report = {
        "mode": "LIVE" if live else "LOCAL",
        "checked_at": dt.datetime.now().isoformat(timespec="seconds"),
        "healthy_sites": healthy,
        "total_sites": len(results),
        "sites": results,
    }
    (STATE / "monitor_latest.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (STATE / "daily-report.html").write_text(render_report(report), encoding="utf-8")
    log = [f"[08_monitor] {'LIVE' if live else 'LOCAL'} route health:"]
    for item in results:
        log.append(
            f"  {'OK' if item['ok'] else 'FAIL'} {item['site']}: "
            f"routes={item['routes_passed']}/{item['routes_total']} assets={item['assets_passed']}/{len(item['assets'])}"
        )
    (STATE / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))
    if healthy != len(results):
        raise SystemExit(1)


def check_site(site, routes, live):
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_sites import site_dist_dir, site_url
    sid = site["id"]
    dist = site_dist_dir(site, BASE)
    group_root = site.get("group_root") or sid
    group_dir = BASE / "dist" / group_root
    route_results = []
    for route in sorted(routes):
        expected = route == "/404.html"
        if live:
            url = site_url(site, route)
            response = probe(url)
            status = response["status"]
            ok = (status == 404) if expected else (status == 200)
            ms = response["ms"]
            error = response.get("error", "")
        else:
            path = dist / route.lstrip("/")
            if route == "/":
                path = dist / "index.html"
            elif route.endswith("/"):
                path = dist / route.lstrip("/") / "index.html"
            ok = path.is_file()
            status = 200 if ok else 404
            ms = 0
            error = "" if ok else f"missing {path}"
        route_results.append({"route": route, "ok": ok, "status": status, "ms": ms, "error": error})

    assets = {
        "sitemap.xml": check_sitemap(group_dir, site),
        "robots.txt": check_text_asset(group_dir, "robots.txt"),
        "llms.txt": check_text_asset(dist, "llms.txt"),
        "404.html": (dist / "404.html").is_file(),
    }
    if live:
        assets["dns"] = check_dns(site["domain"])
        assets["tls"] = check_tls(site["domain"])

    routes_passed = sum(1 for x in route_results if x["ok"])
    assets_passed = sum(1 for x in assets.values() if x is True or x.get("ok") is True)
    return {
        "site": sid,
        "domain": site["domain"],
        "mode": "LIVE" if live else "LOCAL",
        "routes": route_results,
        "routes_passed": routes_passed,
        "routes_total": len(route_results),
        "assets": assets,
        "assets_passed": assets_passed,
        "ok": routes_passed == len(route_results) and assets_passed == len(assets),
    }


def probe(url, timeout=20):
    start = time.monotonic()
    request = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (compatible; SiteFactoryMonitor/1.0)"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            response.read(512)
            return {
                "status": response.status,
                "ms": int((time.monotonic() - start) * 1000),
            }
    except urllib.error.HTTPError as exc:
        return {
            "status": exc.code,
            "ms": int((time.monotonic() - start) * 1000),
        }
    except Exception as exc:
        return {
            "status": 0,
            "ms": int((time.monotonic() - start) * 1000),
            "error": f"{type(exc).__name__}: {exc}",
        }


def check_sitemap(dist, site):
    path = dist / "sitemap.xml"
    if not path.is_file():
        return {"ok": False, "error": "missing"}
    try:
        root = ET.fromstring(path.read_text(encoding="utf-8"))
    except ET.ParseError as exc:
        return {"ok": False, "error": f"XML parse: {exc}"}
    namespace = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    urls = [node.text or "" for node in root.findall(f"{namespace}url/{namespace}loc")]
    if not urls:
        # 占位联系方式保护会全站 noindex，sitemap 因此故意为空——只要首页确实 noindex 就算一致
        home = dist / "index.html"
        head = home.read_text(encoding="utf-8", errors="replace").split("</head>", 1)[0] if home.is_file() else ""
        protected = bool(re.search(r"<meta[^>]+robots[^>]+noindex", head, re.I))
        return {"ok": protected, "urls": 0, "error": "" if protected else "empty sitemap"}
    valid = all(url.startswith(f"https://{site['domain']}/") for url in urls)
    return {"ok": valid, "urls": len(urls)}


def check_text_asset(dist, name):
    path = dist / name
    if not path.is_file():
        return {"ok": False, "error": "missing"}
    return {"ok": path.stat().st_size > 0, "bytes": path.stat().st_size}


def check_dns(domain):
    try:
        socket.getaddrinfo(domain, 443)
        return {"ok": True}
    except Exception as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


def check_tls(domain):
    try:
        context = ssl.create_default_context()
        with socket.create_connection((domain, 443), timeout=10) as sock:
            with context.wrap_socket(sock, server_hostname=domain) as tls:
                not_after = tls.getpeercert()["notAfter"]
                expires = dt.datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z")
                days = (expires - dt.datetime.utcnow()).days
                return {"ok": days >= 14, "days_remaining": days}
    except Exception as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


def load_config():
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_yaml import load_yaml
    return load_yaml(str(BASE / "sites.config.yaml"))


def render_report(report):
    rows = []
    for site in report["sites"]:
        color = "#12b287" if site["ok"] else "#d64545"
        rows.append(
            f"<tr><td><b>{site['site']}</b></td>"
            f"<td style='color:{color};font-weight:700'>{'OK' if site['ok'] else 'FAIL'}</td>"
            f"<td>{site['routes_passed']}/{site['routes_total']}</td>"
            f"<td>{site['assets_passed']}/{len(site['assets'])}</td>"
            f"<td>{site['domain']}</td></tr>"
        )
    return f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>site-factory health report</title>
<style>body{{font-family:Segoe UI,sans-serif;background:#f5f8fa;color:#173049;padding:32px}}
.card{{max-width:900px;margin:auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 6px 24px rgba(10,42,74,.1)}}
table{{width:100%;border-collapse:collapse}}th,td{{padding:12px;border-bottom:1px solid #e2ecf3;text-align:left}}</style>
</head><body><div class="card"><h1>site-factory health report</h1>
<p>{report['checked_at']} · mode {report['mode']} · healthy {report['healthy_sites']}/{report['total_sites']}</p>
<table><tr><th>Site</th><th>Status</th><th>Routes</th><th>Assets</th><th>Domain</th></tr>{''.join(rows)}</table>
</div></body></html>"""


if __name__ == "__main__":
    main()
