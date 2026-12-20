#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shared helpers for the two deployment modes (no global mode switch needed).

Mode A — 国别域名 / 独立域名:
    each site has its own domain (and normally its own deploy project);
    every site is a deploy group of its own, base_path defaults to "/".

Mode B — 单域名 + 语言子目录:
    several sites share one domain AND one deploy project;
    one root site has base_path "/" (default language, served at the domain root),
    the other languages use base_path like "/vi-vn/" or "/es-mx/".

Sites with the same (normalized) domain automatically form a deploy group.
The group's id is its root site's id; group files live in dist/<root_id>/ and
the secondary languages live under dist/<root_id>/<base_path>/.
"""
from pathlib import Path
import re

SEGMENT_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


class ConfigError(ValueError):
    """Raised when sites.config.yaml cannot be turned into valid deploy groups."""


def normalize_base_path(value):
    """Return "/" or "/lang/" / "/lang/sub/" (lowercase, no query/fragment)."""
    raw = "" if value is None else str(value).strip()
    if not raw or raw == "/":
        return "/"
    if "://" in raw or any(ch in raw for ch in "?#\\"):
        raise ConfigError(
            f'base_path 格式不对（"{value}"）：只能写路径，例如 / 或 /vi-vn/'
        )
    segments = [part for part in raw.strip("/").split("/") if part]
    if not segments:
        return "/"
    cleaned = []
    for part in segments:
        seg = part.strip().lower()
        if not SEGMENT_RE.match(seg):
            raise ConfigError(
                f'base_path 格式不对（"{value}"）：每段只能用小写字母/数字/连字符，例如 /vi-vn/'
            )
        cleaned.append(seg)
    return "/" + "/".join(cleaned) + "/"


def site_base_path(site):
    return normalize_base_path((site or {}).get("base_path"))


def plan_groups(sites):
    """Validate and annotate sites for both modes; return deploy groups.

    Mutates each site dict (in place) with normalized keys used downstream:
      base_path, group_root, group_size
    """
    if not isinstance(sites, list) or not sites:
        raise ConfigError("sites.config.yaml 没有任何站点（sites: []）")

    errors = []
    seen_ids = set()
    normalized = []
    for raw in sites:
        if not isinstance(raw, dict):
            errors.append("sites 里有不是对象的条目")
            continue
        sid = str(raw.get("id") or "").strip()
        if not sid:
            errors.append("存在缺少 id 的站点")
            continue
        if sid in seen_ids:
            errors.append(f"站点 id 重复：{sid}")
            continue
        seen_ids.add(sid)
        try:
            raw["base_path"] = normalize_base_path(raw.get("base_path"))
        except ConfigError as exc:
            errors.append(f"{sid}: {exc}")
            raw["base_path"] = "/"
        domain = (
            str(raw.get("domain") or "")
            .strip()
            .replace("https://", "")
            .replace("http://", "")
            .strip("/")
            .lower()
        )
        if not domain:
            errors.append(f"{sid}: 缺少 domain（绑定正式域名或 pages.dev 测试域名都行）")
        else:
            raw["domain"] = domain
        raw["_domain_key"] = domain or f"__no_domain__:{sid}"
        deploy = raw.get("deploy") if isinstance(raw.get("deploy"), dict) else {}
        raw["_project_key"] = str(deploy.get("project") or "").strip()
        normalized.append(raw)

    grouped = {}
    order = []
    for site in normalized:
        key = site["_domain_key"]
        if key not in grouped:
            grouped[key] = []
            order.append(key)
        grouped[key].append(site)

    groups = []
    project_domains = {}
    for key in order:
        members = grouped[key]
        sid_list = [s["id"] for s in members]
        domain = members[0]["_domain_key"]
        roots = [s for s in members if s["base_path"] == "/"]

        projects = {s["_project_key"] for s in members if s["_project_key"]}
        if len(projects) > 1:
            errors.append(
                f"同一域名 {domain} 的站点必须共用同一个 deploy.project（现在是：{', '.join(sorted(projects))}）"
            )
        if len(members) > 1:
            if any(not s["_project_key"] for s in members):
                errors.append(
                    f"同一域名 {domain} 的多语言站点需要在 deploy.project 填写同一个 Cloudflare Pages 项目名（站点：{', '.join(sid_list)}）"
                )
            providers = {
                str((s.get("deploy") or {}).get("provider") or "")
                for s in members
                if str((s.get("deploy") or {}).get("provider") or "")
            }
            if len(providers) > 1:
                errors.append(
                    f"同一域名 {domain} 的站点 deploy.provider 必须一致（现在是：{', '.join(sorted(providers))}）"
                )

        project = next(iter(projects)) if len(projects) == 1 else ""
        if project:
            other = project_domains.get(project)
            if other and other != domain:
                errors.append(
                    f"deploy.project {project} 同时被多个域名使用（{other} / {domain}），一个 Pages 项目只能服务一个域名"
                )
            project_domains.setdefault(project, domain)

        if len(members) == 1:
            root = members[0]
            if root["base_path"] != "/":
                errors.append(
                    f"{root['id']}: base_path 是 {root['base_path']}，但该域名下没有 base_path 为 / 的默认语言站点"
                )
                root["base_path"] = "/"
        else:
            if len(roots) != 1:
                if not roots:
                    errors.append(
                        f"同一域名 {domain} 下必须有一个 base_path 为 / 的默认语言站点（{', '.join(sid_list)}）"
                    )
                else:
                    errors.append(
                        f"同一域名 {domain} 下只能有一个 base_path 为 / 的默认语言站点（{', '.join(r['id'] for r in roots)}）"
                    )
                root = members[0]
            else:
                root = roots[0]
            paths = {}
            for s in members:
                bp = s["base_path"]
                if bp in paths:
                    errors.append(
                        f"同一域名 {domain} 下 base_path 重复：{bp}（{paths[bp]} 与 {s['id']}）"
                    )
                else:
                    paths[bp] = s["id"]
            ordered_paths = list(paths.items())
            for i, (pa, ida) in enumerate(ordered_paths):
                for pb, idb in ordered_paths[i + 1:]:
                    if pa != "/" and pb != "/" and (pa.startswith(pb) or pb.startswith(pa)):
                        errors.append(
                            f"同一域名 {domain} 下 base_path 不能嵌套：{pa}（{ida}）与 {pb}（{idb}）"
                        )

        group_id = root["id"]
        for s in members:
            s["group_root"] = group_id
            s["group_size"] = len(members)
        first_deploy = next(
            (s.get("deploy") for s in members if isinstance(s.get("deploy"), dict)), {}
        ) or {}
        groups.append(
            {
                "id": group_id,
                "domain": members[0].get("domain", ""),
                "project": project,
                "provider": str(first_deploy.get("provider") or ""),
                "root": root,
                "sites": members,
            }
        )

    if errors:
        raise ConfigError("\n".join(errors))
    return groups


def public_path(site, route):
    """Site route ("/", "/slug/") -> public URL path ("/vi-vn/slug/")."""
    base = site_base_path(site)
    value = str(route if route is not None else "/").strip() or "/"
    if not value.startswith("/"):
        value = "/" + value
    if base == "/":
        return value
    if value == "/":
        return base
    return base + value.lstrip("/")


def site_url(site, route="/"):
    host = str((site or {}).get("domain") or "").strip().rstrip("/")
    return f"https://{host}{public_path(site, route)}"


def site_public_root(site):
    return site_url(site, "/").rstrip("/")


def site_dist_dir(site, base):
    """Local build directory for one site subtree (group root + base_path)."""
    base_path = site_base_path(site)
    root_id = (site or {}).get("group_root") or (site or {}).get("id") or ""
    root = Path(base) / "dist" / root_id
    rel = base_path.strip("/")
    return root / rel if rel else root


def group_dist_dir(group, base):
    return Path(base) / "dist" / (group.get("id") or "")


def remove_tree(path):
    """Delete a build directory file-by-file.

    Removes files individually instead of one bulk recursive delete, so large
    old build trees stay under per-request deletion limits and Windows
    read-only leftovers are handled gracefully.
    """
    target = Path(path)
    if not target.exists() and not target.is_symlink():
        return
    if target.is_file() or target.is_symlink():
        try:
            target.unlink()
        except FileNotFoundError:
            pass
        return
    for child in sorted(target.iterdir()):
        remove_tree(child)
    try:
        target.rmdir()
    except OSError:
        pass
