#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
04_build.py — 静态构建（把文章页织进样板站骨架）

策略（重要设计决策）：
  不重新发明模板系统 —— 直接以两个样板站的 index.html 为"母版"：
  1. 复制样板站全部资产到 dist/<site>/
  2. 从母版中切出页头/页脚（以 header.nav 结束、footer 开始为界）
  3. 每篇文章 = 母版头 + 文章正文(套站内既有样式) + 首页入口(文章列表区插进母版) + 母版脚
  4. 首页 index.html 在 FAQ 区前插入「文章列表区块」（两套模板各自的视觉语言）

好处：新增页与样板站 100% 同风格（用户认可的设计系统），且构建器零模板依赖。
"""
import ast
import html as html_lib
import os, re, sys, json, shutil, tempfile, uuid, datetime as dt

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml
from lib_sites import ConfigError, plan_groups, remove_tree, site_base_path, site_url, site_dist_dir
from lib_langs import all_contact_anchors, all_ui, anchors, dir_attr, ui as lang_ui
from lib_trust import (
    TRUST_ROUTES,
    evaluate_trust as evaluate_site_trust,
    trust_page_title,
    trust_route_label,
    trust_view,
)

# 建站骨架：第二屏「关键事实条」标记区块（内容由 content/site-facts.yaml 渲染）
TRUST_STRIP_RE = re.compile(
    r"<!--\s*SKELETON:TRUST_STRIP:START.*?-->.*?<!--\s*SKELETON:TRUST_STRIP:END\s*-->",
    re.S,
)


def _esc(value):
    return html_lib.escape(str(value if value is not None else ""), quote=True)


def _normalize_fact_value(raw):
    """事实条值清洗：把 'Годовая мощность: 3 млн комплектов' 这类「标签: 数值」还原为短数值；
    ISO 9001:2015 这类标准号保持原样。与 scripts/client_setup.mjs normalizeFactValue 同规则。"""
    value = re.sub(r"\s+", " ", str(raw if raw is not None else "")).strip()
    m = re.match(r"^([^:：]{3,42})[:：]\s*(.{2,42})$", value)
    if not m:
        return value
    left, right = m.group(1).strip(), m.group(2).strip()
    if re.match(r"^(iso|ce|gb|iec|en|astm|din|api|ul|rohs|reach|fda)\b", left, re.I):
        return value
    if not re.search(r"[A-Za-zА-Яа-яЁё\u4e00-\u9fff]{3}", left):
        return value
    if not re.search(r"[0-9A-Za-zА-Яа-яЁё]", right):
        return value
    return right


def _clean_company_name(value, brand):
    """对外 JSON-LD 的公司名必须是纯拉丁公司名：抓到中文站标题时退回品牌名。"""
    v = re.sub(r"\s+", " ", str(value if value is not None else "")).strip()
    if not v:
        return brand
    if re.search(r"[\u4e00-\u9fff]", v):
        return brand
    if len(v) > 90:
        return brand
    return v


def _load_site_facts(base=None):
    """Load content/site-facts.yaml → {site_id: entry}; tolerant when the file is absent."""
    path = os.path.join(base or BASE, "content", "site-facts.yaml")
    if not os.path.isfile(path):
        return {}
    try:
        data = load_yaml(path)
    except Exception:
        return {}
    sites = data.get("sites") if isinstance(data, dict) else None
    return sites if isinstance(sites, dict) else {}


def _render_trust_strip(site, entry):
    """Render trust-strip cards (lead time / capacity / certification / response) from facts."""
    if not isinstance(entry, dict):
        return ""
    items = entry.get("trust_strip") or []
    cards = []
    for item in items:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        value = _normalize_fact_value(item.get("value") or "")
        label = str(item.get("label") or "").strip()
        if not key or not value:
            continue
        value_html = f'<b class="is-long">{_esc(value)}</b>' if len(value) > 16 else f"<b>{_esc(value)}</b>"
        cards.append(
            f'<div class="stat rv" data-fact="{_esc(key)}">{value_html}<span>{_esc(label)}</span></div>'
        )
    if not cards:
        return ""
    strip_class = str(entry.get("strip_class") or "stats")
    aria_label = str(entry.get("strip_aria_label") or "Key factory facts")
    body = "\n".join("    " + card for card in cards)
    return (
        f'<!-- SKELETON:TRUST_STRIP:START (rendered from content/site-facts.yaml by 04_build.py) -->\n'
        f'<div class="{_esc(strip_class)}" data-skeleton="trust-strip" aria-label="{_esc(aria_label)}">\n'
        f'  <div class="wrap">\n{body}\n  </div>\n</div>\n'
        f'<!-- SKELETON:TRUST_STRIP:END -->'
    )


def _load_seo_overrides(base=None):
    """Route-level SEO overrides written by scripts/seo_apply_reviews.mjs (or by hand).

    File: content/seo-overrides.yaml
      sites:
        <site-id>:
          - route: /slug/
            title: "..."
            description: "..."
    Only title/description are honoured; unknown/broken entries are ignored.
    """
    path = os.path.join(base or BASE, "content", "seo-overrides.yaml")
    if not os.path.isfile(path):
        return {}
    try:
        data = load_yaml(path) or {}
    except Exception:
        return {}
    sites = data.get("sites") if isinstance(data, dict) else None
    result = {}
    if not isinstance(sites, dict):
        return {}
    for sid, entries in sites.items():
        if not isinstance(entries, list):
            continue
        by_route = {}
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            route = str(entry.get("route") or "").strip()
            if not route.startswith("/"):
                continue
            if not route.endswith("/"):
                route += "/"
            item = {}
            title = " ".join(str(entry.get("title") or "").split())
            desc = " ".join(str(entry.get("description") or "").split())
            if title:
                item["title"] = title
            if desc:
                item["description"] = desc
            if item:
                by_route[route] = item
        if by_route:
            result[sid] = by_route
    return result


def _apply_seo_overrides(dst, site_id, overrides=None):
    """Post-process built HTML: replace <title>, meta description, og/twitter description."""
    if overrides is None:
        overrides = _load_seo_overrides()
    entries = (overrides or {}).get(site_id) or {}
    applied = 0
    for route, item in entries.items():
        rel = route.strip("/")
        page = os.path.join(dst, "index.html") if not rel else os.path.join(dst, *rel.split("/"), "index.html")
        if not os.path.isfile(page):
            continue
        html = open(page, encoding="utf-8").read()
        updated = html
        title = item.get("title")
        desc = item.get("description")
        if title:
            updated = re.sub(
                r"<title>.*?</title>",
                lambda _m: f"<title>{_esc(title)}</title>",
                updated,
                count=1,
                flags=re.S,
            )
        if desc:
            esc = _esc(desc)
            for pattern in (
                r'(<meta\s+name=["\']description["\']\s+content=["\'])[^"\']*(["\'])',
                r'(<meta\s+property=["\']og:description["\']\s+content=["\'])[^"\']*(["\'])',
                r'(<meta\s+name=["\']twitter:description["\']\s+content=["\'])[^"\']*(["\'])',
            ):
                updated = re.sub(pattern, lambda m, _e=esc: m.group(1) + _e + m.group(2), updated, count=1, flags=re.I)
        if updated != html:
            open(page, "w", encoding="utf-8").write(updated)
            applied += 1
    return applied


def _inject_trust_strip(html_text, site, site_facts):
    """Replace the marked trust-strip region with YAML-driven cards (idempotent)."""
    if not TRUST_STRIP_RE.search(html_text or ""):
        return html_text
    rendered = _render_trust_strip(site, (site_facts or {}).get(site))
    if not rendered:
        return html_text
    return TRUST_STRIP_RE.sub(lambda _m: rendered, html_text, count=1)

def _ops_lead_url():
    """Inquiry endpoint: OPS_LEAD_URL env, else state/infra.json (ops_base_url + /lead)."""
    explicit = (os.environ.get("OPS_LEAD_URL") or "").strip()
    if explicit:
        return explicit
    try:
        infra_path = os.path.join(BASE, "state", "infra.json")
        with open(infra_path, encoding="utf-8") as fh:
            infra = json.load(fh)
        base = str(infra.get("ops_base_url") or "").strip().rstrip("/")
        if base:
            return base + "/lead"
    except Exception:
        pass
    return ""


def apply_site_domain_overrides(cfg):
    """Allow deployment targets to override demo domains without editing site config."""
    for site in cfg["sites"]:
        env_name = "SITE_DOMAIN_OVERRIDE_" + site["id"].upper().replace("-", "_")
        domain = os.environ.get(env_name)
        if domain:
            site["domain"] = domain.split("://", 1)[-1].rstrip("/")


def _prefix_base_path_in_html(text, domain, base_path):
    """Prefix root-relative links and absolute site URLs for a subdirectory site.

    The page builders always emit root-site HTML (links like "/", "/products/x/",
    "https://domain/..."); secondary languages under /vi-vn/ are rewritten here in
    one deterministic pass, so all generators stay mode-agnostic.
    """
    if not base_path or base_path == "/":
        return text
    segment = base_path.strip("/")
    esc_seg = re.escape(segment)
    esc_dom = re.escape(str(domain or ""))
    prefix = base_path
    if esc_dom:
        text = re.sub(
            rf"(https?://{esc_dom})/(?!{esc_seg}/)",
            lambda m: m.group(1) + prefix,
            text,
            flags=re.I,
        )
    text = re.sub(
        rf"""(\b(?:href|src|action|poster)=["'])/(?!/|{esc_seg}/)""",
        lambda m: m.group(1) + prefix,
        text,
        flags=re.I,
    )

    def _fix_srcset(match):
        value = re.sub(
            rf"(^|,\s*)/(?!/|{esc_seg}/)",
            lambda mm: mm.group(1) + prefix,
            match.group(2),
        )
        return match.group(1) + value + match.group(3)

    text = re.sub(r"""(\bsrcset=["'])([^"']*)(["'])""", _fix_srcset, text, flags=re.I)
    text = re.sub(
        rf"""url\(([""']?)/(?!/|{esc_seg}/)""",
        lambda m: "url(" + m.group(1) + prefix,
        text,
        flags=re.I,
    )
    return text


def _rewrite_site_base(dst, domain, base_path):
    """Rewrite every built HTML file in a secondary language subtree."""
    if not base_path or base_path == "/":
        return 0
    changed = 0
    for root_dir, _dirs, files in os.walk(dst):
        for name in files:
            if not name.lower().endswith((".html", ".htm")):
                continue
            path = os.path.join(root_dir, name)
            with open(path, encoding="utf-8") as fh:
                html_text = fh.read()
            updated = _prefix_base_path_in_html(html_text, domain, base_path)
            if updated != html_text:
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(updated)
                changed += 1
    return changed


def main():
    state_dir = os.path.join(BASE, "state")
    dist_root = os.path.join(BASE, "dist")
    log = ["[04_build] 静态构建："]
    failures = []
    routes = {}
    trust_reports = {}

    cfg = load_yaml(os.path.join(BASE, "sites.config.yaml"))
    apply_site_domain_overrides(cfg)
    try:
        groups = plan_groups(cfg["sites"])
    except ConfigError as exc:
        print(f"[04_build] 站点配置有误：\n{exc}", file=sys.stderr)
        raise SystemExit(1)
    group_by_root = {group["id"]: group for group in groups}
    # Multi-language single-domain groups build inside a staging dir first, then
    # swap atomically into dist/<root_id>/ after every language succeeded.
    staging_dirs = {}
    for group in groups:
        if len(group["sites"]) > 1:
            os.makedirs(dist_root, exist_ok=True)
            staging_dirs[group["id"]] = os.path.join(
                dist_root, f".{group['id']}.staging-{uuid.uuid4().hex[:8]}"
            )
    ordered_sites = []
    for group in groups:
        root = group["root"]
        ordered_sites.append(root)
        ordered_sites.extend(s for s in group["sites"] if s["id"] != root["id"])
    mode_note = "-- 国别/独立域名模式" if all(len(g["sites"]) == 1 for g in groups) else "-- 含单域名语言子目录组"
    log.append(f"  {mode_note}：{len(groups)} 个发布组 / {len(ordered_sites)} 个语言站点")
    ops_lead_url = _ops_lead_url()
    tools_cfg = load_yaml(os.path.join(BASE, "content", "tools.yaml"))
    profile = load_yaml(os.path.join(BASE, "content", "profile.yaml"))
    site_facts = _load_site_facts(BASE)
    qa = json.load(open(os.path.join(state_dir, "qa_report.json"), encoding="utf-8"))
    passed = qa.get("passed", [])

    # 按站聚合过审文章
    by_site = {}
    for site_id, fn in passed:
        by_site.setdefault(site_id, []).append(fn)

    tool_failures = _validate_tool_registry(tools_cfg, profile)
    failures.extend(tool_failures)

    built = []
    for site in ordered_sites:
        sid = site["id"]
        group = group_by_root.get(site.get("group_root") or sid) or {"id": sid, "sites": [site]}
        base_path = site_base_path(site)
        if len(group["sites"]) > 1:
            output_root = staging_dirs[group["id"]]
        else:
            output_root = os.path.join(dist_root, group["id"])
        dst = os.path.join(output_root, base_path.strip("/")) if base_path != "/" else output_root
        src = os.path.normpath(os.path.join(BASE, "sites", sid))

        # 1. 先复制到同级临时目录，校验可构建后再整体切换，避免半成品站点。
        if not os.path.isdir(src):
            failures.append(f"{sid}: source template missing")
            continue
        try:
            _replace_tree(src, dst)
        except Exception as exc:
            failures.append(f"{sid}: template copy failed: {exc}")
            continue

        idx_path = os.path.join(dst, "index.html")
        tpl = open(idx_path, encoding="utf-8").read()
        tpl = re.sub(
            r'(<link[^>]+rel=["\']canonical["\'][^>]+href=["\'])[^"\']+(["\'])',
            rf'\1https://{site["domain"]}/\2',
            tpl,
            count=1,
            flags=re.I,
        )
        tpl = _inject_trust_strip(tpl, sid, site_facts)
        tpl = _add_trust_footer_links(tpl, site["lang"])
        open(idx_path, "w", encoding="utf-8").write(tpl)

        # 2. 切母版：只取 body 内的页头/页脚片段。完整 html/head/body 由内页模板自己生成，
        # 避免出现双 html/head/body 和继承首页 canonical/hreflang。
        head_m = re.search(r"^(.*?)</header>", tpl, re.S)
        foot_m = re.search(r"<footer.*", tpl, re.S)
        body_m = re.search(r"<body[^>]*>", tpl, re.I)
        if not head_m or not foot_m or not body_m or body_m.end() > head_m.end():
            failures.append(f"{sid}: template header/footer/body boundary missing")
            continue
        foot_raw = tpl[foot_m.start():]
        foot_end = foot_raw.find("</footer>")
        head_assets = _template_head_assets(tpl[:body_m.end()])
        head = _fix_inner_nav_anchors(tpl[body_m.end():head_m.end()] + "\n")
        foot = foot_raw[:foot_end + len("</footer>")]
        foot = _fix_inner_nav_anchors(_add_trust_footer_links(foot, site["lang"]))

        posts = by_site.get(sid, [])
        domain = site["domain"]
        lang = site["lang"]
        visible_tools = _tools_for_site(tools_cfg.get("tools", []), sid)
        site_routes = {
            "/": {
                "source": idx_path,
                "lastmod": dt.date.fromtimestamp(os.path.getmtime(os.path.join(src, "index.html"))).isoformat(),
            }
        }

        # 3. 逐篇构建文章页：先读全部稿件元数据，用于生成「相关文章」内链
        site_products = _site_products(sid, lang)
        product_links = [
            {"sku": prod["sku"], "name": ploc.get("name", prod["sku"]), "tag": ploc.get("tag", "")}
            for prod, ploc in site_products
        ]
        articles_meta = []
        for fn in posts:
            p = os.path.join(BASE, "content", "drafts", sid, fn)
            md = open(p, encoding="utf-8").read()
            fm, body = _split_md(md)
            if not fm:
                continue
            slug = fm["slug"]
            title = fm.get("title", slug)
            kw = fm.get("keyword", "")
            # 日期来自稿件元数据或源稿 mtime，绝不随重建日期漂移。
            date = fm.get("date") or dt.date.fromtimestamp(os.path.getmtime(p)).isoformat()
            articles_meta.append({
                "path": p, "fm": fm, "body": body, "slug": slug,
                "title": title, "kw": kw, "date": date,
            })
        articles_sorted = sorted(articles_meta, key=lambda a: str(a["date"]), reverse=True)
        cards = []
        for art in articles_meta:
            rel_articles = [
                {"slug": o["slug"], "title": o["title"], "date": o["date"]}
                for o in articles_sorted
                if o["slug"] != art["slug"]
            ][:3]
            art_html = _article_page(
                head, foot, head_assets, art["fm"], art["body"], sid, lang, domain, art["date"],
                related_articles=rel_articles, related_products=product_links[:2],
            )
            out = os.path.join(dst, art["slug"], "index.html")
            os.makedirs(os.path.dirname(out), exist_ok=True)
            open(out, "w", encoding="utf-8").write(art_html)
            cards.append({"slug": art["slug"], "title": art["title"], "kw": art["kw"],
                          "date": art["date"], "desc": _excerpt(art["body"], 150)})
            built.append(f"{sid}/{art['slug']}/")
            site_routes[f"/{art['slug']}/"] = {
                "source": art["path"],
                "lastmod": art["date"],
            }

        # 4. 首页插入文章列表区（FAQ 区前）+ 文章归档页 /blog/（旧文章不做孤岛）
        if cards:
            list_sec = _posts_section(cards, sid, lang, total=len(cards))
            anchor = _faq_anchor(tpl)
            if anchor:
                new_idx = tpl.replace(anchor, list_sec + anchor, 1)
                open(idx_path, "w", encoding="utf-8").write(new_idx)
                log.append(f"  ✓ {sid}: {len(cards)} 篇文章页 + 首页文章区")
            else:
                failures.append(f"{sid}: FAQ anchor missing; homepage article list not inserted")
            blog_cards = [
                {"slug": c["slug"], "title": c["title"], "date": c["date"], "desc": c["desc"]}
                for c in sorted(cards, key=lambda c: str(c["date"]), reverse=True)
            ]
            blog_html = _blog_index_page(head, foot, head_assets, blog_cards, sid, lang, domain)
            out_blog = os.path.join(dst, "blog", "index.html")
            os.makedirs(os.path.dirname(out_blog), exist_ok=True)
            open(out_blog, "w", encoding="utf-8").write(blog_html)
            built.append(f"{sid}/blog/")
            site_routes["/blog/"] = {
                "source": os.path.join(dst, "blog", "index.html"),
                "lastmod": max(str(c["date"]) for c in blog_cards),
            }
            log.append(f"  ✓ {sid}: 文章归档页 /blog/（{len(blog_cards)} 篇）")
        else:
            log.append(f"  · {sid}: 本轮无过审文章，首页保持")

        # 4.5 产品目录渲染：按 catalog.yaml 重绘产品区（上下架/站点可见性在此生效）
        idx_html = open(idx_path, encoding="utf-8").read()
        idx_html, cat_stat, vis_products = _render_catalog(idx_html, sid, lang)
        open(idx_path, "w", encoding="utf-8").write(idx_html)
        log.append(f"  ✓ {sid}: 产品目录渲染 {cat_stat}")
        catalog_path = os.path.join(BASE, "content", "catalog.yaml")
        catalog_mod = dt.date.fromtimestamp(os.path.getmtime(catalog_path)).isoformat()

        # 4.5b 产品内页：/products/<sku>/（复用文章页头脚 + 规格表 + Product JSON-LD + 相关产品/文章内链）
        product_names = {prod["sku"]: ploc.get("name", prod["sku"]) for prod, ploc in site_products}
        product_tags = {prod["sku"]: ploc.get("tag", "") for prod, ploc in site_products}
        recent_cards = [
            {"slug": c["slug"], "title": c["title"], "date": c["date"]}
            for c in sorted(cards, key=lambda c: str(c["date"]), reverse=True)
        ]
        for p in vis_products:
            loc = p.get("i18n", {}).get(lang)
            if not loc:
                continue
            others = [
                {"sku": other["sku"], "name": product_names.get(other["sku"], other["sku"]),
                 "tag": product_tags.get(other["sku"], "")}
                for other, _oloc in site_products
                if other["sku"] != p["sku"]
            ][:3]
            out = os.path.join(dst, "products", p["sku"], "index.html")
            os.makedirs(os.path.dirname(out), exist_ok=True)
            open(out, "w", encoding="utf-8").write(
                _product_page(
                    head, foot, head_assets, p, loc, sid, lang, domain, profile,
                    related_products=others, related_articles=recent_cards[:2],
                )
            )
            built.append(f"{sid}/products/{p['sku']}/")
            site_routes[f"/products/{p['sku']}/"] = {
                "source": catalog_path,
                "lastmod": catalog_mod,
            }
        log.append(f"  ✓ {sid}: 产品内页 {len(vis_products)} 个")

        # 4.5c Programmatic tool pages: industry-neutral registry + static local calculation.
        if visible_tools:
            runtime_path = tools_cfg.get("runtime", "/assets/site-factory-tools.js").lstrip("/")
            runtime_source = os.path.join(BASE, runtime_path)
            if not os.path.isfile(runtime_source):
                failures.append(f"{sid}: tool runtime missing: {runtime_path}")
            else:
                os.makedirs(os.path.join(dst, "assets"), exist_ok=True)
                shutil.copy2(runtime_source, os.path.join(dst, runtime_path))
                tools_index = _tools_index_page(
                    head, foot, head_assets, visible_tools, tools_cfg, profile, sid, lang, domain
                )
                os.makedirs(os.path.join(dst, "tools"), exist_ok=True)
                open(os.path.join(dst, "tools", "index.html"), "w", encoding="utf-8").write(tools_index)
                built.append(f"{sid}/tools/")
                site_routes["/tools/"] = {
                    "source": os.path.join(BASE, "content", "tools.yaml"),
                    "lastmod": dt.date.fromtimestamp(os.path.getmtime(os.path.join(BASE, "content", "tools.yaml"))).isoformat(),
                }
                for tool in visible_tools:
                    out = os.path.join(dst, "tools", tool["id"], "index.html")
                    os.makedirs(os.path.dirname(out), exist_ok=True)
                    open(out, "w", encoding="utf-8").write(
                        _tool_page(head, foot, head_assets, tool, tools_cfg, profile, sid, lang, domain)
                    )
                    built.append(f"{sid}/tools/{tool['id']}/")
                    site_routes[f"/tools/{tool['id']}/"] = {
                        "source": os.path.join(BASE, "content", "tools.yaml"),
                        "lastmod": dt.date.fromtimestamp(os.path.getmtime(os.path.join(BASE, "content", "tools.yaml"))).isoformat(),
                    }

                idx_html = open(idx_path, encoding="utf-8").read()
                idx_html, tool_link_state = _inject_tools_section(idx_html, visible_tools, sid, lang)
                open(idx_path, "w", encoding="utf-8").write(idx_html)
                log.append(f"  ✓ {sid}: 程序化工具页 {len(visible_tools) + 1} 个，首页入口 {tool_link_state}")

        # 4.6 404：每个站点必须有本地化 404，并显式 noindex。
        open(os.path.join(dst, "404.html"), "w", encoding="utf-8").write(
                _status_page(head, foot, head_assets, sid, lang, 404)
        )

        # 4.6 创始人数字人视频区块（若 sites/<sid>/video/founder.mp4 存在则注入，无则跳过）
        idx_html = open(idx_path, encoding="utf-8").read()
        idx_html, vid_stat = _inject_founder_video(idx_html, sid, lang)
        if vid_stat:
            open(idx_path, "w", encoding="utf-8").write(idx_html)
        log.append(f"  · {sid}: 创始人视频 {vid_stat or '未配置（跳过）'}")

        # 4.7 询盘表单接运营后台 /lead（留言集中到 ops 后台）
        idx_html = open(idx_path, encoding="utf-8").read()
        if ops_lead_url:
            idx_html = _wire_lead_form(idx_html, sid, ops_lead_url, lang)
            open(idx_path, "w", encoding="utf-8").write(idx_html)
        else:
            log.append("  ! 询盘表单未接入后台：缺少 OPS_LEAD_URL 或 state/infra.json")
        # 4.8 信任四页 /about/ /quality/ /cases/ /factory/：只从站点信任台账渲染（非 LLM 文本）。
        # 放在统计/验证/SEO 覆盖之前，保证后续全站注入对它们一视同仁。
        trust_v = trust_view(site)
        ledger_eval = evaluate_site_trust(site, BASE, None)
        tmode = ledger_eval["mode"]
        copy = lang_ui(lang)
        if tmode == "demo":
            trust_notice = copy.get("trust_demo_notice", "")
        elif not ledger_eval["complete"]:
            trust_notice = copy.get("trust_preview_notice", "")
        else:
            trust_notice = ""
        trust_html = _trust_pages(head, foot, head_assets, site, trust_v, trust_notice, domain)
        facts_path = os.path.join(BASE, "content", "site-facts.yaml")
        facts_mod = dt.date.fromtimestamp(os.path.getmtime(facts_path)).isoformat()
        for t_route, t_html in trust_html.items():
            t_out = os.path.join(dst, t_route.strip("/"), "index.html")
            os.makedirs(os.path.dirname(t_out), exist_ok=True)
            open(t_out, "w", encoding="utf-8").write(t_html)
            built.append(f"{sid}{t_route}")
            site_routes[t_route] = {"source": facts_path, "lastmod": facts_mod}
        log.append(f"  ✓ {sid}: 信任页 4 个（/about/ /quality/ /cases/ /factory/ · 台账模式 {tmode}）")

        # 4.8 GA4 统计代码（可选：GA4_SITES_JSON 或 GA4_MEASUREMENT_ID_<SITE_ID> 配置衡量 ID 后注入所有页面）
        ga4_id = _ga4_measurement_id(sid)
        if ga4_id:
            if not re.fullmatch(r"G-[A-Z0-9]{4,20}", ga4_id):
                failures.append(f"{sid}: invalid GA4 measurement id")
            else:
                injected = _inject_ga4(dst, ga4_id)
                log.append(f"  ✓ {sid}: GA4 统计代码已注入 {injected} 个页面")

        # 4.8b Google 站点归属验证 meta（开通页一键授权写入 sites.config.yaml 的 site.google.site_verification）
        gsv_token = str(((site.get("google") or {}).get("site_verification")) or "").strip()
        if gsv_token:
            if not re.fullmatch(r"[A-Za-z0-9_-]{10,100}", gsv_token):
                failures.append(f"{sid}: invalid google site verification token")
            else:
                injected = _inject_google_site_verification(dst, gsv_token)
                log.append(f"  ✓ {sid}: Google 站点验证 meta 已注入 {injected} 个页面")

        # 4.9 应用人工/AI 已确认的 SEO 覆盖（标题、描述），只改头部 meta，不动正文
        seo_applied = _apply_seo_overrides(dst, sid)
        if seo_applied:
            log.append(f"  ✓ {sid}: SEO 覆盖生效 {seo_applied} 页（content/seo-overrides.yaml）")

        # 4.10 单域名语言子目录：把该语言的根相对链接/绝对 URL 统一加上 base_path
        if base_path != "/":
            rewritten = _rewrite_site_base(dst, site["domain"], base_path)
            log.append(f"  ✓ {sid}: 语言子目录 {base_path} 链接前缀已改写 {rewritten} 页")

        # 4.11 信任闸门（trust_mode）：demo 只记录；preview 未完成时——
        #   · 发现占位/虚假联系信息 → 全站 noindex（宁可暂不收录，也不让假资料被 Google 收录）；
        #   · 仅台账缺项（无占位）→ 只把未核验的 4 个信任页 noindex，首页/产品/文章/工具照常收录，
        #     补齐并确认后信任页自动恢复收录（不再因为缺证书扫描件而整站零收录）。
        # live 不完整直接构建失败，禁止带着占位内容/空台账上线。
        trust_eval = evaluate_site_trust(site, BASE, dst)
        if trust_eval["mode"] == "preview" and not trust_eval["complete"]:
            if trust_eval["placeholders"]:
                blocked = _apply_noindex(dst)
                log.append(
                    f"  ! {sid}: 发现占位/示例联系信息 {trust_eval['placeholder_count']} 处，已对 {blocked} 页注入 noindex"
                    "（替换为真实资料后自动解除）"
                )
            else:
                blocked = _apply_noindex(dst, only=TRUST_ROUTES)
                log.append(
                    f"  ! {sid}: 信任台账未完成，仅 {blocked} 个信任页 noindex（首页/产品页/文章正常收录；"
                    "补齐台账并确认后信任页自动解除）"
                )
        elif trust_eval["mode"] == "live" and not trust_eval["complete"]:
            detail = []
            if trust_eval["missing"]:
                detail.append("missing=" + ",".join(trust_eval["missing"]))
            if trust_eval["expired"]:
                detail.append("expired=" + ",".join(trust_eval["expired"]))
            if trust_eval["placeholders"]:
                detail.append(f"placeholders={trust_eval['placeholder_count']}")
            failures.append(f"{sid}: 信任台账未完成（live 模式禁止上线）: " + "; ".join(detail))
            log.append(f"  ✗ {sid}: live 信任闸门未通过")
        elif trust_eval["mode"] == "demo":
            log.append(
                f"  · {sid}: 演示站信任台账（缺失 {len(trust_eval['missing'])} 项，"
                f"占位符 {trust_eval['placeholder_count']} 处；仅记录，不阻断 CI）"
            )
        trust_reports[sid] = {
            key: value for key, value in trust_eval.items() if key != "placeholders"
        }
        trust_reports[sid]["placeholder_samples"] = trust_eval["placeholders"][:20]

        routes[sid] = site_routes

    # 5. 多语言单域名组：全部语言构建成功后原子切换到 dist/<root_id>/
    for group in groups:
        if len(group["sites"]) <= 1:
            continue
        staging = staging_dirs[group["id"]]
        group_failed = bool(tool_failures) or any(
            any(str(item).startswith(s["id"] + ":") for item in failures)
            for s in group["sites"]
        )
        if group_failed:
            remove_tree(staging)
            continue
        final = os.path.join(dist_root, group["id"])
        old = f"{final}.old-{uuid.uuid4().hex[:8]}"
        moved_old = False
        try:
            if os.path.exists(final):
                os.rename(final, old)
                moved_old = True
            os.rename(staging, final)
        finally:
            if os.path.exists(old):
                remove_tree(old)
            if os.path.isdir(staging):
                remove_tree(staging)
        log.append(f"  ✓ 发布组 {group['id']}: {len(group['sites'])} 个语言子目录合并到 dist/{group['id']}/")

    report = {
        "built": built,
        "routes": routes,
        "trust": trust_reports,
        "failures": failures,
        "groups": {
            group["id"]: {
                "domain": group["domain"],
                "project": group["project"],
                "root": group["root"]["id"],
                "sites": [{"id": s["id"], "base_path": site_base_path(s)} for s in group["sites"]],
            }
            for group in groups
        },
    }
    json.dump(report, open(os.path.join(state_dir, "build_report.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    with open(os.path.join(state_dir, "pipeline.log"), "a", encoding="utf-8") as f:
        f.write("\n".join(log) + "\n")
    print("\n".join(log))
    if failures:
        print("\n".join("✗ " + x for x in failures), file=sys.stderr)
        raise SystemExit(1)

def _ga4_measurement_id(site_id):
    """Resolve a site's GA4 measurement id from per-site env first, then GA4_SITES_JSON."""
    explicit = os.environ.get("GA4_MEASUREMENT_ID_" + site_id.upper().replace("-", "_"), "").strip()
    if explicit:
        return explicit
    raw = os.environ.get("GA4_SITES_JSON", "").strip()
    if not raw:
        return ""
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return ""
    if not isinstance(data, dict):
        return ""
    entry = data.get(site_id)
    if isinstance(entry, str):
        return entry.strip()
    if isinstance(entry, dict):
        return str(entry.get("measurementId") or "").strip()
    return ""


# Consent Mode v2: EEA + UK + CH ISO codes. Visitors in these regions default to analytics denied
# until they accept the consent banner; elsewhere analytics is granted (ads always denied).
CONSENT_REGIONS = [
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
    "HU", "IS", "IE", "IT", "LV", "LI", "LT", "LU", "MT", "NL", "NO", "PL",
    "PT", "RO", "SK", "SI", "ES", "SE", "GB", "CH",
]


def _ga4_snippet(ga4_id):
    regions = ", ".join(f"'{code}'" for code in CONSENT_REGIONS)
    return (
        "\n<!-- Google Analytics 4 + Consent Mode v2 -->\n"
        f'<script async src="https://www.googletagmanager.com/gtag/js?id={ga4_id}"></script>\n'
        "<script>\n"
        "  window.dataLayer = window.dataLayer || [];\n"
        "  function gtag(){dataLayer.push(arguments);}\n"
        "  gtag('js', new Date());\n"
        "  gtag('consent', 'default', {ad_storage:'denied', ad_user_data:'denied', ad_personalization:'denied', analytics_storage:'granted'});\n"
        "  gtag('consent', 'default', {ad_storage:'denied', ad_user_data:'denied', ad_personalization:'denied', analytics_storage:'denied', region:[" + regions + "]});\n"
        f"  gtag('config', '{ga4_id}');\n"
        "  window.sfTrack = function(name, params){ if (typeof gtag === 'function') gtag('event', name, params || {}); };\n"
        "</script>\n"
    )


def _consent_banner_snippet():
    """Consent Mode v2 banner (copy per language from content/languages.json). Stored in localStorage; no external requests."""
    texts = all_ui("consent_text")
    accepts = all_ui("consent_accept")
    rejects = all_ui("consent_reject")
    table = {pre: {"text": t, "accept": accepts.get(pre, ""), "reject": rejects.get(pre, "")} for pre, t in texts.items()}
    table.setdefault("en", {
        "text": "We use analytics cookies to understand which pages are useful. You can accept or reject them.",
        "accept": "Accept",
        "reject": "Reject",
    })
    copy_js = json.dumps(table, ensure_ascii=False).replace("</", "<\\/")
    return r"""
<!-- SKELETON:CONSENT_BANNER:START (Consent Mode v2 · EEA/UK/CH) -->
<div data-consent-banner role="dialog" aria-live="polite" aria-label="Consent" style="display:none;position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;max-width:680px;margin:0 auto;background:#0a2a4a;color:#fff;border-radius:14px;padding:16px 18px;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap;box-shadow:0 10px 34px rgba(0,0,0,.28);font:14px/1.55 system-ui,-apple-system,sans-serif">
  <span data-consent-text style="flex:1 1 280px"></span>
  <span style="display:flex;gap:10px;flex-wrap:wrap">
    <button type="button" data-consent-choice="denied" style="border:1px solid rgba(255,255,255,.5);background:transparent;color:#fff;border-radius:999px;padding:8px 16px;font-weight:600;cursor:pointer"></button>
    <button type="button" data-consent-choice="granted" style="border:0;background:#12b287;color:#fff;border-radius:999px;padding:8px 18px;font-weight:700;cursor:pointer"></button>
  </span>
</div>
<script>
(function(){
  var KEY='sf_consent_v1';
  var stored=null;
  try{stored=localStorage.getItem(KEY);}catch(e){}
  function apply(v){
    if(typeof gtag==='function')gtag('consent','update',{analytics_storage:v,ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});
  }
  if(stored==='granted'||stored==='denied'){apply(stored);return;}
  var box=document.querySelector('[data-consent-banner]');
  if(!box)return;
  var copyTable=__CONSENT_COPY__;
  var lang=(document.documentElement.lang||'en').toLowerCase();
  var pre=lang.split('-')[0];
  var copy=copyTable[pre]||copyTable['en']||{text:'We use analytics cookies to understand which pages are useful. You can accept or reject them.',accept:'Accept',reject:'Reject'};
  box.querySelector('[data-consent-text]').textContent=copy.text;
  box.querySelector('[data-consent-choice="granted"]').textContent=copy.accept;
  box.querySelector('[data-consent-choice="denied"]').textContent=copy.reject;
  box.style.display='flex';
  box.addEventListener('click',function(ev){
    var btn=ev.target&&ev.target.closest?ev.target.closest('[data-consent-choice]'):null;
    if(!btn)return;
    var choice=btn.getAttribute('data-consent-choice');
    try{localStorage.setItem(KEY,choice);}catch(e){}
    apply(choice);
    box.style.display='none';
  });
})();
</script>
<!-- SKELETON:CONSENT_BANNER:END -->
""".replace("__CONSENT_COPY__", copy_js)


def _tracking_snippet():
    """Delegated click events for the event contract (docs/event-contract.md)."""
    contact_re = "|".join("#" + re.escape(a) for a in all_contact_anchors()) or "#contact"
    return r"""
<!-- SKELETON:TRACKING:START (event contract: docs/event-contract.md) -->
<script>
(function(){
  function track(name, params){ if(window.sfTrack) window.sfTrack(name, params || {}); }
  document.addEventListener('click', function(ev){
    var el = ev.target && ev.target.closest ? ev.target.closest('a[href], [data-track]') : null;
    if(!el) return;
    var custom = el.getAttribute('data-track');
    if(custom){
      track(custom, {site: document.documentElement.lang || '', label: String(el.getAttribute('data-track-label') || el.textContent || '').replace(/\s+/g,' ').trim().slice(0, 80)});
      return;
    }
    var href = el.getAttribute('href') || '';
    if(/^mailto:/i.test(href)) track('contact_email', {});
    else if(/wa\.me|api\.whatsapp\.com|whatsapp:/i.test(href)) track('contact_whatsapp', {});
    else if(/^products\//i.test(href)) track('select_item', {label: href});
    else if(/(^|\/)(__CONTACT_ANCHORS__)$/i.test(href) && /btn|nav-cta|more/i.test(el.className || '')) track('rfq_cta_click', {label: String(el.textContent || '').replace(/\s+/g,' ').trim().slice(0, 80)});
  });
})();
</script>
<!-- SKELETON:TRACKING:END -->
""".replace("__CONTACT_ANCHORS__", contact_re)


def _inject_ga4(root, ga4_id):
    snippet = _ga4_snippet(ga4_id)
    body_snippet = _consent_banner_snippet() + _tracking_snippet()
    count = 0
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            if not name.lower().endswith(".html"):
                continue
            path = os.path.join(dirpath, name)
            html = open(path, encoding="utf-8").read()
            if "</head>" not in html or "googletagmanager.com/gtag/js" in html:
                continue
            html = html.replace("</head>", snippet + "</head>", 1)
            if "</body>" in html:
                html = html.replace("</body>", body_snippet + "</body>", 1)
            open(path, "w", encoding="utf-8").write(html)
            count += 1
    return count


def _inject_google_site_verification(root, token):
    """把 Google Search Console 的 META 验证标签注入所有页面 <head>（幂等）。"""
    snippet = f'\n<meta name="google-site-verification" content="{token}">\n'
    count = 0
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            if not name.lower().endswith(".html"):
                continue
            path = os.path.join(dirpath, name)
            html = open(path, encoding="utf-8").read()
            if "</head>" not in html or "google-site-verification" in html:
                continue
            html = html.replace("</head>", snippet + "</head>", 1)
            open(path, "w", encoding="utf-8").write(html)
            count += 1
    return count


def _replace_tree(src, dst):
    """Build into a sibling temporary directory, then swap it in atomically."""
    parent = os.path.dirname(dst)
    os.makedirs(parent, exist_ok=True)
    tmp = os.path.join(parent, f".{os.path.basename(dst)}-{uuid.uuid4().hex}.tmp")
    old = os.path.join(parent, f".{os.path.basename(dst)}-{uuid.uuid4().hex}.old")
    moved_old = False
    try:
        shutil.copytree(src, tmp)
        if os.path.exists(dst):
            os.rename(dst, old)
            moved_old = True
        os.rename(tmp, dst)
    except Exception:
        if moved_old and not os.path.exists(dst) and os.path.exists(old):
            os.rename(old, dst)
        raise
    finally:
        if os.path.exists(tmp):
            remove_tree(tmp)
    if os.path.exists(old):
        remove_tree(old)

def _template_head_assets(head_html):
    """Extract stylesheet and icon assets from the source template head."""
    links = re.findall(
        r"<link\b[^>]*(?:rel=[\"']stylesheet[\"']|rel=[\"']icon[\"'])[^>]*>",
        head_html,
        re.I,
    )
    styles = re.findall(r"<style\b[^>]*>.*?</style>", head_html, re.I | re.S)
    return "\n".join(links + styles)


def _fix_inner_nav_anchors(fragment):
    """内页复用的页头里，首页锚点链接（#products/#contact/#top）在内页不存在、点了没反应：
    统一改为回首页锚点：href="#products" → href="/#products"，href="#top" → href="/"。"""
    def repl(match):
        value = match.group(1)
        if not value.startswith("#"):
            return match.group(0)
        return 'href="/"' if value.lower() == "#top" else f'href="/{value}"'

    return re.sub(r'href="([^"]*)"', repl, fragment)


def _label(lang, key, default):
    return lang_ui(lang).get(key) or default


def _site_products(sid, lang):
    """该站在售产品（与 _render_catalog 同规则）：[(product, i18n_locale)]，供内链/相关产品复用。"""
    path = os.path.join(BASE, "content", "catalog.yaml")
    if not os.path.exists(path):
        return []
    catalog = load_yaml(path)
    out = []
    for product in catalog.get("products", []):
        sites = product.get("sites", ["*"])
        if "*" not in sites and sid not in sites:
            continue
        if product.get("status", "active") != "active":
            continue
        loc = (product.get("i18n") or {}).get(lang)
        if loc:
            out.append((product, loc))
    return out


def _crumbs(parts, lang):
    """可见面包屑（Google 结果里会展示路径，用户也能看出层级）。parts: [(label, href|None)]"""
    label = _label(lang, "breadcrumb_label", "Breadcrumb")
    items = []
    for idx, (text_value, href) in enumerate(parts):
        if idx:
            items.append('<span class="crumb-sep" aria-hidden="true">›</span>')
        if href:
            items.append(f'<a href="{href}">{_esc(text_value)}</a>')
        else:
            items.append(f'<span aria-current="page">{_esc(text_value)}</span>')
    return f'<nav class="crumbs" aria-label="{_esc(label)}">' + "".join(items) + "</nav>"

# ---------- helpers ----------

def _inject_founder_video(html, sid, lang):
    """创始人数字人视频区块：sites/<sid>/video/founder.mp4 存在时注入（FAQ 区前）。
    懒加载：poster 封面 + preload=none，点击才拉视频流。
    数字人视频生产链路（正式版）：口播稿 → laowang-digital-human（形象图+录音）→ 成片放 video/。
    """
    vid = os.path.join(BASE, "sites", sid, "video", "founder.mp4")
    if not os.path.exists(vid):
        return html, None
    copy = lang_ui(lang)
    kicker = copy.get("founder_kicker") or "FROM THE FOUNDER"
    h2 = copy.get("founder_title") or "Meet the founder"
    cap = copy.get("founder_caption") or ""
    css = """
<style>
  .fv-sec{padding:64px 0;background:linear-gradient(180deg,#0d2233,#0a2a4a)}
  .fv-sec .sec-head .kicker{color:#7fd0ec;background:rgba(255,255,255,.08)}
  .fv-sec .sec-head h2{color:#fff}
  .fv-sec .sec-head p{color:#9db9cf}
  .fv-box{max-width:760px;margin:0 auto;border-radius:16px;overflow:hidden;box-shadow:0 12px 40px rgba(0,0,0,.35);background:#000}
  .fv-box video{display:block;width:100%;aspect-ratio:16/9}
  .fv-cap{max-width:760px;margin:14px auto 0;color:#9db9cf;font-size:14px;text-align:center;padding:0 20px}
</style>
"""
    sec = f"""
{css}
<section class="fv-sec" id="fundador">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">{kicker}</span>
      <h2>{h2}</h2>
    </div>
    <div class="fv-box rv">
      <video controls preload="none" playsinline poster="video/founder-poster.jpg">
        <source src="video/founder.mp4" type="video/mp4">
      </video>
    </div>
    <p class="fv-cap">{cap}</p>
  </div>
</section>
"""
    anchor = _faq_anchor(html)
    if anchor:
        return html.replace(anchor, sec + anchor, 1), "已注入（founder.mp4 + 懒加载）"
    return html, "注入失败（无 FAQ 锚点）"


def _wire_lead_form(html, sid, lead_url, lang="es-MX"):
    """把站点询盘表单接运营后台 /lead：无刷新提交 + 留言入库（后台「客户留言」板块可见）。
    兼容：<form id="quoteForm">（两套模板的询盘表单均带此 id；无表单则注入轻量留言入口）。
    成功/失败提示与联系锚点按站点语言取（content/languages.json）。
    """
    copy = lang_ui(lang)
    success = copy.get("lead_success") or "✓ Enviado. Le responderemos en 24 h."
    failure = copy.get("lead_failure") or "No se pudo enviar ahora. Intente de nuevo más tarde."
    contact_anchor = anchors(lang).get("contact", "contact")
    js = f"""
<script>
(function(){{
  var f=document.getElementById('quoteForm')||document.querySelector('#__CONTACT_ID__ form,form');
  if(!f)return;
  f.addEventListener('submit',function(e){{
    e.preventDefault();
    var d=new FormData(f);
    var msg=f.querySelector('.form-msg');
    if(!msg){{msg=document.createElement('p');msg.className='form-msg';f.appendChild(msg);}}
    msg.style.color='#d64545';msg.textContent='';
    fetch('{lead_url}',{{method:'POST',headers:{{'Content-Type':'application/json'}},
      body:JSON.stringify({{
        site:'{sid}',
        name:d.get('name')||d.get('nombre')||d.get('hoten')||'',
        email:d.get('email')||d.get('correo')||'',
        message:d.get('message')||d.get('msg')||d.get('mensaje')||d.get('consulta')||d.get('noidung')||''
      }})}})
    .then(function(r){{
      if(!r.ok)throw new Error('HTTP '+r.status);
      return r.json().then(function(d){{
        if(!d||d.ok!==true)throw new Error('rejected');
        if(window.sfTrack)window.sfTrack('generate_lead',{{site:'{sid}',form:'quote_form'}});
        f.innerHTML='<p style="color:#12b287;font-weight:600">{success}</p>';
      }});
    }})
    .catch(function(){{msg.textContent='{failure}';}});
  }});
}})();
</script>
"""
    js = js.replace("__CONTACT_ID__", contact_anchor)
    if "</body>" in html:
        html = html.replace("</body>", js + "</body>", 1)
    return html

def _render_catalog(html, sid, lang):
    """按 catalog.yaml 重绘首页产品区。
    模板A（es-mx）：#productos .grid 卡片流
    模板B（vi-vn）：#sanpham 主力 .feat 大图行 + #sanpham-phu .mini 副产品
    status=hidden/discontinued 的产品不渲染（下架）。
    返回 (html, "n主+m副") 统计。
    """
    cat_path = os.path.join(BASE, "content", "catalog.yaml")
    if not os.path.exists(cat_path):
        return html, "0（无目录）", []
    catalog = load_yaml(cat_path)
    products = catalog.get("products", [])

    def visible(p):
        sites = p.get("sites", ["*"])
        if "*" not in sites and sid not in sites:
            return False
        return p.get("status", "active") == "active" and lang in (p.get("i18n") or {})

    act = [p for p in products if visible(p)]
    hid = len([p for p in products if p.get("status") != "active"])

    # Generic template (scripts/scaffold_site.mjs): CATALOG marker so any industry skeleton
    # renders the shared catalog without depending on legacy template ids.
    if re.search(r"<!--\s*CATALOG:PRODUCTS:START\b", html or ""):
        cards = []
        for p in act:
            loc = p["i18n"][lang]
            lis = "\n".join(f"            <li>{_esc(b)}</li>" for b in loc.get("bullets", []))
            fit_cls = " fit-contain" if str(p.get("image_fit") or "") == "contain" else ""
            img_html = (
                f'<div class="ph{fit_cls}"><img src="{_esc(p.get("image",""))}" alt="{_esc(loc["name"])}" loading="lazy" decoding="async"></div>'
                if p.get("image") else ""
            )
            cards.append(f'''      <div class="prod rv">
        {img_html}
        <div class="bd">
          <span class="tag">{_esc(loc.get('tag',''))}</span>
          <h3>{_esc(loc['name'])}</h3>
          <ul>
{lis}
          </ul>
          <a class="more" href="products/{p['sku']}/">{_esc(loc.get('cta',''))}</a>
        </div>
      </div>''')
        block = (
            "<!-- CATALOG:PRODUCTS:START (rendered from content/catalog.yaml by 04_build.py) -->\n"
            + "\n".join(cards)
            + "\n      <!-- CATALOG:PRODUCTS:END -->"
        )
        html = re.sub(
            r"<!--\s*CATALOG:PRODUCTS:START(?:\s*\([^)]*\))?\s*-->.*?<!--\s*CATALOG:PRODUCTS:END\s*-->",
            lambda _m: block,
            html,
            count=1,
            flags=re.S,
        )
        return html, f"{len(act)} 款在售（{hid} 下架不渲染）", act

    contact_anchor = anchors(lang).get("contact", "contact")
    if re.search(r'<section[^>]*id="productos"', html or ""):
        # 模板A：替换 #productos 内 .grid 整段（卡片链到产品内页）
        cards = []
        for p in act:
            loc = p["i18n"][lang]
            lis = "\n".join(f"            <li>{_esc(b)}</li>" for b in loc.get("bullets", []))
            cards.append(f'''      <div class="prod rv">
        <div class="ph"><img src="{p.get('image','')}" alt="{_esc(loc['name'])}" loading="lazy"></div>
        <div class="bd">
          <span class="tag">{_esc(loc.get('tag',''))}</span>
          <h3>{_esc(loc['name'])}</h3>
          <ul>
{lis}
          </ul>
          <a class="more" href="products/{p['sku']}/">{_esc(loc.get('cta',''))}</a>
        </div>
      </div>''')
        section_match = re.search(r'<section id="productos">.*?</section>', html, re.S)
        if section_match:
            section_html = section_match.group(0)
            head_match = re.search(r'<div class="sec-head rv">.*?</div>', section_html, re.S)
            sec_head = head_match.group(0) if head_match else ""
            section = f'''<section id="productos">
  <div class="wrap">
    {sec_head}
    <div class="grid">
{chr(10).join(cards)}
    </div>
  </div>
</section>'''
            html = html[:section_match.start()] + section + html[section_match.end():]
        return html, f"{len(act)} 款在售（{hid} 下架不渲染）", act

    else:
        # 模板B：主力产品前3 → .feat 行；其余 → #sanpham-phu .mini
        main, mini = [], []
        for i, p in enumerate(act):
            loc = p["i18n"][lang]
            if i < 3:
                specs = "\n".join(
                    f'          <div><b>{_esc(b.split(" ")[0] if " " in b else b)}</b>{_esc(b[len(b.split(" ")[0]):].lstrip() if " " in b else "")}</div>'
                    for b in loc.get("bullets", [])[:4])
                main.append(f'''    <div class="feat rv">
      <div class="fimg"><img src="{p.get('image','')}" alt="{_esc(loc['name'])}" loading="lazy"></div>
      <div>
        <span class="tag">{_esc(loc.get('tag',''))}</span>
        <h3>{_esc(loc['name'])}</h3>
        <div class="specs">
{specs}
        </div>
        <a class="more" href="#{contact_anchor}">{_esc(loc.get('cta',''))}</a>
      </div>
    </div>''')
            else:
                desc = " ".join(loc.get("bullets", [])[:2])
                mini.append(f'''      <div class="m rv">
        <div class="mi"><img src="{p.get('image','')}" alt="{_esc(loc['name'])}" loading="lazy"></div>
        <div>
          <h4>{_esc(loc['name'])}</h4>
          <p>{_esc(desc)}</p>
          <a href="products/{p['sku']}/" style="display:inline-block;margin-top:6px;color:#e8762c;font-weight:600;font-size:13px;text-decoration:none">{_esc(loc.get('cta',''))}</a>
        </div>
      </div>''')

        # 替换主力区（#sanpham 内 .feat 序列）
        m = re.search(r'(<section id="sanpham">.*?)<div class="wrap">(.*?)</div>\s*</section>', html, re.S)
        if m:
            inner = "\n".join(main)
            new_sec = m.group(1) + '<div class="wrap">\n' + (re.search(r'<div class="sec-head rv">.*?</p>\s*</div>', m.group(2), re.S).group(0) if re.search(r'<div class="sec-head rv">', m.group(2)) else "") + "\n\n" + inner + "\n  </div>\n</section>"
            html = html[:m.start()] + new_sec + html[m.end():]

        # 替换副产品区
        m2 = re.search(r'(<section style="padding:0 0 62px" id="sanpham-phu">.*?)<div class="mini">.*?</div>\s*</div>\s*</section>', html, re.S)
        if m2 and mini:
            inner = "\n".join(mini)
            html = html[:m2.start()] + m2.group(1) + '<div class="mini">\n' + inner + "\n    </div>\n  </div>\n</section>" + html[m2.end():]

        return html, f"{len(main)} 主力 + {len(mini)} 副（{hid} 下架）", act

def _split_md(text):
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.S)
    if not m:
        return {}, text
    fm = {}
    for line in m.group(1).splitlines():
        mm = re.match(r'^(\w+):\s*(.*)$', line)
        if mm:
            fm[mm.group(1)] = mm.group(2).strip().strip('"').strip("'")
    return fm, m.group(2)


def _product_page(head, foot, head_assets, p, loc, sid, lang, domain, profile=None, related_products=None, related_articles=None):
    """产品内页：复用站点母版头脚 + 规格表 + Product JSON-LD（富摘要资格）+ 相关产品/文章内链 + 询盘 CTA。"""
    sku = p["sku"]
    name = loc.get("name", sku)
    url = f"https://{domain}/products/{sku}/"
    img = f"https://{domain}/{p.get('image','')}"
    bullets = loc.get("bullets", [])
    copy = lang_ui(lang)
    lan_anchors = anchors(lang)
    page_dir = dir_attr(lang)

    # 规格表：有冒号（: 或 ：）拆成 key/value 两列；没有冒号的整行跨两列，避免出现孤零零的 "·" 列
    spec_rows = []
    spec_props = []
    for b in bullets:
        text_b = str(b or "")
        if ":" in text_b or "：" in text_b:
            sep = ":" if ":" in text_b else "："
            key_part, val_part = text_b.split(sep, 1)
            if key_part.strip() and val_part.strip():
                spec_rows.append(f"<tr><td>{_esc(key_part.strip())}</td><td>{_esc(val_part.strip())}</td></tr>")
                spec_props.append({"@type": "PropertyValue", "name": key_part.strip(), "value": val_part.strip()})
                continue
        spec_rows.append(f'<tr><td colspan="2">{_esc(text_b)}</td></tr>')
    spec_rows = "".join(spec_rows)

    desc = " ".join(bullets[:2])
    desc = f"{name}: {desc} {copy.get('product_desc_suffix', '')}".strip()
    desc = _within_chars(desc, 155)
    back_href = f"/#{lan_anchors.get('products', 'products')}"
    contact_href = f"/#{lan_anchors.get('contact', 'contact')}"
    company = profile.get("company") if isinstance(profile, dict) else {}
    company = company if isinstance(company, dict) else {}
    brand_name = str(company.get("brand") or company.get("name_en") or company.get("name_zh") or _brand_name()).strip()
    brand_name = _clean_company_name(brand_name, _brand_name())
    maker_name = _clean_company_name(company.get("name_en") or brand_name, brand_name)
    jsonld = {
        "@context": "https://schema.org", "@type": "Product",
        "name": name, "image": img, "sku": sku, "description": desc,
        "url": url, "mainEntityOfPage": url,
        "inLanguage": lang.replace("_", "-"),
        "brand": {"@type": "Brand", "name": brand_name},
        "manufacturer": {"@type": "Organization", "name": maker_name},
    }
    if loc.get("tag"):
        jsonld["category"] = loc["tag"]
    if spec_props:
        jsonld["additionalProperty"] = spec_props[:8]

    home_txt = copy.get("home_label", "Home")
    products_txt = _label(lang, "nav_products", "Products")
    crumbs = _crumbs([(home_txt, "/"), (products_txt, back_href), (name, None)], lang)

    rel_products_html = ""
    if related_products:
        rel_title = _label(lang, "other_products", "Other products")
        links = "".join(
            f'<a href="/products/{_esc(other["sku"])}/"><b>{_esc(other["name"])}</b>'
            + (f'<span>{_esc(other.get("tag", ""))}</span>' if other.get("tag") else "")
            + "</a>"
            for other in related_products
        )
        rel_products_html = (
            f'  <section class="pp-rel" aria-label="{_esc(rel_title)}">\n'
            f'    <h2>{_esc(rel_title)}</h2>\n'
            f'    <div class="pp-rel-grid">{links}</div>\n'
            "  </section>"
        )
    rel_articles_html = ""
    if related_articles:
        rel_title = _label(lang, "related_articles", "Related articles")
        links = "".join(
            f'<li><a href="/{_esc(a["slug"])}/"><b>{_esc(a["title"])}</b><span>{_esc(a["date"])}</span></a></li>'
            for a in related_articles
        )
        rel_articles_html = (
            f'  <section class="pp-rel" aria-label="{_esc(rel_title)}">\n'
            f'    <h2>{_esc(rel_title)}</h2>\n'
            f'    <ul class="pp-rel-list">{links}</ul>\n'
            "  </section>"
        )

    hero_css = """<style>
  .pp-hero{background:linear-gradient(100deg,var(--brand-ink,#0a2a4a),var(--brand,#0d3a63));color:#fff;padding:clamp(34px,4.4vw,52px) 0 clamp(28px,3.6vw,40px)}
  .pp-hero .wrap{max-width:860px;margin:0 auto;padding:0 24px}
  .pp-hero h1{font-size:clamp(1.65rem,3.2vw,2rem);line-height:1.25;max-width:740px;color:#fff;font-weight:var(--hweight,700);letter-spacing:-.015em;text-wrap:balance}
  .pp-hero .tag{display:inline-block;margin-bottom:12px;font-size:12.5px;border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:4px 12px;opacity:.9}
  .pp-body{max-width:860px;margin:0 auto;padding:clamp(28px,3.6vw,44px) 24px clamp(40px,5vw,60px);display:grid;grid-template-columns:1fr 1fr;gap:30px}
  @media(max-width:820px){.pp-body{grid-template-columns:1fr}}
  .pp-img{background:#f4f6f8;border:1px solid var(--line,#e2ecf3);border-radius:14px;padding:20px;display:flex;align-items:center;justify-content:center;overflow:hidden}
  .pp-img img{max-width:100%;max-height:360px;object-fit:contain}
  .pp-img.fit-cover{padding:0;min-height:280px}
  .pp-img.fit-cover img{width:100%;height:100%;max-height:none;min-height:280px;object-fit:cover}
  .pp-spec h2{font-size:19px;color:var(--ink,#0a2a4a);margin:0 0 12px}
  .pp-spec table{width:100%;border-collapse:collapse;font-size:14px}
  .pp-spec td{border:1px solid var(--line,#e2ecf3);padding:9px 12px}
  .pp-spec td:first-child{background:var(--brand-soft,#eef6fb);color:var(--ink,#0d3a63);font-weight:600;width:42%}
  .pp-cta{grid-column:1/-1;background:linear-gradient(135deg,var(--brand-ink,#0a2a4a),var(--brand,#0d3a63));border-radius:14px;color:#fff;padding:24px 28px;display:flex;justify-content:space-between;align-items:center;gap:18px;flex-wrap:wrap}
  .pp-cta h3{color:#fff;margin:0;font-size:17px}
  .pp-cta p{color:rgba(255,255,255,.82);margin:4px 0 0;font-size:14px}
  .pp-cta a{background:var(--accent,#12b287);color:#fff;text-decoration:none;padding:11px 24px;border-radius:999px;font-weight:600}
  .pp-back{display:inline-block;margin-bottom:20px;color:var(--brand-ink,#1a8fc9);text-decoration:none;font-weight:600}
  .crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13px;color:rgba(255,255,255,.85);margin:0 0 14px;line-height:1.5}
  .crumbs a{color:#fff;text-decoration:none;font-weight:500;opacity:.92}
  .crumbs a:hover{text-decoration:underline}
  .crumbs [aria-current]{opacity:.8}
  .crumb-sep{opacity:.55}
  .pp-rel{grid-column:1/-1;border-top:1px solid var(--line,#e2ecf3);padding-top:22px}
  .pp-rel h2{font-size:18px;margin:0 0 12px;color:var(--ink,#0a2a4a)}
  .pp-rel-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}
  .pp-rel-grid a{display:block;background:var(--surface,#fff);border:1px solid var(--line,#e2ecf3);border-radius:10px;padding:14px 16px;text-decoration:none}
  .pp-rel-grid a:hover{border-color:var(--brand,#1a8fc9)}
  .pp-rel-grid b{display:block;font-size:14.5px;font-weight:600;color:var(--ink,#0a2a4a);line-height:1.45}
  .pp-rel-grid span{display:block;margin-top:4px;font-size:12px;color:var(--muted,#5b7188)}
  .pp-rel-list{list-style:none;margin:0;display:grid;gap:8px}
  .pp-rel-list a{display:flex;justify-content:space-between;gap:14px;align-items:baseline;text-decoration:none;padding:10px 14px;border:1px solid var(--line,#e2ecf3);border-radius:10px;background:var(--surface,#fff)}
  .pp-rel-list a:hover{border-color:var(--brand,#1a8fc9)}
  .pp-rel-list b{font-size:14.5px;font-weight:600;color:var(--ink,#0a2a4a);line-height:1.45}
  .pp-rel-list span{font-size:12px;color:var(--muted,#5b7188);white-space:nowrap}
</style>"""
    spec_h = copy.get("product_specs", "Technical specifications")
    back_txt = copy.get("product_back", "← Back to products")
    cta_h = copy.get("product_cta_title", "Request a technical quote")
    cta_p = copy.get("product_cta_text", "")
    cta_b = copy.get("product_cta_button", "Request a quote →")

    html = f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(_title_tag(name))}</title>
<meta name="description" content="{_esc(desc)}">
<meta property="og:title" content="{_esc(name)}">
<meta property="og:description" content="{_esc(desc)}">
<meta property="og:type" content="product">
<meta property="og:image" content="{img}">
<meta property="og:url" content="{url}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(name)}">
<meta name="twitter:description" content="{_esc(desc)}">
<meta name="twitter:image" content="{img}">
<link rel="canonical" href="{url}">
<script type="application/ld+json">{json.dumps(jsonld, ensure_ascii=False)}</script>
{head_assets}
{hero_css}
</head>
<body>
{head}
<div class="pp-hero">
  <div class="wrap">
    {crumbs}
    <span class="tag">{_esc(loc.get('tag',''))}</span>
    <h1>{_esc(name)}</h1>
  </div>
</div>
<div class="pp-body">
  <div class="pp-img rv{' fit-cover' if str(p.get('image_fit') or '') == 'cover' else ''}"><img src="../../{p.get('image','')}" alt="{_esc(name)}" loading="lazy"></div>
  <div class="pp-spec rv">
    <a class="pp-back" href="{back_href}" style="margin-bottom:14px">{back_txt}</a>
    <h2>{spec_h}</h2>
    <table>{spec_rows}</table>
  </div>
  <div class="pp-cta">
    <div><h3>{cta_h}</h3><p>{cta_p}</p></div>
    <a href="{contact_href}">{cta_b}</a>
  </div>
{rel_products_html}
{rel_articles_html}
</div>
{foot}
</body>
</html>"""
    return html

def _md2html(body):
    """极简 markdown → html（标题/段落/列表/加粗/内链）。正式版换 markdown-it。"""
    out, in_ul, in_table = [], False, False
    def close_table():
        nonlocal in_table
        if in_table:
            out.append("</tbody></table>")
            in_table = False
    for raw in body.splitlines():
        line = raw.rstrip()
        if not line.strip():
            if in_ul:
                out.append("</ul>")
                in_ul = False
            close_table()
            continue
        m = re.match(r"^(#{2,4})\s+(.*)", line)
        if m:
            close_table()
            lv = len(m.group(1)) + 0  # h2→h2
            out.append(f"<h{lv}>{_inline(m.group(2))}</h{lv}>")
            continue
        m = re.match(r"^\s*[-*]\s+(.*)", line)
        if m:
            close_table()
            if not in_ul:
                out.append("<ul>")
                in_ul = True
            out.append(f"<li>{_inline(m.group(1))}</li>")
            continue
        if in_ul:
            out.append("</ul>")
            in_ul = False
        m = re.match(r"^>\s*(.*)", line)
        if m:
            out.append(f"<blockquote><p>{_inline(m.group(1))}</p></blockquote>")
            continue
        # 表格行 | a | b |
        if line.startswith("|") and line.endswith("|"):
            cells = [c.strip() for c in line.strip("|").split("|")]
            if all(re.fullmatch(r":?-{2,}:?", c) for c in cells):
                continue
            if not in_table:
                out.append("<table><tbody>")
                in_table = True
            out.append("<tr>" + "".join(f"<td>{_inline(c)}</td>" for c in cells) + "</tr>")
            continue
        close_table()
        out.append(f"<p>{_inline(line)}</p>")
    if in_ul:
        out.append("</ul>")
    close_table()
    return "\n".join(out)

def _inline(s):
    s = _esc(s)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    def link(m):
        return f'<a href="{_safe_url(m.group(2))}">{m.group(1)}</a>'
    return re.sub(r"\[(.+?)\]\((.+?)\)", link, s)

def _safe_url(raw):
    url = (raw or "").strip()
    if not (url.startswith(("/", "#")) or re.match(r"(?i)^(https?:|mailto:)", url)):
        return "#"
    return _esc(url)

def _article_page(head, foot, head_assets, fm, body, sid, lang, domain, date, related_articles=None, related_products=None):
    title = fm.get("title", "Artículo")
    kw = fm.get("keyword", "")
    slug = fm["slug"]
    url = f"https://{domain}/{slug}/"
    desc = fm.get("description") or _excerpt(body, 150)
    copy = lang_ui(lang)
    home_txt = copy.get("home_label", "Home")
    blog_txt = copy.get("blog_title", "Technical guides")
    back_txt = _label(lang, "blog_back", "← All articles")
    cta_h = copy.get("article_cta_title", "Need a technical quote?")
    cta_p = copy.get("article_cta_text", "")
    cta_b = copy.get("article_cta_button", "Request a quote →")
    contact_href = f"/#{anchors(lang).get('contact', 'contact')}"
    page_dir = dir_attr(lang)
    crumbs = _crumbs([(home_txt, "/"), (blog_txt, "/blog/"), (title, None)], lang)

    rel_products_html = ""
    if related_products:
        rel_title = _label(lang, "related_products", "Related products")
        items = "".join(
            f'<li><a href="/products/{_esc(p["sku"])}/"><b>{_esc(p["name"])}</b>'
            + (f'<span>{_esc(p.get("tag", ""))}</span>' if p.get("tag") else "")
            + "</a></li>"
            for p in related_products
        )
        rel_products_html = (
            f'  <aside class="rel-block" aria-label="{_esc(rel_title)}">\n'
            f'    <h2>{_esc(rel_title)}</h2>\n'
            f'    <ul class="rel-list">{items}</ul>\n'
            "  </aside>"
        )
    rel_articles_html = ""
    if related_articles:
        rel_title = _label(lang, "related_articles", "Related articles")
        items = "".join(
            f'<li><a href="/{_esc(a["slug"])}/"><b>{_esc(a["title"])}</b><span>{_esc(a["date"])}</span></a></li>'
            for a in related_articles
        )
        rel_articles_html = (
            f'  <aside class="rel-block" aria-label="{_esc(rel_title)}">\n'
            f'    <h2>{_esc(rel_title)}</h2>\n'
            f'    <ul class="rel-list">{items}</ul>\n'
            "  </aside>"
        )
    article_css = """
<style>
  .art-hero{background:linear-gradient(100deg,var(--brand-ink,#0a2a4a),var(--brand,#0d3a63));color:#fff;padding:clamp(40px,5vw,58px) 0 clamp(32px,4vw,46px)}
  .art-hero .wrap{max-width:860px;margin:0 auto;padding:0 24px}
  .art-hero .meta{font-size:13px;opacity:.78;margin-bottom:10px}
  .art-hero h1{font-size:clamp(1.7rem,3.4vw,2.05rem);line-height:1.25;max-width:760px;color:#fff;font-weight:var(--hweight,700);letter-spacing:-.015em;text-wrap:balance}
  .art-hero .kw{display:inline-block;margin-top:14px;font-size:12.5px;border:1px solid rgba(255,255,255,.35);border-radius:999px;padding:4px 12px;opacity:.88}
  article.post{max-width:860px;margin:0 auto;padding:clamp(26px,4vw,46px) 24px clamp(40px,5vw,60px)}
  article.post h2{font-size:23px;margin:34px 0 12px;color:var(--ink,#0a2a4a)}
  article.post h3{font-size:18px;margin:26px 0 10px;color:var(--ink,#0d3a63)}
  article.post p{margin:12px 0;font-size:16px;color:var(--ink-2,#2c4258);line-height:1.85}
  article.post ul{margin:12px 0 12px 22px;font-size:15.5px;color:var(--ink-2,#2c4258);line-height:1.8}
  article.post a{color:var(--brand-ink,#1a8fc9)}
  article.post blockquote{border-left:4px solid var(--brand,#1a8fc9);background:var(--brand-soft,#e6f4fb);padding:14px 18px;border-radius:0 10px 10px 0;margin:18px 0}
  article.post blockquote p{margin:0;font-size:15px}
  article.post table{width:100%;border-collapse:collapse;margin:16px 0;font-size:14.5px}
  article.post td{border:1px solid var(--line,#e2ecf3);padding:9px 12px}
  .crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13px;color:var(--muted,#5b7188);margin:0 0 18px;line-height:1.5}
  .crumbs a{color:var(--brand-ink,#1a8fc9);text-decoration:none;font-weight:500}
  .crumbs a:hover{text-decoration:underline}
  .crumb-sep{opacity:.5}
  article.post .back{display:inline-block;margin-bottom:22px;color:var(--brand-ink,#1a8fc9);text-decoration:none;font-weight:600}
  .cta-inline{background:linear-gradient(135deg,var(--brand-ink,#0a2a4a),var(--brand,#0d3a63));border-radius:14px;color:#fff;padding:26px 28px;margin:34px 0}
  .cta-inline h3{color:#fff;margin:0 0 8px}
  .cta-inline p{color:rgba(255,255,255,.82);margin:0 0 14px;font-size:14.5px}
  .cta-inline a{background:var(--accent,#12b287);color:#fff;text-decoration:none;padding:11px 24px;border-radius:999px;font-weight:600;display:inline-block}
  .rel-block{margin:30px 0 0;border-top:1px solid var(--line,#e2ecf3);padding-top:22px}
  .rel-block h2{font-size:18px;margin:0 0 12px;color:var(--ink,#0a2a4a)}
  .rel-list{list-style:none;margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
  .rel-list li a{display:block;background:var(--surface,#fff);border:1px solid var(--line,#e2ecf3);border-radius:10px;padding:12px 14px;text-decoration:none}
  .rel-list li a:hover{border-color:var(--brand,#1a8fc9)}
  .rel-list li b{display:block;font-size:14.5px;font-weight:600;color:var(--ink,#0a2a4a);line-height:1.45}
  .rel-list li span{display:block;margin-top:4px;font-size:12px;color:var(--muted,#5b7188)}
</style>
"""
    html = f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(_title_tag(title))}</title>
<meta name="description" content="{_esc(desc)}">
<meta property="og:title" content="{_esc(title)}">
<meta property="og:description" content="{_esc(desc)}">
<meta property="og:type" content="article">
<link rel="canonical" href="{url}">
{head_assets}
{article_css}
</head>
<body>
{head}
<div class="art-hero">
  <div class="wrap">
    <div class="meta">{date} · {kw or sid}</div>
    <h1>{_esc(title)}</h1>
    {f'<span class="kw">{_esc(kw)}</span>' if kw else ''}
  </div>
</div>
<article class="post">
  {crumbs}
  <a class="back" href="/blog/">{back_txt}</a>
{_md2html(body)}
  <div class="cta-inline">
    <h3>{cta_h}</h3>
    <p>{cta_p}</p>
    <a href="{contact_href}">{cta_b}</a>
  </div>
{rel_products_html}
{rel_articles_html}
</article>
{foot}
</body>
</html>"""
    return html


def _blog_index_page(head, foot, head_assets, cards, sid, lang, domain):
    """文章归档页 /blog/：列出全部已发布文章（首页只展示最新 6 篇，旧文章不能变成孤岛）。"""
    copy = lang_ui(lang)
    brand = _brand_name()
    home_txt = copy.get("home_label", "Home")
    blog_txt = copy.get("blog_title", "Technical guides")
    blog_text = copy.get("blog_text", "")
    readmore = copy.get("readmore", "Read more →")
    page_dir = dir_attr(lang)
    blog_url = f"https://{domain}/blog/"
    desc = blog_text or f"{blog_txt} — {brand}"
    if len(desc) < 70:
        desc = f"{desc} — {brand}, {sid}."
    desc = _within_chars(desc, 155)
    crumbs = _crumbs([(home_txt, "/"), (blog_txt, None)], lang)
    share_img = _default_share_image(sid, domain)
    image_meta = ""
    if share_img:
        image_meta = (
            f'<meta property="og:image" content="{share_img}">\n'
            f'<meta name="twitter:image" content="{share_img}">\n'
        )
    crumb_ld = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": home_txt, "item": f"https://{domain}/"},
            {"@type": "ListItem", "position": 2, "name": blog_txt, "item": blog_url},
        ],
    }
    collection_ld = {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "name": blog_txt,
        "description": desc,
        "url": blog_url,
        "inLanguage": lang.replace("_", "-"),
        "isPartOf": {"@type": "WebSite", "name": brand, "url": f"https://{domain}/"},
        "mainEntity": {
            "@type": "ItemList",
            "itemListElement": [
                {
                    "@type": "ListItem",
                    "position": idx,
                    "url": f"https://{domain}/{c['slug']}/",
                    "name": c["title"],
                }
                for idx, c in enumerate(cards, 1)
            ],
        },
    }
    items = "".join(
        f'''      <a class="pc" href="/{_esc(c['slug'])}/">
        <span class="pc-date">{_esc(c['date'])}</span>
        <b>{_esc(c['title'])}</b>
        <span class="pc-desc">{_esc(c['desc'])}</span>
        <span class="pc-more">{_esc(readmore)}</span>
      </a>\n'''
        for c in cards
    )
    css = """
<style>
  .art-hero{background:linear-gradient(100deg,var(--brand-ink,#0a2a4a),var(--brand,#0d3a63));color:#fff;padding:clamp(34px,4.6vw,54px) 0 clamp(28px,3.6vw,42px)}
  .art-hero .wrap{max-width:1160px;margin:0 auto;padding:0 24px}
  .art-hero h1{font-size:clamp(1.8rem,3.6vw,2.35rem);line-height:1.18;margin:10px 0 8px;color:#fff;font-weight:var(--hweight,700);letter-spacing:-.02em}
  .art-hero .lede{color:rgba(255,255,255,.84);font-size:15.5px;margin:0;max-width:680px;line-height:1.65}
  .crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13px;color:var(--muted,#5b7188);margin:0 0 18px;line-height:1.5}
  .art-hero .crumbs{margin:0;color:rgba(255,255,255,.85)}
  .crumbs a{color:var(--brand-ink,#1a8fc9);text-decoration:none;font-weight:500}
  .art-hero .crumbs a{color:#fff}
  .crumb-sep{opacity:.55}
  .blog-page{max-width:1160px;margin:0 auto;padding:clamp(30px,4vw,52px) 24px clamp(46px,6vw,72px)}
  .pc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:20px}
  .pc{display:flex;flex-direction:column;gap:8px;background:var(--surface,#fff);border:1px solid var(--line,#e2ecf3);border-radius:var(--radius,14px);padding:22px;text-decoration:none;box-shadow:var(--shadow-1,0 4px 18px rgba(10,42,74,.08));transition:transform .2s ease,border-color .2s ease}
  .pc:hover{transform:translateY(-3px);border-color:var(--brand,#1a8fc9)}
  .pc-date{font-size:12px;color:var(--muted,#5b7188);letter-spacing:.08em}
  .pc b{font-size:16.5px;color:var(--ink,#0a2a4a);line-height:1.45;font-weight:600}
  .pc-desc{font-size:13.5px;color:var(--muted,#5b7188);line-height:1.6}
  .pc-more{margin-top:auto;padding-top:6px;font-size:13.5px;color:var(--brand-ink,#1a8fc9);font-weight:600}
</style>
"""
    return f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(_title_tag(blog_txt))}</title>
<meta name="description" content="{_esc(desc)}">
<meta property="og:title" content="{_esc(blog_txt)}">
<meta property="og:description" content="{_esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="{blog_url}">
{image_meta}<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(blog_txt)}">
<meta name="twitter:description" content="{_esc(desc)}">
<link rel="canonical" href="{blog_url}">
<script type="application/ld+json">{json.dumps(collection_ld, ensure_ascii=False)}</script>
<script type="application/ld+json">{json.dumps(crumb_ld, ensure_ascii=False)}</script>
{head_assets}
{css}
</head>
<body>
{head}
<div class="art-hero">
  <div class="wrap">
    {crumbs}
    <h1>{_esc(blog_txt)}</h1>
    {f'<p class="lede">{_esc(blog_text)}</p>' if blog_text else ''}
  </div>
</div>
<main class="blog-page">
  <div class="pc-grid">
{items}  </div>
</main>
{foot}
</body>
</html>"""


def _default_share_image(sid, domain):
    """First real image of the site (prefer banner/hero), never a hardcoded sample filename."""
    img_dir = os.path.join(BASE, "sites", sid, "img")
    try:
        names = sorted(n for n in os.listdir(img_dir) if n.lower().endswith((".jpg", ".jpeg", ".png", ".webp")))
    except OSError:
        names = []
    for stem in ("banner", "hero", "upload", "portada"):
        for name in names:
            if name.lower().startswith(stem):
                return f"https://{domain}/img/{name}"
    return f"https://{domain}/img/{names[0]}" if names else ""


def _validate_tool_registry(registry, profile):
    """Validate configuration before any page is emitted.

    The tool system is a commercial framework, so bad formulas and incomplete
    localization must stop the build instead of producing half-working pages.
    """
    errors = []
    if not isinstance(registry, dict):
        return ["tools.yaml: registry must be a mapping"]
    if registry.get("version") != 1:
        errors.append("tools.yaml: unsupported version")
    if not isinstance(profile, dict) or not isinstance(profile.get("company"), dict):
        errors.append("profile.yaml: company mapping missing")

    # Interactive tools are optional for client sites: an empty list simply emits no /tools/ pages.
    tools = registry.get("tools")
    if tools is None:
        tools = []
    if not isinstance(tools, list):
        errors.append("tools.yaml: tools must be a list")
        return errors
    if not tools:
        return errors

    runtime = str(registry.get("runtime") or "")
    if not runtime.startswith("/assets/") or not runtime.endswith(".js"):
        errors.append("tools.yaml: runtime must be a local /assets/*.js path")
    elif not os.path.isfile(os.path.join(BASE, runtime.lstrip("/"))):
        errors.append(f"tools.yaml: runtime missing: {runtime}")

    seen = set()
    for tool in tools:
        tool_id = str(tool.get("id") or "")
        label = tool_id or "<missing-id>"
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,63}", tool_id):
            errors.append(f"tool {label}: invalid id")
        if tool_id in seen:
            errors.append(f"tool {tool_id}: duplicate id")
        seen.add(tool_id)
        if tool.get("status") not in ("active", "hidden"):
            errors.append(f"tool {label}: status must be active or hidden")
            continue

        inputs = tool.get("inputs")
        outputs = tool.get("outputs")
        if not isinstance(inputs, list) or not inputs:
            errors.append(f"tool {label}: inputs required")
            inputs = []
        if not isinstance(outputs, list) or not outputs:
            errors.append(f"tool {label}: outputs required")
            outputs = []

        input_ids = []
        for item in inputs:
            field_id = str(item.get("id") or "")
            if not re.fullmatch(r"[a-z_][a-z0-9_]*", field_id):
                errors.append(f"tool {label}: invalid input id {field_id!r}")
            if field_id in input_ids:
                errors.append(f"tool {label}: duplicate input {field_id}")
            input_ids.append(field_id)
            if item.get("type") != "number":
                errors.append(f"tool {label}: field {field_id} must be number")
            for key in ("default", "min", "max", "step"):
                if not isinstance(item.get(key), (int, float)):
                    errors.append(f"tool {label}: field {field_id} missing numeric {key}")
            try:
                if not float(item["min"]) <= float(item["default"]) <= float(item["max"]):
                    errors.append(f"tool {label}: field {field_id} default outside range")
            except (KeyError, TypeError, ValueError):
                pass

        output_ids = []
        available = set(input_ids)
        default_values = {
            item["id"]: float(item.get("default", 0))
            for item in inputs
            if isinstance(item.get("default"), (int, float))
        }
        for item in outputs:
            output_id = str(item.get("id") or "")
            expression = str(item.get("expression") or "")
            if not re.fullmatch(r"[a-z_][a-z0-9_]*", output_id):
                errors.append(f"tool {label}: invalid output id {output_id!r}")
            if output_id in output_ids:
                errors.append(f"tool {label}: duplicate output {output_id}")
            output_ids.append(output_id)
            if item.get("format") not in ("number", "currency", "percent"):
                errors.append(f"tool {label}: output {output_id} has invalid format")
            try:
                tree = ast.parse(expression, mode="eval")
            except SyntaxError:
                errors.append(f"tool {label}: output {output_id} expression syntax error")
                available.add(output_id)
                continue
            names = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
            unknown = names - available
            if unknown:
                errors.append(f"tool {label}: output {output_id} unknown variables {sorted(unknown)}")
            allowed_nodes = (
                ast.Expression, ast.BinOp, ast.Add, ast.Sub, ast.Mult, ast.Div,
                ast.UnaryOp, ast.UAdd, ast.USub, ast.Constant, ast.Name, ast.Load,
            )
            if any(not isinstance(node, allowed_nodes) for node in ast.walk(tree)):
                errors.append(f"tool {label}: output {output_id} uses unsupported expression syntax")
            elif not unknown:
                try:
                    value = eval(compile(tree, f"<tool:{tool_id}:{output_id}>", "eval"), {"__builtins__": {}}, default_values)
                    if value != value or value in (float("inf"), float("-inf")):
                        errors.append(f"tool {label}: output {output_id} default result is not finite")
                    else:
                        default_values[output_id] = value
                except Exception as exc:
                    errors.append(f"tool {label}: output {output_id} default calculation failed: {exc}")
            available.add(output_id)

        i18n = tool.get("i18n")
        if not isinstance(i18n, dict) or not i18n:
            errors.append(f"tool {label}: i18n required")
            continue
        for language, copy in i18n.items():
            lang_label = f"tool {label}/{language}"
            required_text = (
                "name", "summary", "meta_title", "meta_description", "section_title",
                "results_title", "calculate", "reset", "disclaimer", "cta_title",
                "cta_text", "cta_button", "home_label", "tools_label",
                "methodology_title", "faq_title",
            )
            for key in required_text:
                if not str(copy.get(key) or "").strip():
                    errors.append(f"{lang_label}: missing {key}")
            description = str(copy.get("meta_description") or "")
            if description and not 70 <= len(description) <= 165:
                errors.append(f"{lang_label}: meta_description must be 70-165 chars")
            field_labels = copy.get("field_labels")
            output_labels = copy.get("output_labels")
            if not isinstance(field_labels, dict) or set(field_labels) != set(input_ids):
                errors.append(f"{lang_label}: field_labels do not match inputs")
            if not isinstance(output_labels, dict) or set(output_labels) != set(output_ids):
                errors.append(f"{lang_label}: output_labels do not match outputs")
            if not isinstance(copy.get("methodology"), list) or not copy.get("methodology"):
                errors.append(f"{lang_label}: methodology required")
            if not isinstance(copy.get("faq"), list) or not copy.get("faq"):
                errors.append(f"{lang_label}: faq required")

        index_copy = registry.get("index")
        if not isinstance(index_copy, dict):
            errors.append("tools.yaml: index copy required")
        else:
            for language in i18n:
                if language not in index_copy:
                    errors.append(f"tools.yaml: index copy missing {language}")
    return errors


def _tools_for_site(tools, sid):
    return [
        tool for tool in tools
        if tool.get("status") == "active"
        and (
            "*" in (tool.get("sites") or [])
            or sid in (tool.get("sites") or [])
        )
    ]


def _tool_brand(profile):
    company = profile.get("company", {})
    return str(company.get("brand") or company.get("name_en") or company.get("name_zh") or "Supplier")


def _tool_locale(registry, lang):
    return str(registry.get("defaults", {}).get("locale", {}).get(lang) or lang.replace("_", "-"))


def _tool_runtime_html(registry):
    return f'<script src="{_esc(registry.get("runtime"))}" defer></script>'


def _tool_input_html(tool, copy):
    fields = []
    for item in tool.get("inputs", []):
        field_id = item["id"]
        fields.append(f'''<label>
  <span>{_esc(copy.get("field_labels", {}).get(field_id, field_id))}</span>
  <input type="number" name="{field_id}" data-sf-field="{field_id}" value="{item.get("default", 0)}" min="{item.get("min", 0)}" max="{item.get("max", 100000000)}" step="{item.get("step", 1)}" required>
</label>''')
    return "\n".join(fields)


def _tool_output_html(tool, copy):
    fields = []
    for item in tool.get("outputs", []):
        field_id = item["id"]
        fields.append(f'''<article>
  <span>{_esc(copy.get("output_labels", {}).get(field_id, field_id))}</span>
  <strong data-sf-output="{field_id}">--</strong>
</article>''')
    return "\n".join(fields)


def _tool_json_config(tool, registry, lang):
    return {
        "outputs": tool.get("outputs", []),
        "locale": _tool_locale(registry, lang),
        "currency": registry.get("defaults", {}).get("currency", "USD"),
    }


def _tool_schema(tool, copy, brand, url, lang):
    return {
        "@context": "https://schema.org",
        "@type": "WebApplication",
        "name": copy.get("name"),
        "url": url,
        "applicationCategory": "BusinessApplication",
        "operatingSystem": "Any",
        "inLanguage": lang.replace("_", "-"),
        "description": copy.get("summary"),
        "publisher": {"@type": "Organization", "name": brand},
        "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
    }


def _breadcrumb_schema(home_label, tools_label, name, url, domain):
    return {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": home_label, "item": f"https://{domain}/"},
            {"@type": "ListItem", "position": 2, "name": tools_label, "item": f"https://{domain}/tools/"},
            {"@type": "ListItem", "position": 3, "name": name, "item": url},
        ],
    }


def _faq_schema(copy):
    return {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        "mainEntity": [
            {
                "@type": "Question",
                "name": item.get("question"),
                "acceptedAnswer": {"@type": "Answer", "text": item.get("answer")},
            }
            for item in copy.get("faq", [])
        ],
    }


def _tool_page(head, foot, head_assets, tool, registry, profile, sid, lang, domain):
    copy = tool["i18n"][lang]
    brand = _tool_brand(profile)
    url = f"https://{domain}/tools/{tool['id']}/"
    title = _title_tag(copy["meta_title"], brand)
    description = _within_chars(copy["meta_description"], 165)
    contact_href = f"/#{anchors(lang).get('contact', 'contact')}"
    page_dir = dir_attr(lang)
    web_app = _tool_schema(tool, copy, brand, url, lang)
    breadcrumb = _breadcrumb_schema(
        copy["home_label"],
        copy["tools_label"],
        copy["name"],
        url,
        domain,
    )
    config_id = f"sf-tool-config-{tool['id']}"
    config = json.dumps(_tool_json_config(tool, registry, lang), ensure_ascii=False).replace("<", "\\u003c")
    faq_items = "".join(
        f'<details><summary>{_esc(item.get("question"))}</summary><p>{_esc(item.get("answer"))}</p></details>'
        for item in copy.get("faq", [])
    )
    methodology = "".join(f"<li>{_esc(item)}</li>" for item in copy.get("methodology", []))
    image = _default_share_image(sid, domain)

    return f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(title)}</title>
<meta name="description" content="{_esc(description)}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="website">
<meta property="og:title" content="{_esc(copy['name'])}">
<meta property="og:description" content="{_esc(description)}">
<meta property="og:url" content="{url}">
<meta property="og:image" content="{image}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(copy['name'])}">
<meta name="twitter:description" content="{_esc(description)}">
<meta name="twitter:image" content="{image}">
<script type="application/ld+json">{json.dumps(web_app, ensure_ascii=False)}</script>
<script type="application/ld+json">{json.dumps(breadcrumb, ensure_ascii=False)}</script>
<script type="application/ld+json">{json.dumps(_faq_schema(copy), ensure_ascii=False)}</script>
<script type="application/json" id="{config_id}">{config}</script>
{head_assets}
{_tool_runtime_html(registry)}
<style>
.tool-hero{{background:linear-gradient(105deg,rgba(10,42,74,.98),rgba(13,58,99,.94) 55%,rgba(26,143,201,.55));color:#fff;padding:56px 0 44px}}
.tool-hero .wrap{{max-width:960px;margin:0 auto;padding:0 24px}}
.tool-hero h1{{max-width:760px;margin:8px 0 12px;font-size:32px;line-height:1.28}}
.tool-hero p{{max-width:720px;color:#d7ecf8;line-height:1.75}}
.tool-body{{display:grid;grid-template-columns:minmax(280px,1fr) minmax(280px,1fr);gap:26px;max-width:1080px;margin:38px auto;padding:0 24px 62px}}
.tool-panel,.tool-result,.tool-info{{border:1px solid #dfe9f1;border-radius:16px;background:#fff;box-shadow:0 8px 28px rgba(10,42,74,.08)}}
.tool-panel,.tool-result{{padding:24px}}
.tool-panel h2,.tool-result h2,.tool-info h2{{margin:0 0 16px;font-size:18px;color:#0a2a4a}}
.tool-panel label{{display:block;margin-bottom:14px;color:#4c6478;font-size:13px;font-weight:700}}
.tool-panel span{{display:block;margin-bottom:6px}}
.tool-panel input{{width:100%;min-height:42px;padding:9px 11px;border:1px solid #cfdce6;border-radius:9px;box-sizing:border-box}}
.tool-actions{{display:flex;gap:10px;flex-wrap:wrap}}
.tool-actions button{{border:0;border-radius:9px;padding:11px 18px;font-weight:750;cursor:pointer}}
.tool-actions button[type=submit]{{color:#fff;background:#127bbf}}
.tool-actions button[type=reset]{{color:#36596f;background:#eaf3f9}}
.tool-error{{min-height:20px;color:#c62828;font-size:13px;font-weight:700}}
.tool-result article{{display:flex;justify-content:space-between;gap:14px;padding:12px 0;border-bottom:1px solid #e8f0f5}}
.tool-result article:last-child{{border:0}}
.tool-result span{{color:#5f7789;font-size:13px}}
.tool-result strong{{color:#0b2c48;font-size:15px}}
.tool-grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:18px}}
.tool-cta{{margin:26px 0;padding:22px;border-radius:14px;background:linear-gradient(135deg,#0a2a4a,#127bbf);color:#fff}}
.tool-cta h3{{margin:0 0 8px;color:#fff}}
.tool-cta p{{margin:0 0 15px;color:#d7ecf8}}
.tool-cta a{{display:inline-block;padding:11px 22px;border-radius:999px;background:#12b287;color:#fff;font-weight:750;text-decoration:none}}
.tool-info{{padding:24px;color:#48647a;line-height:1.75}}
.tool-info details{{padding:11px 0;border-bottom:1px solid #e8f0f5}}
.tool-info summary{{color:#0b2c48;font-weight:750;cursor:pointer}}
.tool-back{{display:inline-block;margin:22px 0;color:#127bbf;font-weight:750;text-decoration:none}}
@media(max-width:800px){{.tool-body{{grid-template-columns:1fr}}}}
</style>
</head>
<body>
{head}
<section class="tool-hero">
  <div class="wrap">
    <a class="tool-back" href="/tools/">← {_esc(copy['tools_label'])}</a>
    <h1>{_esc(copy['name'])}</h1>
    <p>{_esc(copy['summary'])}</p>
  </div>
</section>
<main class="tool-body">
  <section class="tool-panel" data-sf-tool="{config_id}">
    <h2>{_esc(copy['section_title'])}</h2>
    <form>
{_tool_input_html(tool, copy)}
      <div class="tool-actions">
        <button type="submit">{_esc(copy['calculate'])}</button>
        <button type="reset">{_esc(copy['reset'])}</button>
      </div>
      <p class="tool-error" data-sf-error="" aria-live="polite"></p>
    </form>
  </section>
  <div>
    <section class="tool-result" aria-live="polite">
      <h2>{_esc(copy['results_title'])}</h2>
{_tool_output_html(tool, copy)}
    </section>
    <section class="tool-cta">
      <h3>{_esc(copy['cta_title'])}</h3>
      <p>{_esc(copy['cta_text'])}</p>
      <a href="{contact_href}">{_esc(copy['cta_button'])}</a>
    </section>
  </div>
  <section class="tool-info">
    <h2>{_esc(copy['methodology_title'])}</h2>
    <ol>{methodology}</ol>
    <p>{_esc(copy['disclaimer'])}</p>
    <h2>{_esc(copy['faq_title'])}</h2>
    {faq_items}
  </section>
</main>
{foot}
</body>
</html>"""


def _tools_index_page(head, foot, head_assets, tools, registry, profile, sid, lang, domain):
    copy = registry["index"][lang]
    brand = _tool_brand(profile)
    url = f"https://{domain}/tools/"
    title = _title_tag(copy["meta_title"], brand)
    description = _within_chars(copy["meta_description"], 165)
    image = _default_share_image(sid, domain)
    page_dir = dir_attr(lang)
    item_list = {
        "@context": "https://schema.org",
        "@type": "ItemList",
        "name": copy.get("name"),
        "itemListElement": [
            {"@type": "ListItem", "position": index + 1, "url": f"https://{domain}/tools/{tool['id']}/"}
            for index, tool in enumerate(tools)
        ],
    }
    cards = "".join(f'''<a href="/tools/{tool['id']}/">
  <strong>{_esc(tool['i18n'][lang]['name'])}</strong>
  <span>{_esc(tool['i18n'][lang]['summary'])}</span>
  <b>{_esc(copy['use_tool'])} →</b>
</a>''' for tool in tools)
    return f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(title)}</title>
<meta name="description" content="{_esc(description)}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="website">
<meta property="og:title" content="{_esc(copy['name'])}">
<meta property="og:description" content="{_esc(description)}">
<meta property="og:url" content="{url}">
<meta property="og:image" content="{image}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(copy['name'])}">
<meta name="twitter:description" content="{_esc(description)}">
<meta name="twitter:image" content="{image}">
<script type="application/ld+json">{json.dumps(item_list, ensure_ascii=False)}</script>
{head_assets}
<style>
.tools-hero{{max-width:920px;margin:0 auto;padding:62px 24px 38px}}
.tools-hero h1{{margin:8px 0 12px;color:#0a2a4a;font-size:32px}}
.tools-hero p{{color:#52677d;line-height:1.8}}
.tools-list{{max-width:920px;margin:0 auto;padding:0 24px 64px;display:grid;gap:15px}}
.tools-list a{{display:grid;gap:7px;padding:20px;border:1px solid #dfe9f1;border-radius:14px;background:#fff;box-shadow:0 6px 22px rgba(10,42,74,.07);text-decoration:none}}
.tools-list strong{{color:#0a2a4a;font-size:17px}}
.tools-list span{{color:#5f7789;line-height:1.65}}
.tools-list b{{color:#127bbf}}
</style>
</head>
<body>
{head}
<main>
  <section class="tools-hero">
    <a class="tool-back" href="/">← {_esc(copy['home_label'])}</a>
    <h1>{_esc(copy['name'])}</h1>
    <p>{_esc(copy['intro'])}</p>
  </section>
  <section class="tools-list" aria-label="{_esc(copy['section_title'])}">
{cards}
  </section>
</main>
{foot}
</body>
</html>"""


def _inject_tools_section(html, tools, sid, lang):
    copy = None
    # Index copy is read at the caller in normal flow; this fallback keeps the helper testable.
    registry_path = os.path.join(BASE, "content", "tools.yaml")
    registry = load_yaml(registry_path)
    copy = registry["index"][lang]
    accent = "#e8762c" if lang.lower().startswith("vi") else "#127bbf"
    cards = "".join(f'''<a href="/tools/{tool['id']}/">
      <strong>{_esc(tool['i18n'][lang]['name'])}</strong>
      <span>{_esc(tool['i18n'][lang]['summary'])}</span>
      <b>{_esc(copy['use_tool'])} →</b>
    </a>''' for tool in tools)
    section = f'''<section class="tools-entry" id="tools">
  <div class="wrap">
    <div class="sec-head rv"><span class="kicker">TOOLS</span><h2>{_esc(copy['section_title'])}</h2><p>{_esc(copy['intro'])}</p></div>
    <div class="tool-entry-grid">{cards}</div>
  </div>
  <style>.tools-entry{{padding:58px 0;background:#f6f9fb}}.tool-entry-grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}}.tools-entry a{{display:grid;gap:7px;background:#fff;border:1px solid #dfe9f1;border-left:4px solid {accent};border-radius:12px;padding:20px;text-decoration:none;box-shadow:0 5px 18px rgba(10,42,74,.07)}}.tools-entry strong{{color:#0a2a4a;font-size:16.5px}}.tools-entry span{{color:#5f7789;line-height:1.6}}.tools-entry b{{color:{accent}}}</style>
</section>'''
    anchor = _faq_anchor(html)
    if not anchor:
        return html, "failed: FAQ anchor missing"
    return html.replace(anchor, section + anchor, 1), "ok"


# ---------------------------------------------------------------------------
# Trust pages (/about/ /quality/ /cases/ /factory/): rendered only from the
# trust ledger in content/site-facts.yaml — never written by the LLM.
# ---------------------------------------------------------------------------

TRUST_PAGE_CSS = """
  .trust-hero{background:#0a2a4a;color:#fff;padding:46px 0 34px}
  .trust-hero .wrap{max-width:920px;margin:0 auto;padding:0 24px}
  .trust-hero .trust-back{display:inline-block;color:#9fc6e8;text-decoration:none;font-size:13px;margin-bottom:14px}
  .trust-hero .trust-kicker{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#9fc6e8}
  .trust-hero h1{font-size:30px;line-height:1.25;margin:10px 0 12px;color:#fff}
  .trust-hero p{color:#cfe1f0;line-height:1.75;max-width:760px;margin:0}
  .trust-hero .trust-notice{margin-top:16px;padding:10px 14px;border:1px solid rgba(255,255,255,.4);border-radius:10px;font-size:13px;color:#ffe9c2;background:rgba(255,255,255,.06)}
  .trust-body{max-width:920px;margin:0 auto;padding:38px 24px 60px}
  .trust-section{margin-bottom:36px}
  .trust-section h2{font-size:22px;color:#0a2a4a;margin:0 0 14px}
  .trust-section h2:not(:first-child){margin-top:26px}
  .trust-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px}
  .trust-card{background:#fff;border:1px solid #dfe9f1;border-radius:14px;padding:18px 20px;box-shadow:0 4px 16px rgba(10,42,74,.06)}
  .trust-card h3{font-size:16px;color:#0a2a4a;margin:0 0 10px}
  .trust-card p{margin:6px 0;color:#43596e;line-height:1.65;font-size:14.5px}
  .trust-figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px}
  .trust-figure{background:#f2f7fb;border-radius:12px;padding:16px 18px}
  .trust-figure b{display:block;font-size:22px;color:#0a2a4a}
  .trust-figure span{font-size:13px;color:#52677d;line-height:1.5}
  .trust-rows{margin:0}
  .trust-row{display:grid;grid-template-columns:170px 1fr;gap:12px;padding:9px 0;border-bottom:1px solid #e6eef4}
  .trust-row dt{color:#52677d;font-size:14px}
  .trust-row dd{margin:0;color:#16324a;font-size:15px;line-height:1.6}
  .trust-pending{color:#8a5a12;background:#fff6e6;border:1px dashed #e3b56b;border-radius:10px;padding:10px 14px;font-size:14px;margin:10px 0}
  .trust-badge{display:inline-block;font-size:12px;color:#8a5a12;background:#fff6e6;border:1px solid #e3b56b;border-radius:999px;padding:1px 9px}
  .trust-gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
  .trust-gallery figure{margin:0;background:#fff;border:1px solid #dfe9f1;border-radius:12px;overflow:hidden}
  .trust-gallery img{display:block;width:100%;height:auto}
  .trust-gallery figcaption{padding:10px 12px;font-size:13px;color:#52677d}
  .trust-video{width:100%;max-width:760px;border-radius:12px;background:#000}
  .trust-cta{display:inline-block;margin-top:8px;color:#fff;background:#12b287;padding:11px 24px;border-radius:999px;text-decoration:none;font-weight:600}
  .trust-verified{font-size:13px;color:#52677d;margin-top:26px}
  .trust-links a{color:inherit}
  @media(max-width:640px){.trust-row{grid-template-columns:1fr;gap:2px}}
"""


def _trust_footer_links(lang):
    links = " · ".join(
        f'<a href="{route}">{_esc(trust_route_label(route, lang))}</a>' for route in TRUST_ROUTES
    )
    return f'<p class="trust-links" style="margin-top:8px">{links}</p>'


def _add_trust_footer_links(html, lang):
    """Add the four trust links to the shared footer (home + every generated page)."""
    if 'class="trust-links"' in html or "</footer>" not in html:
        return html
    snippet = _trust_footer_links(lang)
    match = re.search(r"</div>\s*</footer>", html)
    if match:
        return html[:match.start()] + "  " + snippet + "\n  </div>\n</footer>" + html[match.end():]
    return html.replace("</footer>", snippet + "\n</footer>", 1)


def _trust_kv(pairs, pending_label="", always=False):
    rows = []
    for label, value in pairs:
        value = (value or "").strip()
        if not always and not value:
            continue
        shown = _esc(value) if value else f'<span class="trust-badge">{_esc(pending_label)}</span>'
        rows.append(f'<div class="trust-row"><dt>{_esc(label)}</dt><dd>{shown}</dd></div>')
    return f'<dl class="trust-rows">{"".join(rows)}</dl>' if rows else ""


def _trust_section(title, body):
    if not body:
        return ""
    return f'<section class="trust-section"><h2>{_esc(title)}</h2>{body}</section>'


def _trust_pending(text):
    return f'<p class="trust-pending">{_esc(text)}</p>' if text else ""


def _trust_page(head, foot, head_assets, site, view, route, notice, domain):
    sid = site["id"]
    lang = site["lang"]
    brand = _brand_name()
    ui = lang_ui(lang)
    title_plain = trust_page_title(route, lang, brand)
    title = _title_tag(title_plain)
    desc_key = {
        "/about/": "trust_about_desc",
        "/quality/": "trust_quality_desc",
        "/cases/": "trust_cases_desc",
        "/factory/": "trust_factory_desc",
    }[route]
    desc_raw = (ui.get(desc_key) or title_plain).replace("{brand}", brand)
    desc = _within_chars(desc_raw, 160)
    url = f"https://{domain}{route}"
    image = _default_share_image(sid, domain)
    page_dir = dir_attr(lang)
    pending = ui.get("trust_pending", "Pending verification")
    entity = view["entity"]
    contacts = view["contacts"]
    factory = view["factory"]
    labels = {
        "legal": ui.get("trust_legal_name", "Legal name"),
        "founded": ui.get("trust_founded", "Founded"),
        "location": ui.get("trust_location", "Location"),
        "address": ui.get("trust_address", "Address"),
        "markets": ui.get("trust_markets", "Markets served"),
        "figures": ui.get("trust_figures_heading", "Key figures"),
        "team": ui.get("trust_team_heading", "Who writes and checks the content"),
        "team_text": ui.get("trust_team_text", ""),
        "contact": ui.get("trust_contact_heading", "Contact"),
        "phone": ui.get("trust_phone", "Phone"),
        "whatsapp": ui.get("trust_whatsapp", "WhatsApp"),
        "email": ui.get("trust_email", "Email"),
        "hours": ui.get("trust_hours", "Hours"),
        "sla": ui.get("trust_sla", "Response time"),
        "certs": ui.get("trust_certs_heading", "Certifications"),
        "cert_number": ui.get("trust_cert_number", "Certificate no."),
        "cert_issuer": ui.get("trust_cert_issuer", "Issued by"),
        "cert_scope": ui.get("trust_cert_scope", "Scope"),
        "cert_valid": ui.get("trust_cert_valid", "Valid until"),
        "cert_scan": ui.get("trust_cert_scan", "View certificate scan"),
        "notes": ui.get("trust_notes_heading", "Inspection & service practice"),
        "warranty": ui.get("trust_warranty_heading", "Warranty"),
        "warranty_period": ui.get("trust_warranty_period", "Warranty period"),
        "warranty_coverage": ui.get("trust_warranty_coverage", "Covered"),
        "warranty_exclusions": ui.get("trust_warranty_exclusions", "Not covered"),
        "testing": ui.get("trust_testing_heading", "Original test data"),
        "cases": ui.get("trust_cases_heading", "Reference projects"),
        "case_country": ui.get("trust_case_country", "Country"),
        "case_industry": ui.get("trust_case_industry", "Industry"),
        "case_capacity": ui.get("trust_case_capacity", "Capacity"),
        "case_process": ui.get("trust_case_process", "Process"),
        "case_result": ui.get("trust_case_result", "Result"),
        "case_year": ui.get("trust_case_year", "Year"),
        "factory_capacity": ui.get("trust_factory_capacity", "Capacity"),
        "factory_lines": ui.get("trust_factory_lines", "Production lines"),
        "factory_location": ui.get("trust_factory_location", "Plant location"),
        "factory_photos": ui.get("trust_factory_photos_heading", "Inside the plant"),
        "factory_video": ui.get("trust_factory_video_heading", "Plant video"),
    }
    entity_heading = ui.get("trust_entity_heading", "Company facts")

    if route == "/about/":
        entity_rows = _trust_kv([
            (labels["legal"], entity["legal_name"]),
            (labels["founded"], entity["founded"]),
            (labels["location"], entity["location"]),
            (labels["address"], entity["address"]),
            (labels["markets"], entity["markets"]),
        ])
        figures = "".join(
            f'<div class="trust-figure"><b>{_esc(item["value"])}</b><span>{_esc(item["label"])}</span></div>'
            for item in view["figures"]
        )
        figures_html = f'<div class="trust-figures">{figures}</div>' if figures else ""
        team_text = labels["team_text"].replace("{brand}", brand)
        team_html = f"<p>{_esc(team_text)}</p>" if team_text else ""
        if view["team"]:
            team_html += "<ul>" + "".join(
                f'<li><b>{_esc(member["name"])}</b>'
                + (f' — {_esc(member["role"])}' if member["role"] else "")
                + "</li>"
                for member in view["team"]
            ) + "</ul>"
        contact_rows = _trust_kv([
            (labels["phone"], contacts["phone"]),
            (labels["whatsapp"], contacts["whatsapp"]),
            (labels["email"], contacts["email"]),
            (labels["hours"], contacts["hours"]),
            (labels["sla"], contacts["sla"]),
        ]) or _trust_pending(ui.get("trust_pending_contact", pending))
        body = (
            _trust_section(entity_heading, entity_rows)
            + _trust_section(labels["figures"], figures_html)
            + _trust_section(labels["team"], team_html)
            + _trust_section(labels["contact"], contact_rows)
        )
    elif route == "/quality/":
        cert_cards = []
        cert_incomplete = False
        for cert in view["certifications"]:
            rows = _trust_kv([
                (labels["cert_number"], cert["number"]),
                (labels["cert_issuer"], cert["issuer"]),
                (labels["cert_scope"], cert["scope"]),
                (labels["cert_valid"], cert["valid_until"]),
            ], pending_label=pending, always=True)
            if not all(cert[key] for key in ("number", "issuer", "valid_until")) or not cert["scan_exists"]:
                cert_incomplete = True
            scan_html = (
                f'<p><a href="{_esc("/" + cert["scan"].lstrip("/"))}">{_esc(labels["cert_scan"])}</a></p>'
                if cert["scan_exists"] else ""
            )
            cert_cards.append(
                f'<div class="trust-card"><h3>{_esc(cert["name"] or pending)}</h3>{rows}{scan_html}</div>'
            )
        certs_html = (
            f'<div class="trust-grid">{"".join(cert_cards)}</div>'
            if cert_cards else _trust_pending(ui.get("trust_pending_certs", pending))
        )
        if cert_cards and cert_incomplete:
            certs_html += _trust_pending(ui.get("trust_pending_certs", pending))
        notes_html = ""
        if view["quality_notes"]:
            notes_html = "<ul>" + "".join(f"<li>{_esc(line)}</li>" for line in view["quality_notes"]) + "</ul>"
        warranty_rows = _trust_kv([
            (labels["warranty_period"], view["warranty"]["period"]),
            (labels["warranty_coverage"], view["warranty"]["coverage"]),
            (labels["warranty_exclusions"], view["warranty"]["exclusions"]),
        ]) or _trust_pending(ui.get("trust_pending_warranty", pending))
        body = (
            _trust_section(labels["certs"], certs_html)
            + _trust_section(labels["notes"], notes_html)
            + _trust_section(labels["warranty"], warranty_rows)
        )
    elif route == "/cases/":
        testing_cards = []
        for row in view["testing"]:
            year_html = f"<p><small>{_esc(row['year'])}</small></p>" if row["year"] else ""
            testing_cards.append(
                f'<div class="trust-card"><h3>{_esc(row["title"] or pending)}</h3>'
                f'<p>{_esc(row["summary"])}</p>{year_html}</div>'
            )
        testing_html = (
            f'<div class="trust-grid">{"".join(testing_cards)}</div>'
            if testing_cards else _trust_pending(ui.get("trust_testing_empty", pending))
        )
        case_cards = []
        for case in view["cases"]:
            capacity = case["capacity"]
            if capacity and capacity.replace(".", "").replace(",", "").isdigit():
                capacity = f"{capacity} m³/d"
            rows = _trust_kv([
                (labels["case_country"], case["country"]),
                (labels["case_industry"], case["industry"]),
                (labels["case_capacity"], capacity),
                (labels["case_process"], case["process"]),
                (labels["case_year"], case["year"]),
            ])
            result_html = f'<p>{_esc(case["result"])}</p>' if case["result"] else ""
            case_cards.append(
                f'<div class="trust-card"><h3>{_esc(case["industry"] or pending)} · {_esc(case["country"])}</h3>'
                f"{rows}{result_html}</div>"
            )
        if case_cards:
            cases_html = f'<div class="trust-grid">{"".join(case_cards)}</div>'
        else:
            contact_href = "/#" + anchors(lang).get("contact", "contact")
            cases_html = _trust_pending(ui.get("trust_cases_empty", pending)) + (
                f'<p><a class="trust-cta" href="{_esc(contact_href)}">'
                f'{_esc(ui.get("trust_request_quote", "Request a quote →"))}</a></p>'
            )
        body = (
            _trust_section(labels["testing"], testing_html)
            + _trust_section(labels["cases"], cases_html)
        )
    else:
        factory_rows = _trust_kv([
            (labels["factory_capacity"], factory["capacity"]),
            (labels["factory_lines"], factory["lines"]),
            (labels["factory_location"], factory["location"]),
        ])
        photos = [photo for photo in factory["photos"] if photo.get("exists")]
        gallery = ""
        if photos:
            gallery = '<div class="trust-gallery">' + "".join(
                f'<figure><img src="{_esc(photo["url"])}" alt="{_esc(photo["caption"] or labels["factory_photos"])}" loading="lazy">'
                + (f'<figcaption>{_esc(photo["caption"])}</figcaption>' if photo["caption"] else "")
                + "</figure>"
                for photo in photos
            ) + "</div>"
        video_section = ""
        if factory["video_exists"]:
            src = factory["video_url"]
            mime = "video/webm" if src.lower().endswith(".webm") else "video/mp4"
            poster = (
                f' poster="{_esc(factory["video_poster_url"])}"' if factory["video_poster_exists"] else ""
            )
            video_section = _trust_section(
                labels["factory_video"],
                f'<video class="trust-video" controls preload="none"{poster}>'
                f'<source src="{_esc(src)}" type="{mime}"></video>',
            )
        body = (
            _trust_section(entity_heading, factory_rows)
            + _trust_section(labels["factory_photos"], gallery)
            + video_section
        )
        if not gallery and not factory["video_exists"]:
            body += _trust_pending(ui.get("trust_factory_empty", pending))

    notice_html = f'<p class="trust-notice">{_esc(notice)}</p>' if notice else ""
    last_verified_html = (
        f'<p class="trust-verified">{_esc(ui.get("trust_last_verified", "Last verified"))}: '
        f'{_esc(view["last_verified"])}</p>'
        if view["last_verified"] else ""
    )
    page_type = {
        "/about/": "AboutPage",
        "/quality/": "WebPage",
        "/cases/": "CollectionPage",
        "/factory/": "CollectionPage",
    }.get(route, "WebPage")
    org_ref = {"@id": f"https://{domain}/#organization"}
    page_schema = {
        "@context": "https://schema.org",
        "@type": page_type,
        "name": title_plain,
        "url": url,
        "description": desc,
        "inLanguage": lang.replace("_", "-"),
        "about": org_ref,
        "isPartOf": {"@type": "WebSite", "name": brand, "url": f"https://{domain}/"},
        "publisher": org_ref,
    }
    if route == "/about/":
        page_schema["mainEntity"] = org_ref
    breadcrumb = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": ui.get("home_label", "Home"), "item": f"https://{domain}/"},
            {"@type": "ListItem", "position": 2, "name": trust_route_label(route, lang), "item": url},
        ],
    }
    return f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(title)}</title>
<meta name="description" content="{_esc(desc)}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="website">
<meta property="og:title" content="{_esc(title_plain)}">
<meta property="og:description" content="{_esc(desc)}">
<meta property="og:url" content="{url}">
<meta property="og:image" content="{_esc(image)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(title_plain)}">
<meta name="twitter:description" content="{_esc(desc)}">
<meta name="twitter:image" content="{_esc(image)}">
<script type="application/ld+json">{json.dumps(page_schema, ensure_ascii=False)}</script>
<script type="application/ld+json">{json.dumps(breadcrumb, ensure_ascii=False)}</script>
{head_assets}
<style>
{TRUST_PAGE_CSS}
</style>
</head>
<body>
{head}
<main class="trust-main">
  <section class="trust-hero">
    <div class="wrap">
      <a class="trust-back" href="/">← {_esc(ui.get("home_label", "Home"))}</a>
      <div class="trust-kicker">{_esc(ui.get("trust_kicker", "VERIFIED COMPANY"))}</div>
      <h1>{_esc(title_plain)}</h1>
      <p>{_esc(desc_raw)}</p>
      {notice_html}
    </div>
  </section>
  <div class="trust-body">
{body}
{last_verified_html}
  </div>
</main>
{foot}
</body>
</html>"""


def _trust_pages(head, foot, head_assets, site, view, notice, domain):
    return {
        route: _trust_page(head, foot, head_assets, site, view, route, notice, domain)
        for route in TRUST_ROUTES
    }


def _apply_noindex(dst, only=None):
    """Inject a robots noindex meta into HTML pages that do not have one.

    only=None  → every page (placeholder/fake contact protection);
    only={"/about/", ...} → only those route pages (unverified trust pages,
    while the rest of the site stays indexable).
    """
    targets = None
    if only:
        targets = {
            os.path.normpath(os.path.join(dst, str(route).strip("/"), "index.html"))
            for route in only
        }
    count = 0
    for root, _dirs, files in os.walk(dst):
        for name in files:
            if not name.lower().endswith(".html") or name.lower().startswith("google"):
                continue
            path = os.path.normpath(os.path.join(root, name))
            if targets is not None and path not in targets:
                continue
            with open(path, encoding="utf-8") as fh:
                html_text = fh.read()
            if re.search(r'<meta\s+name=["\']robots["\']', html_text, re.I):
                continue
            if "</head>" not in html_text:
                continue
            html_text = html_text.replace(
                "</head>", '<meta name="robots" content="noindex, nofollow">\n</head>', 1
            )
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(html_text)
            count += 1
    return count


def _status_page(head, foot, head_assets, sid, lang, code):
    copy = lang_ui(lang)
    brand = _brand_name()
    action = copy.get("back_home", "Back to home")
    page_dir = dir_attr(lang)
    if code == 404:
        title = f"{copy.get('not_found_label', 'Page not found')} | {brand}"
        h1 = copy.get("not_found_h1", "404 · Page not found")
        message = copy.get("not_found_message", "The page you are looking for does not exist or has moved.")
    else:
        title = f"Error {code} | {brand}"
        h1 = f"Error {code}"
        message = copy.get("error_message", "An unexpected error occurred.")
    return f"""<!DOCTYPE html>
<html lang="{lang}"{page_dir}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{_esc(title)}</title>
<meta name="robots" content="noindex, nofollow">
<link rel="canonical" href="https://example.invalid/{code}">
{head_assets}
<style>
.sf-status{{max-width:760px;margin:0 auto;padding:72px 24px;text-align:center}}
.sf-status h1{{font-size:34px;color:#0a2a4a;margin:0 0 12px}}
.sf-status p{{color:#52677d;margin:0 0 26px}}
.sf-status a{{display:inline-block;color:#fff;background:#12b287;padding:12px 26px;border-radius:999px;text-decoration:none;font-weight:700}}
</style>
</head>
<body>
{head}
<main class="sf-status">
  <h1>{_esc(h1)}</h1>
  <p>{_esc(message)}</p>
  <a href="/">{_esc(action)}</a>
</main>
{foot}
</body>
</html>"""

def _posts_section(cards, sid, lang, total=None):
    """首页文章列表区块：展示最新 6 篇 + 全部文章入口 /blog/（避免旧文章成为孤岛）。"""
    copy = lang_ui(lang)
    is_vi = lang.lower().startswith("vi")
    kicker = copy.get("blog_kicker", "BLOG")
    h2 = copy.get("blog_title", "Technical guides")
    p = copy.get("blog_text", "")
    readmore = copy.get("readmore", "Read more →")
    view_all = _label(lang, "blog_view_all", "View all articles →")
    count = len(cards) if total is None else total

    items = []
    for c in cards[:6]:
        items.append(f'''      <a class="pc rv" href="/{_esc(c['slug'])}/">
        <span class="pc-date">{_esc(c['date'])}</span>
        <b>{_esc(c['title'])}</b>
        <span class="pc-desc">{_esc(c['desc'])}</span>
        <span class="pc-more">{_esc(readmore)}</span>
      </a>''')

    accent = "var(--accent,#e8762c)" if is_vi else "var(--brand-ink,#1a8fc9)"
    css = f"""
<style>
  .posts-sec{{padding:64px 0}}
  .pc-grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:20px}}
  .pc{{display:flex;flex-direction:column;gap:8px;background:var(--surface,#fff);border:1px solid var(--line,#e2ecf3);border-radius:var(--radius,14px);padding:22px;text-decoration:none;box-shadow:var(--shadow-1,0 4px 18px rgba(10,42,74,.08));transition:transform .25s ease,border-color .2s ease}}
  .pc:hover{{transform:translateY(-4px);border-color:var(--brand,#1a8fc9)}}
  .pc-date{{font-size:12px;color:var(--muted,#5b7188);letter-spacing:.08em}}
  .pc b{{font-size:16.5px;color:var(--ink,#0a2a4a);line-height:1.45;font-weight:600}}
  .pc-desc{{font-size:13.5px;color:var(--muted,#5b7188);line-height:1.6}}
  .pc-more{{margin-top:auto;font-size:13.5px;color:{accent};font-weight:600}}
  .pc-all{{margin-top:22px;font-size:14.5px}}
  .pc-all a{{color:{accent};font-weight:650;text-decoration:none}}
  .pc-all a:hover{{text-decoration:underline;text-underline-offset:3px}}
</style>
"""
    view_all_html = (
        f'    <p class="pc-all rv"><a href="/blog/">{_esc(view_all)}</a></p>\n' if count > 0 else ""
    )
    sec = f"""
{css}
<section class="posts-sec" id="blog">
  <div class="wrap">
    <div class="sec-head rv">
      <span class="kicker">{kicker}</span>
      <h2>{h2}</h2>
      <p>{p}</p>
    </div>
    <div class="pc-grid">
{chr(10).join(items)}
    </div>
{view_all_html}  </div>
</section>
"""
    return sec

def _faq_anchor(tpl):
    m = re.search(r'<section[^>]*id="faq".*?>', tpl)
    return m.group(0) if m else None

def _excerpt(body, n):
    t = re.sub(r"[#*>\-|]", " ", body)
    t = re.sub(r"\[|\]|\(|\)", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return (t[:n] + "…") if len(t) > n else t

def _esc(s):
    return (s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")

def _within_chars(value, limit):
    value = " ".join((value or "").split())
    return value if len(value) <= limit else value[: limit - 1].rstrip() + "…"

def _brand_name():
    """Brand used in titles/404: profile.company.brand when configured, else a neutral fallback."""
    try:
        profile = load_yaml(os.path.join(BASE, "content", "profile.yaml"))
        company = profile.get("company") if isinstance(profile, dict) else None
        if isinstance(company, dict):
            brand = str(company.get("brand") or "").strip()
            if brand:
                return brand
    except Exception:
        pass
    return "Brand"


def _title_tag(value, brand=None):
    brand = brand or _brand_name()
    value = " ".join((value or "").split())
    suffix = f" | {brand}"
    if len(value) + len(suffix) <= 70:
        return value + suffix
    return _within_chars(value, 70)

if __name__ == "__main__":
    main()
