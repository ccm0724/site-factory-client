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
from urllib.parse import urljoin, urlparse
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
            "llms.txt spec, link and coverage validation",
            "AI crawler allowlist coverage",
            "Article date/byline structured data",
            "social sharing metadata",
            "internal reference integrity",
            "trust ledger completeness + trust pages + noindex gate",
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
            "article_fields": article_quality(parser.jsonld),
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
        item_dist = site_dist_dir(item, BASE)
        for peer_route in (routes_by_site.get(item["id"]) or {}):
            if peer_route in ("/404.html", "/404"):
                continue
            # noindex 页面（未核验的信任页等）不应出现在 sitemap 里，期望集合同步排除
            if route_is_noindex(item_dist, peer_route):
                continue
            expected_urls.add(site_url(item, peer_route))
    audit_sitemap(result, group_dir, domain, expected_urls)
    audit_geo_assets(result, dist, domain, group_dir, site=site)
    audit_trust(result, site, dist)
    return result, page_results


TRUST_ROUTES = ("/about/", "/quality/", "/cases/", "/factory/")


def audit_trust(result, site, dist):
    """Trust ledger gate: demo only reports, preview stays PENDING (noindex),
    live fails the audit until the ledger is complete and no placeholder remains."""
    from lib_trust import evaluate_trust

    ev = evaluate_trust(site, BASE, dist)
    mode = ev["mode"]
    notes = []
    if ev["missing"]:
        notes.append("missing: " + ",".join(ev["missing"][:6]))
    if ev["expired"]:
        notes.append("expired: " + ",".join(ev["expired"][:3]))
    if ev["expiring_soon"]:
        notes.append("expiring soon: " + ",".join(ev["expiring_soon"][:3]))
    if ev["placeholder_count"]:
        sample = "; ".join(
            f"{hit['file']}:{hit['kind']}" for hit in ev["placeholders"][:3]
        )
        notes.append(f"placeholders: {ev['placeholder_count']} ({sample})")
    detail = " | ".join(notes)
    complete_detail = (
        f"{ev['cert_count']} certs, {ev['case_count']} cases, "
        f"{ev['testing_count']} test records, {ev['photo_count']} photos, "
        f"verified {ev['last_verified']}"
    )
    if mode == "live":
        state = "PASS" if ev["complete"] else "FAIL"
        evidence = detail or complete_detail
    elif mode == "demo":
        state = "PENDING"
        evidence = ("demo site (no index gate) | " + detail) if detail else "demo site | " + complete_detail
    else:
        state = "PASS" if ev["complete"] else "PENDING"
        evidence = detail or complete_detail
    add_check(result, "trust-ledger", f"Trust ledger ({mode})", state, 20, "Trust", evidence=evidence)

    routes_present = {page["route"] for page in result["pages"]}
    missing_pages = [route for route in TRUST_ROUTES if route not in routes_present]
    expected_types = {
        "/about/": "AboutPage",
        "/quality/": "WebPage",
        "/cases/": "CollectionPage",
        "/factory/": "CollectionPage",
    }
    bad_schema = [
        page["route"] for page in result["pages"]
        if page["route"] in expected_types and expected_types[page["route"]] not in page["structured_data_types"]
    ]
    pages_ok = not missing_pages and not bad_schema
    add_check(
        result,
        "trust-pages",
        "Trust pages (/about/ /quality/ /cases/ /factory/) built from ledger with schema",
        "PASS" if pages_ok else "FAIL",
        8,
        "Trust",
        evidence=(
            f"missing: {', '.join(missing_pages)}; schema: {', '.join(bad_schema)}"
            if not pages_ok else "4/4 trust pages with structured data"
        ),
    )

    if mode == "preview" and not ev["complete"]:
        if ev.get("placeholders"):
            leaked = []
            total = 0
            for path in sorted(dist.rglob("*.html")):
                if path.name == "404.html" or (path.name.startswith("google") and path.name.endswith(".html")):
                    continue
                total += 1
                text = path.read_text(encoding="utf-8", errors="replace")
                if not re.search(r'<meta\s+name=["\']robots["\']', text, re.I):
                    leaked.append(path.relative_to(dist).as_posix())
            add_check(
                result,
                "trust-noindex",
                "Incomplete preview site is set to noindex",
                "PASS" if not leaked else "FAIL",
                10,
                "Trust",
                evidence=",".join(leaked[:5]) if leaked else f"{total}/{total} pages noindex",
            )
        else:
            # 仅台账缺项（无占位）：只有未核验的 4 个信任页 noindex，其余页面应保持可收录
            trust_missing = []
            unexpected = []
            trust_seen = 0
            indexable = 0
            for path in sorted(dist.rglob("*.html")):
                if path.name == "404.html" or (path.name.startswith("google") and path.name.endswith(".html")):
                    continue
                rel = path.relative_to(dist).as_posix()
                if rel == "index.html":
                    route = "/"
                elif rel.endswith("/index.html"):
                    route = "/" + rel[: -len("index.html")]
                else:
                    route = "/" + rel
                text = path.read_text(encoding="utf-8", errors="replace")
                has_noindex = bool(re.search(r'<meta[^>]+robots[^>]+noindex', text, re.I))
                if route in TRUST_ROUTES:
                    trust_seen += 1
                    if not has_noindex:
                        trust_missing.append(route)
                elif has_noindex:
                    unexpected.append(route)
                else:
                    indexable += 1
            ok = not trust_missing and not unexpected
            if ok:
                evidence = (
                    f"{trust_seen}/{len(TRUST_ROUTES)} trust pages noindex, "
                    f"{indexable} indexable pages open"
                )
            else:
                parts = []
                if trust_missing:
                    parts.append("trust pages missing noindex: " + ",".join(trust_missing))
                if unexpected:
                    parts.append("indexable pages wrongly noindex: " + ",".join(unexpected[:5]))
                evidence = "; ".join(parts)
            add_check(
                result,
                "trust-noindex",
                "Unverified trust pages are noindex while the rest of the site stays indexable",
                "PASS" if ok else "FAIL",
                10,
                "Trust",
                evidence=evidence,
            )


def page_title_from_html(html):
    match = re.search(r"<title>(.*?)</title>", html, re.I | re.S)
    return " ".join(match.group(1).split()) if match else ""


def route_path(dist, route):
    if route.endswith("/"):
        return dist / route.strip("/") / "index.html"
    return dist / route.lstrip("/")


def route_is_noindex(dist, route):
    """True when the built page for `route` carries a robots noindex meta in <head>."""
    path = route_path(dist, route)
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    head = text.split("</head>", 1)[0] if "</head>" in text else text
    return bool(re.search(r'<meta[^>]+robots[^>]+noindex', head, re.I))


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


def article_quality(blocks):
    """Extract Article schema readiness: publish/update dates + author/publisher (GEO byline signals)."""
    nodes = []
    for block in blocks:
        try:
            value = json.loads(block)
        except Exception:
            continue
        for item in (value if isinstance(value, list) else [value]):
            if isinstance(item, dict) and item.get("@type") in ("Article", "NewsArticle", "BlogPosting"):
                nodes.append(item)
    if not nodes:
        return None

    def has_name(value):
        if isinstance(value, list):
            return bool(value) and all(has_name(x) for x in value)
        if isinstance(value, dict):
            return bool(str(value.get("name") or "").strip())
        return bool(str(value or "").strip())

    def has_date(value):
        return bool(re.match(r"^\d{4}-\d{2}-\d{2}", str(value or "")))

    return {
        "count": len(nodes),
        "dates": all(has_date(n.get("datePublished")) and has_date(n.get("dateModified")) for n in nodes),
        "author": all(has_name(n.get("author")) and has_name(n.get("publisher")) for n in nodes),
    }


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


# Key AI search / citation crawlers that should be explicitly allowed in robots.txt.
# Names checked against ai-robots-txt/ai.robots.txt (MIT); explicit Allow is what GEO readiness audits look for.
REQUIRED_AI_CRAWLERS = (
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-SearchBot",
    "Claude-User",
    "PerplexityBot",
    "Perplexity-User",
    "Google-Extended",
    "Applebot-Extended",
    "DuckAssistBot",
    "MistralAI-User",
    "cohere-ai",
)
MD_LINK_RE = re.compile(r"\[[^\]\n]*\]\((https?://[^)\s]+)\)")


def robots_agent_allowed(text, agent):
    """True when robots.txt has an explicit group for `agent` that allows all paths."""
    groups = []
    current = None
    for raw in str(text or "").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            current = None
            continue
        if ":" not in line:
            continue
        key, value = (part.strip() for part in line.split(":", 1))
        key = key.lower()
        if key == "user-agent":
            if current is None or current["rules"]:
                current = {"agents": [], "rules": []}
                groups.append(current)
            current["agents"].append(value)
        elif key in ("allow", "disallow") and current is not None:
            current["rules"].append((key, value))
    for group in groups:
        if any(name.lower() == agent.lower() for name in group["agents"]):
            if any(k == "disallow" and v in ("/", "/*") for k, v in group["rules"]):
                return False
            if any(k == "allow" and v in ("/", "/*") for k, v in group["rules"]):
                return True
            return False
    return False


def local_llms_target(group_dir, url):
    """Resolve an llms.txt URL to a built file under the deploy group root (None when outside)."""
    path = urlparse(url).path or "/"
    clean = path.strip("/")
    target = group_dir / clean if clean else group_dir
    if target.is_dir():
        target = target / "index.html"
    return target.is_file()


def is_article_route(route):
    return (
        route not in ("/", "/404", "/404.html", "/blog/", "/blog")
        and route not in TRUST_ROUTES
        and not route.startswith(("/products/", "/tools/"))
    )


def content_routes(result):
    """Routes that should be discoverable through llms.txt / llms-full.txt."""
    routes = []
    for page in result.get("pages", []):
        route = page["route"]
        if is_article_route(route):
            routes.append(route)
        elif route.startswith("/products/") and route != "/products/":
            routes.append(route)
        elif route.startswith("/tools/") and route != "/tools/":
            routes.append(route)
    return routes


def audit_llms_assets(result, site, dist, group_dir):
    llms = dist / "llms.txt"
    full = dist / "llms-full.txt"
    if not site:
        return
    routes = content_routes(result)
    if llms.is_file():
        text = llms.read_text(encoding="utf-8")
        lines = text.splitlines()
        nonempty = [line for line in lines if line.strip()]
        spec_issues = []
        if not nonempty or not nonempty[0].startswith("# "):
            spec_issues.append("缺少一级标题 # ")
        if not any(line.startswith("> ") for line in lines):
            spec_issues.append("缺少 > 摘要句")
        if sum(1 for line in lines if line.startswith("## ")) < 2:
            spec_issues.append("少于 2 个 ## 分区")
        links = MD_LINK_RE.findall(text)
        if len(links) < 2:
            spec_issues.append("少于 2 个 Markdown 链接")
        add_check(
            result,
            "llms-format",
            "llms.txt follows the llmstxt.org layout (H1, quote summary, H2 sections, links)",
            "PASS" if not spec_issues else "WARN",
            6,
            "GEO",
            evidence="; ".join(spec_issues) or f"{len(links)} links in {sum(1 for l in lines if l.startswith('## '))} sections",
        )
        bad_links = [url for url in links if not local_llms_target(group_dir, url)]
        add_check(
            result,
            "llms-links",
            "llms.txt links resolve to built pages",
            "PASS" if links and not bad_links else ("FAIL" if links else "WARN"),
            6,
            "GEO",
            evidence=", ".join(bad_links[:4]) if bad_links else f"{len(links)}/{len(links)} resolve",
        )
        missing = [route for route in routes if site_url(site, route) not in text]
        add_check(
            result,
            "llms-coverage",
            "llms.txt lists every article, product and tool page",
            "PASS" if not missing else "FAIL",
            8,
            "GEO",
            evidence=f"missing: {', '.join(missing[:5])}" if missing else f"{len(routes)}/{len(routes)} routes listed",
        )
    if full.is_file():
        full_text = full.read_text(encoding="utf-8")
        missing_full = [route for route in routes if site_url(site, route) not in full_text]
        add_check(
            result,
            "llms-full-coverage",
            "llms-full.txt bundles every article, product and tool page",
            "PASS" if not missing_full else "FAIL",
            6,
            "GEO",
            evidence=f"missing: {', '.join(missing_full[:5])}" if missing_full else f"{len(routes)}/{len(routes)} routes bundled",
        )


def audit_geo_assets(result, dist, domain, group_dir=None, site=None):
    group_dir = group_dir or dist
    llms = dist / "llms.txt"
    full = dist / "llms-full.txt"
    llms_state = "PASS" if llms.is_file() and llms.stat().st_size > 200 else "FAIL"
    add_check(result, "llms-txt", "llms.txt GEO index", llms_state, 8, "GEO")
    full_state = "PASS" if full.is_file() and full.stat().st_size > 1500 else "WARN"
    add_check(result, "llms-full", "llms-full.txt context bundle", full_state, 6, "GEO")
    audit_llms_assets(result, site, dist, group_dir)
    robots = group_dir / "robots.txt"
    robots_text = robots.read_text(encoding="utf-8") if robots.is_file() else ""
    missing_agents = [agent for agent in REQUIRED_AI_CRAWLERS if not robots_agent_allowed(robots_text, agent)]
    add_check(
        result,
        "ai-crawlers",
        "Key AI search/citation crawlers are explicitly allowed",
        "PASS" if robots.is_file() and not missing_agents else "WARN",
        5,
        "GEO",
        evidence=f"missing: {', '.join(missing_agents[:6])}" if missing_agents else f"{len(REQUIRED_AI_CRAWLERS)} agents allowed",
    )
    product_pages = [x for x in result["pages"] if x["route"].startswith("/products/")]
    product_schema = all("Product" in x["structured_data_types"] for x in product_pages)
    add_check(result, "product-schema", "Product schema on every product page", "PASS" if product_schema else "FAIL", 10, "Structured data")
    article_pages = [
        x for x in result["pages"]
        if is_article_route(x["route"])
    ]
    article_schema = all("Article" in x["structured_data_types"] for x in article_pages)
    add_check(result, "article-schema", "Article schema on every article page", "PASS" if article_schema else "FAIL", 10, "Structured data")
    if article_pages:
        fields = [x.get("article_fields") or {} for x in article_pages]
        dates_ok = all(item.get("dates") for item in fields)
        author_ok = all(item.get("author") for item in fields)
        add_check(
            result,
            "article-dates",
            "Article schema carries publish and update dates",
            "PASS" if dates_ok else "FAIL",
            6,
            "GEO",
            evidence=f"{sum(1 for item in fields if item.get('dates'))}/{len(fields)} articles",
        )
        add_check(
            result,
            "article-author",
            "Article schema carries author and publisher",
            "PASS" if author_ok else "FAIL",
            6,
            "GEO",
            evidence=f"{sum(1 for item in fields if item.get('author'))}/{len(fields)} articles",
        )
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
        failed = [x for x in site["checks"] if x["status"] in ("FAIL", "WARN")]
        pending = [x for x in site["checks"] if x["status"] == "PENDING"]
        rows.append(
            f"<tr><td><b>{site['site']}</b></td><td style='color:{color};font-weight:700'>{site['score']}</td>"
            f"<td>{site['grade']}</td><td>{len(failed)} fail/warn · {len(pending)} pending</td></tr>"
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
