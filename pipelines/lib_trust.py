#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Trust ledger for automated sites: entity, evidence, placeholder scan and gates.

Trust is treated as data, not as a writing style. Each site keeps a `trust:`
block in content/site-facts.yaml; trust pages (/about/, /quality/, /cases/,
/factory/) are rendered only from that block, and real sites stay out of search
indexes until the block is complete and no placeholder text is left in dist.

Site modes (`trust_mode` in sites.config.yaml):
  demo    internal / sample site: pending checks are reported, no gate, no noindex
  preview default for new sites: incomplete trust -> build injects noindex,
          audit reports PENDING (deploy possible, indexing blocked)
  live    launched site: incomplete trust / placeholders -> audit FAIL (CI red)
"""
from calendar import monthrange
from pathlib import Path
import datetime as dt
import re

from lib_langs import ui as lang_ui
from lib_yaml import load_yaml

BASE = Path(__file__).resolve().parent.parent

TRUST_ROUTES = ("/about/", "/quality/", "/cases/", "/factory/")

TRUST_ROUTE_KEYS = {
    "/about/": {
        "nav": "trust_nav_about", "title": "trust_about_title",
        "default_nav": "About us", "default_title": "About {brand}",
    },
    "/quality/": {
        "nav": "trust_nav_quality", "title": "trust_quality_title",
        "default_nav": "Quality", "default_title": "Quality & certifications",
    },
    "/cases/": {
        "nav": "trust_nav_cases", "title": "trust_cases_title",
        "default_nav": "Cases", "default_title": "Projects & field data",
    },
    "/factory/": {
        "nav": "trust_nav_factory", "title": "trust_factory_title",
        "default_nav": "Factory", "default_title": "Factory & equipment",
    },
}

# Placeholder signals that must never reach a real site. Keep them specific:
# bare words like "todo" collide with Spanish, so uppercase markers only.
PLACEHOLDER_RULES = (
    ("placeholder_phone", re.compile(r"\+?\d{1,3}[\s\-().]{0,4}0{3,}[\s\-().]{0,4}0{3,}")),
    (
        "placeholder_email",
        re.compile(
            r"[\w.+-]+@(?:[\w-]+\.)*[\w-]*(?:example|placeholder|yourdomain|your-domain)[\w-]*\.[a-z]{2,}",
            re.I,
        ),
    ),
    ("placeholder_domain", re.compile(r"\b(?:www\.)?example\.(?:com|org|net|invalid)\b", re.I)),
    (
        "placeholder_text",
        re.compile(
            r"\b(?:TODO|FIXME|TBD|PLACEHOLDER|YOUR COMPANY NAME|YOUR DOMAIN)\b|lorem ipsum|待补充|待定|占位",
            re.I,
        ),
    ),
)


# ---------------------------------------------------------------------------
# data loading
# ---------------------------------------------------------------------------

def _text(value):
    if value is None or isinstance(value, (dict, list)):
        return ""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return str(value).strip()


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _list(value):
    return value if isinstance(value, list) else []


def load_site_facts(base=BASE):
    try:
        data = load_yaml(str(Path(base) / "content" / "site-facts.yaml"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def get_site_entry(site_id, base=BASE):
    sites = _mapping(load_site_facts(base).get("sites"))
    return _mapping(sites.get(site_id))


def get_ledger(site_id, base=BASE):
    return _mapping(get_site_entry(site_id, base).get("trust"))


def trust_mode(site):
    """demo / preview (default) / live — see module docstring."""
    site = site or {}
    raw = str(site.get("trust_mode") or "").strip().lower()
    if site.get("demo") is True or raw == "demo":
        return "demo"
    if raw == "live":
        return "live"
    return "preview"


def parse_date(value):
    """Lenient ISO-like date: YYYY, YYYY-MM or YYYY-MM-DD -> date (month/year end)."""
    match = re.match(r"^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?", _text(value))
    if not match:
        return None
    year = int(match.group(1))
    month = int(match.group(2) or 12)
    month = min(max(month, 1), 12)
    day = int(match.group(3) or monthrange(year, month)[1])
    try:
        return dt.date(year, month, min(max(day, 1), monthrange(year, month)[1]))
    except ValueError:
        return None


def asset_path(site_id, rel, base=BASE, dist_dir=None):
    """Resolve a ledger asset (certificate scan, factory photo/video) inside the site."""
    raw = _text(rel)
    if not raw or raw.startswith(("http://", "https://")):
        return None
    rel = raw.lstrip("/")
    parts = [part for part in rel.split("/") if part]
    if not parts or ".." in parts:
        return None
    candidates = [Path(base) / "sites" / str(site_id or "") / rel]
    if dist_dir is not None:
        candidates.append(Path(dist_dir) / rel)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


# ---------------------------------------------------------------------------
# ledger view (normalized, display-ready; only real data, never invented)
# ---------------------------------------------------------------------------

def trust_view(site, base=BASE):
    site = site or {}
    sid = str(site.get("id") or "")
    entry = get_site_entry(sid, base)
    ledger = _mapping(entry.get("trust"))

    entity_raw = _mapping(ledger.get("entity"))
    entity = {
        "legal_name": _text(entity_raw.get("legal_name")),
        "founded": _text(entity_raw.get("founded")),
        "location": _text(entity_raw.get("location")),
        "address": _text(entity_raw.get("address")),
        "markets": _text(entity_raw.get("markets")),
    }

    contacts_raw = _mapping(ledger.get("contacts"))
    contacts = {
        "phone": _text(contacts_raw.get("phone")),
        "whatsapp": _text(contacts_raw.get("whatsapp")),
        "email": _text(contacts_raw.get("email")),
        "hours": _text(contacts_raw.get("hours")),
        "sla": _text(contacts_raw.get("sla")),
    }

    certifications = []
    for item in _list(ledger.get("certifications")):
        cert = _mapping(item)
        scan = _text(cert.get("scan"))
        certifications.append({
            "name": _text(cert.get("name")),
            "number": _text(cert.get("number")),
            "issuer": _text(cert.get("issuer")),
            "scope": _text(cert.get("scope")),
            "valid_until": _text(cert.get("valid_until")),
            "scan": scan,
            "scan_exists": bool(scan) and asset_path(sid, scan, base) is not None,
        })

    factory_raw = _mapping(ledger.get("factory"))
    photos = []
    for item in _list(factory_raw.get("photos")):
        photo = {"src": _text(item), "caption": ""} if isinstance(item, str) else {
            "src": _text(_mapping(item).get("src")),
            "caption": _text(_mapping(item).get("caption")),
        }
        if not photo["src"]:
            continue
        photo["exists"] = asset_path(sid, photo["src"], base) is not None
        photo["url"] = "/" + photo["src"].lstrip("/")
        photos.append(photo)
    video_raw = factory_raw.get("video")
    if isinstance(video_raw, dict):
        video_src = _text(video_raw.get("src"))
        video_poster = _text(video_raw.get("poster") or factory_raw.get("video_poster"))
    else:
        video_src = _text(video_raw)
        video_poster = _text(factory_raw.get("video_poster"))
    factory = {
        "capacity": _text(factory_raw.get("capacity")),
        "lines": _text(factory_raw.get("lines")),
        "location": _text(factory_raw.get("location")),
        "photos": photos,
        "video": video_src,
        "video_url": ("/" + video_src.lstrip("/")) if video_src else "",
        "video_exists": bool(video_src) and asset_path(sid, video_src, base) is not None,
        "video_poster_url": ("/" + video_poster.lstrip("/")) if video_poster else "",
        "video_poster_exists": bool(video_poster) and asset_path(sid, video_poster, base) is not None,
    }

    warranty_raw = _mapping(ledger.get("warranty"))
    warranty = {
        "period": _text(warranty_raw.get("period")),
        "coverage": _text(warranty_raw.get("coverage")),
        "exclusions": _text(warranty_raw.get("exclusions")),
    }

    cases = []
    for item in _list(ledger.get("cases")):
        case = _mapping(item)
        cases.append({
            "country": _text(case.get("country")),
            "industry": _text(case.get("industry")),
            "capacity": _text(case.get("capacity_m3d") or case.get("capacity")),
            "process": _text(case.get("process")),
            "result": _text(case.get("result")),
            "year": _text(case.get("year")),
        })

    testing = []
    for item in _list(ledger.get("testing")):
        row = _mapping(item)
        testing.append({
            "title": _text(row.get("title")),
            "summary": _text(row.get("summary")),
            "year": _text(row.get("year")),
        })

    team = []
    for item in _list(ledger.get("team")):
        row = _mapping(item)
        if _text(row.get("name")):
            team.append({"name": _text(row.get("name")), "role": _text(row.get("role"))})

    figures = []
    for item in _list(entry.get("trust_strip")):
        row = _mapping(item)
        value = _text(row.get("value"))
        label = _text(row.get("label"))
        if value:
            figures.append({"key": _text(row.get("key")), "value": value, "label": label})

    return {
        "site": sid,
        "mode": trust_mode(site),
        "lang": str(site.get("lang") or ""),
        "entity": entity,
        "contacts": contacts,
        "certifications": certifications,
        "factory": factory,
        "warranty": warranty,
        "cases": [case for case in cases if any(case.values())],
        "testing": [row for row in testing if row["title"] or row["summary"]],
        "quality_notes": [line for line in (_text(x) for x in _list(ledger.get("quality_notes"))) if line],
        "team": team,
        "figures": figures,
        "same_as": [url for url in (_text(x) for x in _list(ledger.get("same_as"))) if url.startswith(("http://", "https://"))],
        "last_verified": _text(ledger.get("last_verified")),
    }


# ---------------------------------------------------------------------------
# placeholder scan + completeness evaluation
# ---------------------------------------------------------------------------

def scan_placeholders(dist_dir):
    """Find leftover demo contact details / placeholder markers in built HTML."""
    dist = Path(dist_dir) if dist_dir else None
    hits = []
    if dist is None or not dist.is_dir():
        return hits
    for path in sorted(dist.rglob("*.html")):
        name = path.name.lower()
        if name == "404.html" or (name.startswith("google") and name.endswith(".html")):
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        for kind, pattern in PLACEHOLDER_RULES:
            for match in pattern.finditer(text):
                hits.append({
                    "file": path.relative_to(dist).as_posix(),
                    "kind": kind,
                    "match": match.group(0).strip()[:80],
                })
                if sum(1 for hit in hits if hit["file"] == path.relative_to(dist).as_posix() and hit["kind"] == kind) >= 2:
                    break
    return hits


def evaluate_trust(site, base=BASE, dist_dir=None, today=None):
    """Completeness of the trust ledger + placeholder scan result."""
    today = today or dt.date.today()
    view = trust_view(site, base)
    mode = view["mode"]
    missing = []
    entity = view["entity"]
    contacts = view["contacts"]

    if not entity["legal_name"]:
        missing.append("entity.legal_name")
    if not (entity["location"] or entity["address"]):
        missing.append("entity.location")
    if not contacts["email"]:
        missing.append("contacts.email")
    if not (contacts["phone"] or contacts["whatsapp"]):
        missing.append("contacts.phone")

    expired = []
    soon = []
    certs = view["certifications"]
    if not certs:
        missing.append("certifications")
    for index, cert in enumerate(certs, 1):
        for field in ("name", "number", "issuer", "valid_until"):
            if not cert[field]:
                missing.append(f"certifications[{index}].{field}")
        if not cert["scan_exists"]:
            missing.append(f"certifications[{index}].scan")
        if cert["valid_until"]:
            end = parse_date(cert["valid_until"])
            if end is None:
                missing.append(f"certifications[{index}].valid_until")
            elif end < today:
                expired.append(f"{cert['name'] or index} ({cert['valid_until']})")
            elif end <= today + dt.timedelta(days=90):
                soon.append(f"{cert['name'] or index} ({cert['valid_until']})")

    if not view["cases"] and not view["testing"]:
        missing.append("cases|testing")
    for index, case in enumerate(view["cases"], 1):
        for field in ("country", "industry", "capacity", "result", "year"):
            if not case[field]:
                missing.append(f"cases[{index}].{field}")

    factory = view["factory"]
    visible_photos = [photo for photo in factory["photos"] if photo.get("exists")]
    if len(visible_photos) < 2 and not factory["video_exists"]:
        missing.append("factory.photos|video")

    if not view["last_verified"]:
        missing.append("last_verified")

    placeholders = scan_placeholders(dist_dir) if dist_dir else []
    complete = not missing and not expired and not placeholders
    return {
        "site": view["site"],
        "mode": mode,
        "complete": complete,
        "missing": missing,
        "expired": expired,
        "expiring_soon": soon,
        "placeholders": placeholders,
        "placeholder_count": len(placeholders),
        "cert_count": len(certs),
        "case_count": len(view["cases"]),
        "testing_count": len(view["testing"]),
        "photo_count": len(visible_photos),
        "has_video": factory["video_exists"],
        "last_verified": view["last_verified"],
    }


# ---------------------------------------------------------------------------
# structured data + llms helpers
# ---------------------------------------------------------------------------

def organization_schema(view, brand, home_url, logo_url="", languages=None):
    """Organization JSON-LD from the trust ledger; only populated fields are emitted."""
    entity = view["entity"]
    contacts = view["contacts"]
    base_url = home_url.rstrip("/") + "/"
    org = {
        "@context": "https://schema.org",
        "@type": "Organization",
        "@id": base_url + "#organization",
        "name": brand or entity["legal_name"],
        "url": base_url,
    }
    if entity["legal_name"]:
        org["legalName"] = entity["legal_name"]
    if entity["founded"]:
        org["foundingDate"] = entity["founded"]
    if logo_url:
        org["logo"] = logo_url
    address_line = entity["address"] or entity["location"]
    if address_line:
        address = {"@type": "PostalAddress"}
        if entity["location"]:
            address["addressLocality"] = entity["location"]
        if entity["address"]:
            address["streetAddress"] = entity["address"]
        if not entity["location"]:
            address["addressLocality"] = address_line
        org["address"] = address
    phone = contacts["phone"] or contacts["whatsapp"]
    contact_point = {"@type": "ContactPoint", "contactType": "sales"}
    if phone:
        contact_point["telephone"] = phone
    if contacts["email"]:
        contact_point["email"] = contacts["email"]
    if languages:
        contact_point["availableLanguage"] = list(languages)
    if len(contact_point) > 2:
        org["contactPoint"] = [contact_point]
    if view["same_as"]:
        org["sameAs"] = view["same_as"]
    if entity["markets"]:
        org["areaServed"] = entity["markets"]
    return org


def trust_route_label(route, lang):
    meta = TRUST_ROUTE_KEYS.get(route) or {}
    ui = lang_ui(lang)
    return ui.get(meta.get("nav", "")) or meta.get("default_nav") or route


def trust_page_title(route, lang, brand):
    meta = TRUST_ROUTE_KEYS.get(route) or {}
    ui = lang_ui(lang)
    raw = ui.get(meta.get("title", "")) or meta.get("default_title") or ""
    return raw.replace("{brand}", brand or "").strip()


def trust_links_markdown(site, lang):
    """Markdown link list for the four trust pages (used by llms.txt / llms-full.txt)."""
    from lib_sites import site_url

    lines = []
    for route in TRUST_ROUTES:
        lines.append(f"- [{trust_route_label(route, lang)}]({site_url(site, route)})")
    return lines


def trust_fact_lines(view, lang, pending=False):
    """Verifiable company facts for AI context bundles (only populated fields)."""
    ui = lang_ui(lang)
    entity = view["entity"]
    contacts = view["contacts"]
    lines = []

    def add(label_key, value, default_label):
        if value:
            lines.append(f"- {ui.get(label_key, default_label)}: {value}")

    add("trust_legal_name", entity["legal_name"], "Legal name")
    add("trust_founded", entity["founded"], "Founded")
    add("trust_location", entity["location"], "Location")
    add("trust_address", entity["address"], "Address")
    add("trust_markets", entity["markets"], "Markets served")
    add("trust_phone", contacts["phone"], "Phone")
    add("trust_whatsapp", contacts["whatsapp"], "WhatsApp")
    add("trust_email", contacts["email"], "Email")
    add("trust_sla", contacts["sla"], "Response time")
    for cert in view["certifications"]:
        if not cert["name"]:
            continue
        parts = [cert["name"]]
        if cert["number"]:
            parts.append(cert["number"])
        if cert["issuer"]:
            parts.append(cert["issuer"])
        if cert["valid_until"]:
            parts.append(f"{ui.get('trust_cert_valid', 'Valid until')} {cert['valid_until']}")
        lines.append(f"- {ui.get('trust_certs_heading', 'Certifications')}: " + " — ".join(parts))
    factory = view["factory"]
    if factory["capacity"]:
        lines.append(f"- {ui.get('trust_factory_capacity', 'Capacity')}: {factory['capacity']}")
    if view["last_verified"]:
        lines.append(f"- {ui.get('trust_last_verified', 'Last verified')}: {view['last_verified']}")
    if pending:
        lines.append(f"- {ui.get('trust_llms_pending', 'Verification status: pending')}")
    return lines
