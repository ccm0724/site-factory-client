#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate and validate deterministic SEO/GEO artifacts for every site."""
import datetime as dt
import os
from html import escape, unescape
from pathlib import Path
import json
import re
import sys

BASE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE / "pipelines"))
from lib_yaml import load_yaml
from lib_langs import ui as lang_ui
from lib_sites import (
    ConfigError,
    plan_groups,
    public_path,
    site_base_path,
    site_dist_dir,
    site_url,
)
from lib_trust import (
    evaluate_trust,
    organization_schema,
    trust_fact_lines,
    trust_links_markdown,
    trust_view,
)


def apply_site_domain_overrides(cfg):
    """Allow deployment targets to override demo domains without editing site config."""
    for site in cfg["sites"]:
        env_name = "SITE_DOMAIN_OVERRIDE_" + site["id"].upper().replace("-", "_")
        domain = os.environ.get(env_name)
        if domain:
            site["domain"] = domain.split("://", 1)[-1].rstrip("/")


def main():
    state_dir = BASE / "state"
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    apply_site_domain_overrides(cfg)
    try:
        groups = plan_groups(cfg["sites"])
    except ConfigError as exc:
        raise SystemExit(f"SEO blocked: invalid site config: {exc}")
    qa = json.loads((state_dir / "qa_report.json").read_text(encoding="utf-8"))
    build = json.loads((state_dir / "build_report.json").read_text(encoding="utf-8"))
    if build.get("failures"):
        raise SystemExit("SEO blocked: previous build reported failures")

    sites = {site["id"]: site for site in cfg["sites"]}
    routes_by_site = build.get("routes", {})
    passed_by_site = {}
    for site_id, filename in qa.get("passed", []):
        passed_by_site.setdefault(site_id, []).append(filename)

    log = ["[05_seo] SEO/GEO assets:"]
    brand = _brand_name()
    for sid, site in sites.items():
        dst = site_dist_dir(site, BASE)
        if not dst.is_dir():
            raise SystemExit(f"SEO blocked: missing {dst.relative_to(BASE)}")
        routes = routes_by_site.get(sid)
        if not routes:
            raise SystemExit(f"SEO blocked: missing route manifest for {sid}")

        write_llms(dst, sid, site["lang"], site, passed_by_site.get(sid, []))
        write_llms_full(dst, sid, site["lang"], site, passed_by_site.get(sid, []))
        set_home_hreflang(dst, site, cfg["sites"], routes_by_site)
        enrich_home(dst, site, brand)
        enrich_articles(dst, sid, site, passed_by_site.get(sid, []))
        enrich_products(dst, sid, site, sites, routes_by_site)
        enrich_tools(dst, sid, site, sites, routes_by_site)
        switched = inject_language_switcher(dst, site, cfg["sites"], routes_by_site)
        validate_site(dst, site)
        log.append(
            f"  OK {sid}: base_path={site_base_path(site)} routes={len(routes)}, "
            f"llms.txt, canonical/hreflang gate, JSON-LD, 404"
            + (f", lang-switch={switched}" if switched else "")
        )

    # 每个发布组在组根目录写一份 sitemap.xml + robots.txt
    for group in groups:
        group_root = BASE / "dist" / group["id"]
        write_sitemap(group_root, group, cfg["sites"], routes_by_site)
        write_robots(group_root, group["domain"])
        log.append(
            f"  OK group {group['id']}: sitemap({len(group['sites'])} languages) + robots -> https://{group['domain']}/"
        )

    (state_dir / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))


def xml_text(value):
    return escape(str(value), quote=True)


def route_file(dst, route):
    """Map a site route ("/", "/about/", "/products/x/") to its built HTML file."""
    rel = str(route or "/").lstrip("/")
    if not rel:
        return Path(dst) / "index.html"
    if str(route).endswith("/"):
        return Path(dst) / rel / "index.html"
    return Path(dst) / rel


def html_has_noindex(html):
    head = html.split("</head>", 1)[0] if "</head>" in html else html
    return bool(re.search(r"<meta[^>]+robots[^>]+noindex", head, re.I))


def route_is_noindex(dst, route):
    path = route_file(dst, route)
    try:
        return html_has_noindex(path.read_text(encoding="utf-8"))
    except OSError:
        return False


def lang_badge(lang):
    return str(lang or "").replace("_", "-").split("-")[0].upper()


def inject_language_switcher(dst, site, sites, routes_by_site):
    """单域名多语言组：在页头注入可见语言切换器（同路由优先，目标语言没有该页则回其首页）。

    hreflang 只在 <head> 里，用户和爬虫都看不到页面级入口；可见切换器同时改善体验、内链与抓取。
    链接用 public_path（已含 /vi-vn/ 前缀），无需再做 base_path 改写。
    """
    group_root = site.get("group_root") or site["id"]
    peers = [
        s for s in sites
        if (s.get("group_root") or s["id"]) == group_root and s.get("domain") == site.get("domain")
    ]
    if len(peers) < 2:
        return 0
    routes = routes_by_site.get(site["id"]) or {}
    changed = 0
    for route in routes:
        if route in ("/404.html", "/404"):
            continue
        path = route_file(dst, route)
        if not path.is_file():
            continue
        html = path.read_text(encoding="utf-8")
        if 'class="lang-switch"' in html or '<nav class="menu"' not in html:
            continue
        items = []
        for peer in peers:
            peer_routes = routes_by_site.get(peer["id"]) or {}
            target_route = route if (peer["id"] == site["id"] or route in peer_routes) else "/"
            href = public_path(peer, target_route)
            code = str(peer["lang"]).replace("_", "-").split("-")[0].lower()
            current = ' aria-current="true"' if peer["id"] == site["id"] else ""
            items.append(
                f'<a href="{xml_text(href)}" hreflang="{xml_text(code)}" lang="{xml_text(code)}"{current}>'
                f'{xml_text(lang_badge(peer["lang"]))}</a>'
            )
        nav = '<nav class="lang-switch" aria-label="Language">' + "".join(items) + "</nav>\n    "
        path.write_text(html.replace('<nav class="menu"', nav + '<nav class="menu"', 1), encoding="utf-8")
        changed += 1
    return changed


def route_priority(route):
    if route == "/":
        return "1.0"
    if route.startswith("/products/"):
        return "0.9"
    if route.startswith("/tools/"):
        return "0.85"
    return "0.8"


def _route_candidates(route, sites_iter, routes_by_site):
    """Sites that actually built the equivalent route (cross-language/cross-domain)."""
    if route == "/":
        return [item for item in sites_iter if "/" in (routes_by_site.get(item["id"]) or {})]
    if route.startswith(("/products/", "/tools/")):
        return [
            item for item in sites_iter
            if route in (routes_by_site.get(item["id"]) or {})
        ]
    return []


def _x_default_site(route, current_site, candidates, sites_iter):
    """Multi-language single-domain group -> group root; country mode -> first site."""
    group_root = (current_site or {}).get("group_root")
    if (current_site or {}).get("group_size", 1) > 1 and group_root:
        group_members = [item for item in sites_iter if item.get("group_root") == group_root]
        for item in candidates:
            if item["id"] == group_root:
                return item
        for item in group_members:
            if item["id"] == group_root:
                return item
    return candidates[0]


def _alternate_links(route, group, all_sites, routes_by_site):
    """hreflang alternates for equivalent routes across languages/domains."""
    candidates = _route_candidates(route, all_sites, routes_by_site)
    if not candidates:
        return []
    links = [
        f'<xhtml:link rel="alternate" hreflang="{item["lang"].replace("_", "-")}" '
        f'href="{xml_text(site_url(item, route))}"/>'
        for item in candidates
    ]
    # Multi-language single-domain group: x-default is the group's root language.
    # Country-domain mode keeps the historic behaviour (first configured site).
    if len(group.get("sites") or []) > 1:
        default = next((x for x in candidates if x["id"] == group["id"]), candidates[0])
    else:
        default = candidates[0]
    links.append(
        f'<xhtml:link rel="alternate" hreflang="x-default" href="{xml_text(site_url(default, route))}"/>'
    )
    return links


def _html_hreflang_links(route, site, sites_iter, routes_by_site):
    """Reciprocal <link rel="alternate"> tags for one route (self included)."""
    candidates = _route_candidates(route, sites_iter, routes_by_site)
    if not candidates:
        return []
    links = [
        f'<link rel="alternate" hreflang="{item["lang"].replace("_", "-")}" '
        f'href="{site_url(item, route)}">'
        for item in candidates
    ]
    default = _x_default_site(route, site, candidates, sites_iter)
    links.append(
        f'<link rel="alternate" hreflang="x-default" href="{site_url(default, route)}">'
    )
    return links


def write_sitemap(dst, group, all_sites, routes_by_site):
    """Write one sitemap at the group root (all languages of the domain)."""
    rows = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" '
        'xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ]
    for site in group["sites"]:
        routes = routes_by_site.get(site["id"]) or {}
        site_dist = site_dist_dir(site, BASE)
        for route in sorted(routes):
            if route == "/404.html":
                continue
            # noindex 页面（例如未核验的信任页、占位告警页）不进 sitemap：告诉 Google 收录却禁止索引会互相矛盾
            if route_is_noindex(site_dist, route):
                continue
            url = site_url(site, route)
            lastmod = routes[route].get("lastmod") or dt.date.today().isoformat()
            links = _alternate_links(route, group, all_sites, routes_by_site)
            alternates = "".join(links)
            rows.append(
                "  <url>"
                f"<loc>{xml_text(url)}</loc>"
                + alternates +
                f"<lastmod>{xml_text(lastmod)}</lastmod>"
                "<changefreq>weekly</changefreq>"
                f"<priority>{route_priority(route)}</priority>"
                "</url>"
            )
    rows.append("</urlset>")
    (dst / "sitemap.xml").write_text("\n".join(rows) + "\n", encoding="utf-8")


# AI 搜索/引用/抓取代理：Google-Extended、OAI-SearchBot、Claude-SearchBot 等决定 AI 答案能否读取并引用本站。
# 名称核对自 ai-robots-txt/ai.robots.txt（MIT）；这里选择明确 Allow，方便 AI 搜索产品发现与引用内容。
AI_CRAWLERS_ALLOW = (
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
    "Amazonbot",
    "cohere-ai",
    "MistralAI-User",
    "meta-externalagent",
    "meta-externalfetcher",
    "Kimi-SearchBot",
    "Kimi-User",
    "GrokBot",
    "ExaSearchBot",
)


def write_robots(dst, domain):
    blocks = ["User-agent: *", "Allow: /", ""]
    for agent in AI_CRAWLERS_ALLOW:
        blocks.extend([f"User-agent: {agent}", "Allow: /", ""])
    blocks.append(f"Sitemap: https://{domain}/sitemap.xml")
    (dst / "robots.txt").write_text("\n".join(blocks) + "\n", encoding="utf-8")


def product_urls(catalog_path, sid):
    catalog = load_yaml(str(catalog_path))
    result = {}
    for product in catalog.get("products", []):
        visible = "*" in product.get("sites", ["*"]) or sid in product.get("sites", [])
        if visible and product.get("status", "active") == "active":
            result[product["sku"]] = product
    return result


def write_llms(dst, sid, lang, site, filenames):
    products = product_urls(BASE / "content" / "catalog.yaml", sid)
    brand = _brand_name()
    tagline = _profile_tagline(lang)
    ui = lang_ui(lang)
    lines = [
        f"# {brand}",
        "",
        f"> {tagline or ui.get('llms_tagline') or 'Product catalog, technical guides and resources for buyers.'}",
        "",
        f"## {ui.get('llms_products') or 'Products'}",
    ]
    product_names = {
        sku: item.get("i18n", {}).get(lang, {}).get("name", sku)
        for sku, item in products.items()
    }
    for sku, name in sorted(product_names.items()):
        lines.append(f"- [{name}]({site_url(site, f'/products/{sku}/')})")

    if filenames:
        lines.extend(["", "## Technical guides"])
        for filename in filenames:
            fm = frontmatter(BASE / "content" / "drafts" / sid / filename)
            if fm:
                title = fm.get("title", fm.get("slug", "guide"))
                lines.append(f"- [{title}]({site_url(site, '/' + fm['slug'] + '/')})")
    tools = _visible_tools(BASE / "content" / "tools.yaml", sid)
    if tools:
        lines.extend(["", "## Interactive tools"])
        for tool in tools:
            name = tool.get("i18n", {}).get(lang, {}).get("name", tool.get("id", "tool"))
            tool_route = "/tools/%s/" % tool["id"]
            lines.append(f"- [{name}]({site_url(site, tool_route)})")
    trust_links = trust_links_markdown(site, lang)
    if trust_links:
        heading = ui.get("trust_llms_heading") or "Company & verification"
        lines.extend(["", f"## {heading}", ""])
        lines.extend(trust_links)
    (dst / "llms.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_llms_full(dst, sid, lang, site, filenames):
    """A deterministic, fact-dense context bundle for AI crawlers."""
    products = product_urls(BASE / "content" / "catalog.yaml", sid)
    brand = _brand_name()
    suffix = lang_ui(lang).get("llms_full_suffix") or "Complete summary"
    lines = [
        f"# {brand} — {suffix}",
        "",
        f"Base URL: {site_url(site, '/')}",
        f"Language: {lang.replace('_', '-')}",
        "",
        "## Product specifications",
        "",
    ]
    for sku, product in sorted(products.items()):
        loc = product.get("i18n", {}).get(lang, {})
        bullets = loc.get("bullets", [])
        lines.extend([
            f"### {loc.get('name', sku)}",
            f"URL: {site_url(site, f'/products/{sku}/')}",
            f"SKU: {sku}",
            "Specifications:",
        ])
        lines.extend(f"- {bullet}" for bullet in bullets)
        lines.append("")
    lines.extend(["## Technical guides", ""])
    for filename in filenames:
        path = BASE / "content" / "drafts" / sid / filename
        fm = frontmatter(path)
        if not fm:
            continue
        lines.extend([
            f"### {fm.get('title', fm.get('slug', 'guide'))}",
            f"URL: {site_url(site, '/' + fm['slug'] + '/')}",
            f"Primary keyword: {fm.get('keyword', '')}",
            "",
            _markdown_body(path.read_text(encoding="utf-8")),
            "",
        ])
    tools = _visible_tools(BASE / "content" / "tools.yaml", sid)
    if tools:
        lines.extend(["## Interactive tools", ""])
        for tool in tools:
            copy = tool.get("i18n", {}).get(lang, {})
            lines.extend([
                f"### {copy.get('name', tool.get('id', 'tool'))}",
                f"URL: {site_url(site, '/tools/%s/' % tool['id'])}",
                f"Intent: {tool.get('intent', 'commercial calculation')}",
                f"Summary: {copy.get('summary', '')}",
                "Methodology:",
                *[f"- {item}" for item in copy.get("methodology", [])],
                "",
            ])
    # Verifiable company facts come only from the trust ledger; a real site with
    # an incomplete ledger carries a pending note so AI answers do not over-claim.
    ui = lang_ui(lang)
    trust_links = trust_links_markdown(site, lang)
    if trust_links:
        ev = evaluate_trust(site, BASE, dst)
        lines.extend(["", f"## {ui.get('trust_llms_heading') or 'Company & verification'}", ""])
        lines.extend(trust_links)
        lines.append("")
        lines.extend(
            trust_fact_lines(
                trust_view(site, BASE),
                lang,
                pending=(ev["mode"] != "demo" and not ev["complete"]),
            )
        )
        lines.append("")
    (dst / "llms-full.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


def set_home_hreflang(dst, site, sites, routes_by_site):
    path = dst / "index.html"
    html = path.read_text(encoding="utf-8")
    head_start = html.index("<head>")
    head_end = html.index("</head>", head_start)
    head = html[head_start:head_end]
    head = re.sub(r"\s*<link rel=\"alternate\" hreflang=\"[^\"]+\"[^>]*>", "", head, flags=re.I)
    group_members = [s for s in sites if s.get("group_root") == site.get("group_root")]
    if len(group_members) > 1:
        default_site = next(
            (s for s in group_members if s["id"] == site.get("group_root")), group_members[0]
        )
    else:
        default_site = sites[0]
    links = [f'<link rel="alternate" hreflang="x-default" href="{site_url(default_site, "/")}">']
    for item in sites:
        hreflang = item["lang"].replace("_", "-")
        links.append(
            f'<link rel="alternate" hreflang="{hreflang}" href="{site_url(item, "/")}">'
        )
    insertion = head.rstrip() + "\n" + "\n".join(links) + "\n"
    html = html[:head_start] + insertion + html[head_end:]
    path.write_text(html, encoding="utf-8")


def inject_before_head_close(html, snippet):
    if snippet in html:
        return html
    return html.replace("</head>", snippet + "\n</head>", 1)


def _profile():
    try:
        data = load_yaml(str(BASE / "content" / "profile.yaml"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _brand_name():
    """Brand suffix for SERP titles: profile.company.brand when present, else neutral fallback."""
    profile = _profile()
    company = profile.get("company") if isinstance(profile, dict) else None
    if isinstance(company, dict):
        brand = str(company.get("brand") or "").strip()
        if brand:
            return brand
    return "Brand"


def _profile_tagline(lang):
    """Short factual site tagline derived from profile positioning (never invented)."""
    profile = _profile()
    positioning = profile.get("positioning") if isinstance(profile, dict) else None
    if isinstance(positioning, dict):
        category = str(positioning.get("category") or "").strip()
        if category:
            return category
    company = profile.get("company") if isinstance(profile, dict) else None
    if isinstance(company, dict):
        return str(company.get("name_en") or company.get("name_zh") or "").strip()
    return ""


def _first_image_name(dst, stems=(), fallback=True):
    img_dir = dst / "img"
    if not img_dir.is_dir():
        return None
    candidates = sorted(
        p.name for p in img_dir.iterdir()
        if p.is_file() and p.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp")
    )
    for stem in stems:
        for name in candidates:
            if name.lower().startswith(stem):
                return name
    return candidates[0] if (fallback and candidates) else None


def enrich_home(dst, site, brand="Brand"):
    path = dst / "index.html"
    html = path.read_text(encoding="utf-8")
    home_title = site.get("home_title")
    html = normalize_head_metadata(html, home_title, brand=brand)
    home_url = site_url(site, "/")
    if not re.search(r'"@type"\s*:\s*"Organization"', html):
        # Organization JSON-LD is assembled from the trust ledger: only populated
        # fields are emitted, and @id matches the reference used by trust pages.
        logo = _first_image_name(dst, stems=("logo",), fallback=False)
        logo_url = site_url(site, f"/img/{logo}") if logo else ""
        org = organization_schema(
            trust_view(site, BASE),
            brand,
            home_url,
            logo_url=logo_url,
            languages=[site["lang"].replace("_", "-")],
        )
        html = inject_before_head_close(
            html,
            f'<script type="application/ld+json">{json.dumps(org, ensure_ascii=False)}</script>',
        )
    if 'property="og:image"' not in html:
        og_image = _first_image_name(dst, stems=("banner", "hero"))
        if og_image:
            html = html.replace(
                "</title>",
                f'</title>\n<meta property="og:image" content="{site_url(site, f"/img/{og_image}")}">',
                1,
            )
    required_social = ('property="og:title"', 'property="og:description"', 'property="og:url"', 'name="twitter:card"')
    if not all(marker in html for marker in required_social):
        title = page_title(html)
        description_match = re.search(r'<meta name="description" content="([^"]+)"', html, re.I)
        description = description_match.group(1) if description_match else title
        social = (
            f'<meta property="og:url" content="{home_url}">\n'
            f'<meta property="og:title" content="{escape(title, quote=True)}">\n'
            f'<meta property="og:description" content="{escape(description, quote=True)}">\n'
            '<meta name="twitter:card" content="summary_large_image">\n'
            f'<meta name="twitter:title" content="{escape(title, quote=True)}">'
        )
        if og_image:
            social += f'\n<meta name="twitter:image" content="{site_url(site, f"/img/{og_image}")}">'
        html = inject_before_head_close(html, social)
    path.write_text(html, encoding="utf-8")


def page_title(html):
    """Read the complete title value, including long truncated titles.

    Titles that already hit the SERP length limit do not carry the brand suffix.
    Matching only on ``|`` previously turned every one of those pages into the
    default brand title, causing network-wide duplicate titles.
    """
    match = re.search(r"<title>(.*?)</title>", html, re.I | re.S)
    if not match:
        return "Brand"
    return unescape(match.group(1)).strip()


def normalize_head_metadata(html, title_override=None, brand=None):
    """Keep SERP titles and descriptions within compact, readable limits."""
    title = title_override or page_title(html)
    brand = str(brand or _brand_name() or "").strip()
    # The neutral placeholder is not a real brand: never append it to titles.
    if brand.lower() == "brand":
        brand = ""
    title_suffix = f" | {brand}" if brand else ""
    # Never append the brand twice (e.g. skeleton titles that already start with it).
    if not title_suffix or (title and brand.lower() in title.lower()):
        normalized_title = title
    else:
        normalized_title = title + title_suffix if len(title) + len(title_suffix) <= 70 else within_chars(title, 70)
    html = re.sub(
        r"<title>.*?</title>",
        lambda _: f"<title>{escape(normalized_title, quote=True)}</title>",
        html,
        count=1,
        flags=re.I | re.S,
    )
    match = re.search(r'<meta name="description" content="([^"]*)"', html, re.I)
    description = within_chars(match.group(1) if match else title, 155)
    replacement = f'<meta name="description" content="{escape(description, quote=True)}"'
    if match:
        html = html[:match.start()] + replacement + html[match.end():]
    else:
        html = html.replace("</title>", f"</title>\n{replacement}>", 1)
    return html


def within_chars(value, limit):
    value = " ".join((value or "").split())
    return value if len(value) <= limit else value[: limit - 1].rstrip() + "…"


def enrich_articles(dst, sid, site, filenames):
    slugs = {frontmatter(BASE / "content" / "drafts" / sid / fn)["slug"]: fn for fn in filenames}
    ignored = {"img", "products", "video"}
    for route_dir in dst.iterdir():
        if not route_dir.is_dir() or route_dir.name in ignored or route_dir.name not in slugs:
            continue
        path = route_dir / "index.html"
        if not path.exists():
            continue
        html = path.read_text(encoding="utf-8")
        html = normalize_head_metadata(html, brand=_brand_name())
        title = page_title(html)
        url = site_url(site, f"/{route_dir.name}/")
        source = BASE / "content" / "drafts" / sid / slugs[route_dir.name]
        source_fm = frontmatter(source)
        published = source_fm.get("date") or dt.date.fromtimestamp(source.stat().st_mtime).isoformat()
        brand_name = _brand_name()
        view = trust_view(site, BASE)
        og_image = _first_image_name(dst)
        article = {
            "@context": "https://schema.org",
            "@type": "Article",
            "headline": title,
            "inLanguage": site["lang"].replace("_", "-"),
            "url": url,
            "datePublished": published,
            "dateModified": dt.date.fromtimestamp(source.stat().st_mtime).isoformat(),
            "author": {"@type": "Organization", "name": brand_name, "url": site_url(site, "/")},
            "publisher": {
                "@type": "Organization",
                "@id": site_url(site, "/") + "#organization",
                "name": brand_name,
                "url": site_url(site, "/"),
            },
            "mainEntityOfPage": url,
        }
        # 富结果/AI 引用：Article 带 image（Google 图文摘要要求）、关键词与栏目
        if og_image:
            article["image"] = [site_url(site, f"/img/{og_image}")]
        kw_value = source_fm.get("keyword") or ""
        if kw_value:
            article["keywords"] = kw_value
        section_value = source_fm.get("cluster") or source_fm.get("topic_cluster") or source_fm.get("intent") or ""
        if section_value:
            article["articleSection"] = section_value
        if view["team"]:
            lead = view["team"][0]
            article["reviewedBy"] = {
                "@type": "Person",
                "name": lead["name"],
                **({"jobTitle": lead["role"]} if lead["role"] else {}),
            }
        breadcrumb = breadcrumb_json(site, title, url)
        html = inject_before_head_close(
            html,
            f'<script type="application/ld+json">{json.dumps(article, ensure_ascii=False)}</script>'
            f'<script type="application/ld+json">{json.dumps(breadcrumb, ensure_ascii=False)}</script>',
        )
        image_meta = ""
        if og_image:
            image_url = site_url(site, f"/img/{og_image}")
            image_meta = (
                f'<meta property="og:image" content="{image_url}">\n'
                f'<meta name="twitter:image" content="{image_url}">\n'
            )
        html = html.replace(
            "</title>",
            f'</title>\n<meta property="og:url" content="{url}">\n'
            '<meta name="twitter:card" content="summary_large_image">\n'
            f'<meta name="twitter:title" content="{escape(title, quote=True)}">\n'
            + image_meta,
            1,
        )
        path.write_text(html, encoding="utf-8")


def breadcrumb_json(site, name, url):
    home_label = lang_ui(site["lang"]).get("home_label") or "Home"
    return {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": home_label, "item": site_url(site, "/")},
            {"@type": "ListItem", "position": 2, "name": name, "item": url},
        ],
    }


def enrich_products(dst, sid, site, sites, routes_by_site):
    products_root = dst / "products"
    if not products_root.is_dir():
        return
    all_sites = list(sites.values()) if isinstance(sites, dict) else list(sites)
    for sku_dir in products_root.iterdir():
        path = sku_dir / "index.html"
        if not sku_dir.is_dir() or not path.exists():
            continue
        html = path.read_text(encoding="utf-8")
        route = f"/products/{sku_dir.name}/"
        url = site_url(site, route)
        crumb = breadcrumb_json(site, sku_dir.name, url)
        html = inject_before_head_close(
            html,
            f'<script type="application/ld+json">{json.dumps(crumb, ensure_ascii=False)}</script>',
        )
        head_start = html.index("<head>")
        head_end = html.index("</head>", head_start)
        head = html[head_start:head_end]
        head = re.sub(r"\s*<link rel=\"alternate\" hreflang=\"[^\"]+\"[^>]*>", "", head, flags=re.I)
        alternates = _html_hreflang_links(route, site, all_sites, routes_by_site)
        head = head.rstrip() + "\n" + "\n".join(alternates) + "\n"
        html = html[:head_start] + head + html[head_end:]
        path.write_text(html, encoding="utf-8")


def enrich_tools(dst, sid, site, sites, routes_by_site):
    """Add reciprocal hreflang links to equivalent tool pages."""
    tools_root = dst / "tools"
    if not tools_root.is_dir():
        return
    all_sites = list(sites.values()) if isinstance(sites, dict) else list(sites)
    targets = [(tools_root / "index.html", "")]
    targets.extend(
        (tool_dir / "index.html", tool_dir.name)
        for tool_dir in tools_root.iterdir()
        if tool_dir.is_dir() and (tool_dir / "index.html").exists()
    )
    for path, tool_name in targets:
        if not path.exists():
            continue
        html = path.read_text(encoding="utf-8")
        head_start = html.index("<head>")
        head_end = html.index("</head>", head_start)
        head = html[head_start:head_end]
        head = re.sub(r"\s*<link rel=\"alternate\" hreflang=\"[^\"]+\"[^>]*>", "", head, flags=re.I)
        route = f"/tools/{tool_name}/" if tool_name else "/tools/"
        links = _html_hreflang_links(route, site, all_sites, routes_by_site)
        if links:
            head = head.rstrip() + "\n" + "\n".join(links) + "\n"
        html = html[:head_start] + head + html[head_end:]
        path.write_text(html, encoding="utf-8")


def _visible_tools(path, sid):
    if not path.exists():
        return []
    tools = load_yaml(str(path)).get("tools", [])
    return [
        tool for tool in tools
        if tool.get("status") == "active"
        and ("*" in (tool.get("sites") or []) or sid in (tool.get("sites") or []))
    ]


def validate_site(dst, site):
    if not (dst / "404.html").is_file():
        raise SystemExit(f"SEO gate failed: {dst.name}/404.html missing")
    for path in dst.rglob("*.html"):
        if path.name.startswith("google") and path.name.endswith(".html"):
            continue
        html = path.read_text(encoding="utf-8")
        checks = {
            "doctype": len(re.findall(r"<!DOCTYPE html>", html, re.I)) == 1,
            "html": len(re.findall(r"<html(?:\s|>)", html, re.I)) == 1,
            "head": len(re.findall(r"<head(?:\s|>)", html, re.I)) == 1,
            "body": len(re.findall(r"<body(?:\s|>)", html, re.I)) == 1,
            "canonical": len(re.findall(r"<link[^>]+rel=[\"']canonical[\"']", html, re.I)) == 1,
        }
        if not all(checks.values()):
            failed = ",".join(name for name, ok in checks.items() if not ok)
            raise SystemExit(f"SEO gate failed: {path} ({failed})")
        for href in re.findall(r"(?:href|src)=\"([^\"]+)\"", html, re.I):
            low = href.lower()
            if low.startswith("javascript:"):
                raise SystemExit(f"SEO gate failed: unsafe URL {href} in {path}")
            # 历史模板把 favicon 内联为 data:image/svg+xml；自包含图标无害，其他 data:
            # （text/html、脚本载荷等）一律拦截。新模板已改为真实文件 /favicon.svg。
            if low.startswith("data:") and not low.startswith("data:image/svg+xml"):
                raise SystemExit(f"SEO gate failed: unsafe URL {href} in {path}")


def frontmatter(path):
    text = path.read_text(encoding="utf-8")
    match = re.match(r"^---\n(.*?)\n---", text, re.S)
    if not match:
        return {}
    result = {}
    for line in match.group(1).splitlines():
        item = re.match(r"^([\w-]+):\s*(.*)$", line)
        if item:
            result[item.group(1)] = item.group(2).strip().strip("\"'")
    return result


def _markdown_body(text):
    match = re.match(r"^---\n.*?\n---\n(.*)$", text, re.S)
    return match.group(1).strip() if match else text.strip()


if __name__ == "__main__":
    main()
