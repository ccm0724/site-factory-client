#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Route-level SEO/GEO readiness scoring and CI gate.

Inspired by the practical patterns in Lighthouse, Lighthouse CI, next-sitemap,
structured-data tooling, and llms.txt generators: produce a score, explain every
signal, and block regressions instead of merely printing warnings.
"""
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin
import datetime as dt
import json
import os
import re
import sys
import xml.etree.ElementTree as ET

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"
PASS_SCORE = 90

sys.path.insert(0, str(BASE / "pipelines"))
from lib_sites import (  # noqa: E402
    ConfigError,
    plan_groups,
    public_path,
    site_dist_dir,
    site_url,
)


def apply_site_domain_overrides(cfg):
    """Match generated/deployment domains when testing on temporary hosts."""
    for site in cfg["sites"]:
        env_name = "SITE_DOMAIN_OVERRIDE_" + site["id"].upper().replace("-", "_")
        domain = os.environ.get(env_name)
        if domain:
            site["domain"] = domain.split("://", 1)[-1].rstrip("/")


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.title = []
        self.headings = []
        self.meta = []
        self.links = []
        self.images = []
        self.jsonld = []
        self.canonical = []
        self.hreflang = []
        self._script_type = None
        self._script_body = []
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "title":
            self._in_title = True
            return
        if tag in {f"h{i}" for i in range(1, 7)}:
            self.headings.append((int(tag[1]), values.get("aria-label", "")))
        elif tag == "meta":
            self.meta.append(values)
        elif tag == "link":
            rel = (values.get("rel") or "").lower()
            if rel == "canonical":
                self.canonical.append(values.get("href", ""))
            if rel == "alternate" and values.get("hreflang"):
                self.hreflang.append((values.get("hreflang"), values.get("href")))
        elif tag == "a":
            self.links.append(values.get("href", ""))
        elif tag == "img":
            self.images.append(values)
        elif tag == "script":
            self._script_type = (values.get("type") or "").lower()
            self._script_body = []

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag == "script" and self._script_type == "application/ld+json":
            self.jsonld.append("\n".join(self._script_body))
            self._script_type = None
            self._script_body = []

    def handle_data(self, data):
        if self._in_title:
            self.title.append(data)
        if self._script_type is not None:
            self._script_body.append(data)


def main():
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_yaml import load_yaml
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    apply_site_domain_overrides(cfg)
    try:
        plan_groups(cfg.get("sites") or [])
    except ConfigError as exc:
        raise SystemExit(f"visibility audit blocked: invalid site config: {exc}")
    build = json.loads((STATE / "build_report.json").read_text(encoding="utf-8"))
    if build.get("failures"):
        raise SystemExit("visibility audit blocked: build failed")

    routes_by_site = build.get("routes", {})
    sites = []
    titles = {}
    for site in cfg["sites"]:
        result, page_results = audit_site(
            site, routes_by_site.get(site["id"], {}), cfg["sites"], routes_by_site
        )
        sites.append(result)
        for page in page_results:
            titles.setdefault(page["normalized_title"], []).append(page["route"])
    duplicate_titles = {title: routes for title, routes in titles.items() if len(routes) > 1}
    duplicate_title_set = set(duplicate_titles)
    for result in sites:
        page_titles = {x["normalized_title"] for x in result["pages"]}
        add_check(
            result,
            "unique-titles",
            "Titles are unique across the network",
            "FAIL" if page_titles & duplicate_title_set else "PASS",
            8,
            "SEO",
            evidence=",".join(sorted(duplicate_titles.keys())) or "no duplicates",
        )
        result["score"] = score(result)
        result["grade"] = grade(result["score"])

    report = {
        "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
        "threshold": PASS_SCORE,
        "network_average": round(sum(x["score"] for x in sites) / len(sites), 1) if sites else 0,
        "sites": sites,
        "capabilities": [
            "route-manifest coverage",
            "canonical and hreflang integrity",
            "structured-data validation",
            "llms.txt + llms-full.txt GEO bundles",
            "AI crawler policy",
            "social sharing metadata",
            "internal reference integrity",
            "regression-blocking visibility score",
        ],
    }
    (STATE / "visibility_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (STATE / "visibility-report.html").write_text(render_html(report), encoding="utf-8")
    log = ["[09_visibility] SEO/GEO readiness:"]
    for site in sites:
        log.append(f"  {site['site']}: {site['score']}/100 ({site['grade']})")
    (STATE / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))
    if any(item["score"] < PASS_SCORE for item in sites):
        raise SystemExit(1)


def audit_site(site, routes, all_sites=None, routes_by_site=None):
    dist = site_dist_dir(site, BASE)
    group_root = site.get("group_root") or site["id"]
    group_dir = BASE / "dist" / group_root
    domain = site["domain"]
    all_sites = all_sites or [site]
    routes_by_site = routes_by_site or {site["id"]: routes}
    peers = [
        item for item in all_sites
        if (item.get("group_root") or item["id"]) == group_root
    ]
    result = {
        "site": site["id"],
        "domain": domain,
        "language": site["lang"].replace("_", "-"),
        "checks": [],
        "pages": [],
        "assets": {},
    }
    page_results = []
    for route in sorted(routes):
        path = route_path(dist, route)
        if not path.is_file():
            add_check(result, f"route:{route}", f"Route exists: {route}", "FAIL", 15, "Integrity")
            continue
        parser = PageParser()
        html = path.read_text(encoding="utf-8")
        parser.feed(html)
        title = " ".join(" ".join(parser.title).split()) or page_title_from_html(html)
        description = next((x.get("content", "") for x in parser.meta if x.get("name", "").lower() == "description"), "")
        expected_canonical = site_url(site, route)
        page = {
            "site": site["id"],
            "route": route,
            "title": title,
            "normalized_title": title.casefold(),
            "description_length": len(description),
            "h1_count": sum(1 for level, _ in parser.headings if level == 1),
            "heading_count": len(parser.headings),
            "images": len(parser.images),
            "images_missing_alt": sum(1 for x in parser.images if not x.get("alt", "").strip()),
            "internal_links": sum(1 for x in parser.links if x.startswith(("/", "#"))),
            "structured_data_types": structured_types(parser.jsonld),
            "social": social_state(parser.meta),
        }
        page_results.append(page)
        result["pages"].append(page)

        title_state = "PASS" if 20 <= len(title) <= 70 else "WARN"
        add_check(result, f"title-length:{route}", f"Title length: {route}", title_state, 4, "SEO", evidence=f"{len(title)} chars")
        desc_state = "PASS" if 70 <= len(description) <= 165 else "WARN"
        add_check(result, f"description-length:{route}", f"Meta description length: {route}", desc_state, 4, "SEO", evidence=f"{len(description)} chars")
        add_check(result, f"h1:{route}", f"One H1: {route}", "PASS" if page["h1_count"] == 1 else "FAIL", 8, "SEO")
        add_check(result, f"canonical:{route}", f"Canonical matches route: {route}", "PASS" if parser.canonical == [expected_canonical] else "FAIL", 12, "SEO", evidence=",".join(parser.canonical))
        add_check(result, f"jsonld:{route}", f"Valid JSON-LD: {route}", "PASS" if parser.jsonld and all_jsonld_valid(parser.jsonld) else "FAIL", 10, "Structured data")
        add_check(result, f"social:{route}", f"Open Graph and Twitter metadata: {route}", "PASS" if page["social"]["complete"] else "WARN", 4, "Social")
        add_check(result, f"image-alt:{route}", f"Images have alt text: {route}", "PASS" if page["images_missing_alt"] == 0 else "WARN", 4, "Accessibility", evidence=f"{page['images_missing_alt']}/{page['images']} missing")
        add_check(result, f"internal-links:{route}", f"Internal links present: {route}", "PASS" if page["internal_links"] >= 1 else "WARN", 3, "Authority")
        add_check(result, f"local-refs:{route}", f"Local references resolve: {route}", "PASS" if local_refs_resolve(group_dir, public_path(site, route), parser.links, parser.images) else "FAIL", 12, "Integrity")
        if route == "/" or route.startswith(("/products/", "/tools/")):
            expected_langs = {
                item["lang"].replace("_", "-")
                for item in peers
                if route in (routes_by_site.get(item["id"]) or {})
            } or {site["lang"].replace("_", "-")}
            actual_langs = {lang for lang, _ in parser.hreflang}
            add_check(
                result,
                f"hreflang:{route}",
                f"Hreflang self declaration: {route}",
                "PASS" if expected_langs <= actual_langs and "x-default" in actual_langs else "FAIL",
                10,
                "International SEO",
            )
    expected_urls = set()
    for item in peers:
        for peer_route in (routes_by_site.get(item["id"]) or {}):
            if peer_route in ("/404.html", "/404"):
                continue
            expected_urls.add(site_url(item, peer_route))
    audit_sitemap(result, group_dir, domain, expected_urls)
    audit_geo_assets(result, dist, domain, group_dir)
    return result, page_results


def page_title_from_html(html):
    match = re.search(r"<title>(.*?)</title>", html, re.I | re.S)
    return " ".join(match.group(1).split()) if match else ""


def route_path(dist, route):
    if route.endswith("/"):
        return dist / route.strip("/") / "index.html"
    return dist / route.lstrip("/")


def structured_types(blocks):
    types = []
    for block in blocks:
        try:
            value = json.loads(block)
        except Exception:
            continue
        values = value if isinstance(value, list) else [value]
        types.extend(item.get("@type", "") for item in values if isinstance(item, dict))
    return sorted(set(x for x in types if x))


def all_jsonld_valid(blocks):
    try:
        for block in blocks:
            value = json.loads(block)
            if not isinstance(value, (dict, list)):
                return False
        return True
    except Exception:
        return False


def social_state(meta):
    og = {x.get("property") or x.get("name"): x.get("content", "") for x in meta}
    required = ("og:title", "og:description", "og:image", "og:url")
    twitter_required = ("twitter:card", "twitter:title", "twitter:image")
    complete = all(og.get(x) for x in required) and all(og.get(x) for x in twitter_required)
    return {"complete": complete, "fields": {x: bool(og.get(x)) for x in required + twitter_required}}


def local_refs_resolve(dist, route, links, images):
    for values, attribute in ((links, "href"), (images, "src")):
        for item in values:
            value = item if isinstance(item, str) else item.get(attribute, "")
            if not value or value.startswith(("http:", "https:", "mailto:", "tel:", "#")):
                continue
            target = urljoin(route, value).split("#", 1)[0]
            if not target.startswith("/"):
                continue
            clean = target.lstrip("/")
            path = dist / clean if clean else dist / "index.html"
            if path.is_dir():
                path = path / "index.html"
            if not path.is_file():
                return False
    return True


def audit_sitemap(result, dist, domain, expected_urls):
    path = dist / "sitemap.xml"
    if not path.is_file():
        add_check(result, "sitemap", "XML sitemap exists", "FAIL", 15, "SEO")
        return
    try:
        root = ET.parse(path).getroot()
    except Exception as exc:
        add_check(result, "sitemap", "XML sitemap parses", "FAIL", 15, "SEO", evidence=str(exc))
        return
    ns = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    urls = [node.text or "" for node in root.findall(f"{ns}url/{ns}loc")]
    expected = set(expected_urls)
    state = "PASS" if set(urls) == expected and len(urls) == len(expected) else "FAIL"
    add_check(result, "sitemap", "Sitemap matches route manifest", state, 12, "SEO", evidence=f"{len(urls)}/{len(expected)}")
    robots = dist / "robots.txt"
    robot_state = "PASS" if robots.is_file() and f"https://{domain}/sitemap.xml" in robots.read_text(encoding="utf-8") else "FAIL"
    add_check(result, "robots", "robots.txt declares sitemap", robot_state, 8, "SEO")


def audit_geo_assets(result, dist, domain, group_dir=None):
    group_dir = group_dir or dist
    llms = dist / "llms.txt"
    full = dist / "llms-full.txt"
    llms_state = "PASS" if llms.is_file() and llms.stat().st_size > 200 else "FAIL"
    add_check(result, "llms-txt", "llms.txt GEO index", llms_state, 8, "GEO")
    full_state = "PASS" if full.is_file() and full.stat().st_size > 1500 else "WARN"
    add_check(result, "llms-full", "llms-full.txt context bundle", full_state, 6, "GEO")
    robots = group_dir / "robots.txt"
    required_robots = ("GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended")
    state = "PASS" if robots.is_file() and all(x in robots.read_text(encoding="utf-8") for x in required_robots) else "WARN"
    add_check(result, "ai-crawlers", "AI crawler policy is explicit", state, 5, "GEO")
    product_pages = [x for x in result["pages"] if x["route"].startswith("/products/")]
    product_schema = all("Product" in x["structured_data_types"] for x in product_pages)
    add_check(result, "product-schema", "Product schema on every product page", "PASS" if product_schema else "FAIL", 10, "Structured data")
    article_pages = [
        x for x in result["pages"]
        if not x["route"].startswith(("/products/", "/tools/", "/404")) and x["route"] != "/"
    ]
    article_schema = all("Article" in x["structured_data_types"] for x in article_pages)
    add_check(result, "article-schema", "Article schema on every article page", "PASS" if article_schema else "FAIL", 10, "Structured data")
    tool_detail_pages = [
        x for x in result["pages"]
        if x["route"].startswith("/tools/") and x["route"] != "/tools/"
    ]
    tool_schema = all(
        {"WebApplication", "FAQPage"}.issubset(set(x["structured_data_types"]))
        for x in tool_detail_pages
    )
    add_check(
        result,
        "tool-schema",
        "WebApplication and FAQ schema on every tool page",
        "PASS" if tool_schema else "FAIL",
        10,
        "Structured data",
    )


def add_check(result, check_id, label, status, impact, category, evidence=""):
    result["checks"].append({
        "id": check_id,
        "label": label,
        "status": status,
        "impact": impact,
        "category": category,
        "evidence": evidence,
    })


def score(result):
    penalty = 0
    for check in result["checks"]:
        if check["status"] == "FAIL":
            penalty += check["impact"]
        elif check["status"] == "WARN":
            penalty += max(1, check["impact"] // 2)
    return max(0, round(100 - penalty))


def grade(value):
    if value >= 95:
        return "A"
    if value >= 90:
        return "B"
    if value >= 80:
        return "C"
    return "D"


def render_html(report):
    rows = []
    for site in report["sites"]:
        color = "#12b287" if site["score"] >= report["threshold"] else "#d64545"
        failed = [x for x in site["checks"] if x["status"] != "PASS"]
        rows.append(
            f"<tr><td><b>{site['site']}</b></td><td style='color:{color};font-weight:700'>{site['score']}</td>"
            f"<td>{site['grade']}</td><td>{len(failed)}</td></tr>"
        )
    return f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>SEO/GEO Visibility Report</title><style>
body{{font-family:Segoe UI,sans-serif;background:#f4f7fb;color:#173049;padding:32px}}
.card{{max-width:960px;margin:auto;background:#fff;border-radius:16px;padding:30px;box-shadow:0 8px 30px rgba(10,42,74,.1)}}
table{{width:100%;border-collapse:collapse}}th,td{{padding:12px;border-bottom:1px solid #e2ecf3;text-align:left}}
</style></head><body><div class="card"><h1>SEO / GEO Visibility Report</h1>
<p>{report['generated_at']} · threshold {report['threshold']} · network average {report['network_average']}</p>
<table><tr><th>Site</th><th>Score</th><th>Grade</th><th>Non-pass checks</th></tr>{''.join(rows)}</table>
</div></body></html>"""


if __name__ == "__main__":
    main()
