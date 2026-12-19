#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate localized keyword candidates and merge free validation evidence."""
import csv
import datetime as dt
import hashlib
import json
import re
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE / "pipelines"))
from lib_yaml import load_yaml

INTENT_WEIGHT = {"transactional": 38, "commercial": 32, "informational": 24}
ENTITY_WEIGHT = {"product": 30, "application": 24, "problem": 20, "material": 26}
VALID_INTENTS = set(INTENT_WEIGHT)
VALID_PAGE_TYPES = {"home", "product", "article", "tool", "faq"}
VALID_FUNNELS = {"top", "middle", "bottom"}
SELECTED_PER_SITE = 6


def normalize_term(value):
    return re.sub(r"\s+", " ", str(value or "").strip().lower())


def normalize_header(value):
    return re.sub(r"[^a-z0-9]+", "_", str(value or "").strip().lower()).strip("_")


def parse_bool(value, default=False):
    text = str(value or "").strip().lower()
    if text in ("true", "yes", "y", "1", "valid", "local"):
        return True
    if text in ("false", "no", "n", "0", "invalid", "foreign"):
        return False
    return default


def parse_number(value, default=0.0):
    text = str(value or "").replace(",", "").replace("%", "").strip()
    match = re.search(r"-?\d+(?:\.\d+)?", text)
    if not match:
        return default
    try:
        return float(match.group())
    except ValueError:
        return default


def volume_band(value):
    if value <= 0:
        return "none"
    if value < 100:
        return "low"
    if value < 1000:
        return "medium"
    return "high"


def difficulty_band(value):
    text = str(value or "").strip().lower()
    if text in ("low", "bajo", "baja", "thấp"):
        return "low"
    if text in ("high", "alto", "alta", "cao"):
        return "high"
    if text in ("medium", "medio", "media", "trung bình"):
        return "medium"
    number = parse_number(text, -1)
    if number >= 70:
        return "high"
    if number >= 35:
        return "medium"
    return "low" if number >= 0 else "unknown"


def validate_registry(registry, configured_locales):
    locales = registry.get("locales")
    if not isinstance(locales, dict) or not locales:
        raise ValueError("terminology registry must contain locales")
    missing = [lang for lang in configured_locales if lang not in locales]
    if missing:
        raise ValueError("missing terminology locales: " + ", ".join(missing))

    for lang, locale_data in locales.items():
        entities = locale_data.get("entities") or []
        patterns = locale_data.get("patterns") or []
        if not entities or not patterns:
            raise ValueError(f"{lang}: entities and patterns cannot be empty")
        entity_ids = [item.get("id") for item in entities]
        pattern_ids = [item.get("id") for item in patterns]
        if len(entity_ids) != len(set(entity_ids)) or len(pattern_ids) != len(set(pattern_ids)):
            raise ValueError(f"{lang}: duplicate entity or pattern id")
        for item in entities:
            if not item.get("id") or not item.get("term") or not item.get("type"):
                raise ValueError(f"{lang}: entity id/term/type are required")
        for item in patterns:
            template = item.get("template", "")
            if template.count("{entity}") != 1:
                raise ValueError(f"{lang}/{item.get('id')}: template must contain one {{entity}}")
            if item.get("intent") not in VALID_INTENTS:
                raise ValueError(f"{lang}/{item.get('id')}: invalid intent")
            if item.get("page_type") not in VALID_PAGE_TYPES:
                raise ValueError(f"{lang}/{item.get('id')}: invalid page_type")
            if item.get("funnel") not in VALID_FUNNELS:
                raise ValueError(f"{lang}/{item.get('id')}: invalid funnel")


def load_csv_evidence(directory):
    by_term = {}
    files = []
    if not directory.is_dir():
        return by_term, files

    for path in sorted(directory.glob("*.csv")):
        if "template" in path.name.lower():
            continue
        try:
            rows = list(csv.reader(path.read_text(encoding="utf-8-sig").splitlines()))
        except UnicodeDecodeError:
            rows = list(csv.reader(path.read_text(encoding="gb18030", errors="ignore").splitlines()))
        header_index = None
        for index, row in enumerate(rows[:15]):
            normalized = [normalize_header(cell) for cell in row]
            if any(cell in ("keyword", "term", "search_term", "termino", "palabra_clave") for cell in normalized):
                header_index = index
                break
        if header_index is None:
            continue
        headers = [normalize_header(cell) for cell in rows[header_index]]
        aliases = {
            "keyword": "term",
            "search_term": "term",
            "termino": "term",
            "palabra_clave": "term",
            "avg_monthly_searches": "volume",
            "average_monthly_searches": "volume",
            "search_volume": "volume",
            "competition": "competition",
            "competition_indexed_value": "competition",
            "country": "country",
            "market": "country",
            "language": "language",
            "locale": "language",
            "local_serp": "local_serp",
            "serp_b2b_ratio": "serp_b2b_ratio",
            "b2b_ratio": "serp_b2b_ratio",
            "relevance": "relevance",
            "source": "source",
            "evidence_url": "evidence_url",
            "url": "evidence_url",
        }
        mapped_headers = {aliases.get(header, header): index for index, header in enumerate(headers)}
        count = 0
        for row in rows[header_index + 1:]:
            if not row or not row[0].strip():
                continue
            def cell(name, default=""):
                index = mapped_headers.get(name)
                return row[index].strip() if index is not None and index < len(row) else default

            term = cell("term")
            if not term:
                continue
            raw_volume = parse_number(cell("volume"), 0)
            evidence = {
                "volume": int(raw_volume),
                "volume_band": volume_band(raw_volume),
                "competition": difficulty_band(cell("competition")),
                "country": cell("country"),
                "language": cell("language"),
                "local_serp": parse_bool(cell("local_serp")),
                "serp_b2b_ratio": parse_number(cell("serp_b2b_ratio")),
                "relevance": parse_number(cell("relevance")),
                "source": cell("source") or path.stem,
                "evidence_url": cell("evidence_url"),
                "file": path.name,
            }
            locale = evidence["language"].replace("-", "_")
            key = (normalize_term(term), locale) if locale else normalize_term(term)
            by_term[key] = evidence
            count += 1
        files.append({"file": path.name, "validated_rows": count})
    return by_term, files


def required_answers(intent):
    if intent == "transactional":
        return ["product specifications", "MOQ", "lead time", "payment terms", "shipping terms", "verifiable evidence"]
    if intent == "commercial":
        return ["application conditions", "selection criteria", "comparison", "total cost impact", "inquiry path"]
    return ["problem symptoms", "selection method", "maintenance points", "common mistakes", "FAQ"]


def generate_candidates(site, locale_data):
    candidates = []
    for entity in locale_data.get("entities", []):
        for pattern in locale_data.get("patterns", []):
            term = pattern["template"].replace("{entity}", entity["term"])
            digest = hashlib.sha256(f"{site['id']}:{term}".encode("utf-8")).hexdigest()[:12]
            base_score = (
                INTENT_WEIGHT[pattern["intent"]]
                + ENTITY_WEIGHT.get(entity["type"], 18)
                + (8 if "core" in entity.get("tags", []) else 0)
            )
            candidates.append({
                "id": f"kw-{digest}",
                "site": site["id"],
                "lang": site["lang"],
                "term": term,
                "entity": entity["id"],
                "pattern": pattern["id"],
                "intent": pattern["intent"],
                "page_type": pattern["page_type"],
                "funnel": pattern["funnel"],
                "status": "generated",
                "base_score": base_score,
                "score": base_score,
                "validation": None,
                "brief": {"required_answers": required_answers(pattern["intent"])},
            })
    return candidates


def merge_evidence(candidates, evidence_by_term):
    for item in candidates:
        term_key = normalize_term(item["term"])
        evidence = evidence_by_term.get((term_key, item["lang"])) or evidence_by_term.get(term_key)
        if not evidence:
            continue
        relevance = min(max(evidence.get("relevance", 0), 0), 1)
        b2b = min(max(evidence.get("serp_b2b_ratio", 0), 0), 1)
        score = item["base_score"] + round(20 * relevance + 10 * b2b)
        if evidence.get("local_serp"):
            score += 6
        if evidence.get("volume_band") == "medium":
            score += 5
        elif evidence.get("volume_band") == "high":
            score += 8

        validated = (
            evidence.get("volume", 0) > 0
            and evidence.get("local_serp") is True
            and relevance >= 0.6
            and b2b >= 0.15
        )
        rejected = relevance < 0.4 or evidence.get("volume", 0) <= 0 or evidence.get("local_serp") is False
        item["validation"] = evidence
        item["score"] = score
        item["status"] = "validated" if validated else "rejected" if rejected else "needs_review"


def main():
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    registry = load_yaml(str(BASE / "content" / "terminology.yaml"))
    profile_report_path = BASE / "state" / "profile_report.json"
    profile_report = json.loads(profile_report_path.read_text(encoding="utf-8")) if profile_report_path.is_file() else {}
    configured_locales = [site["lang"] for site in cfg.get("sites", [])]
    validate_registry(registry, configured_locales)

    evidence, evidence_files = load_csv_evidence(BASE / "content" / "keyword-research")
    report_by_site = {}
    candidates = []
    for site in cfg.get("sites", []):
        site_candidates = generate_candidates(site, registry["locales"][site["lang"]])
        merge_evidence(site_candidates, evidence)
        site_candidates.sort(key=lambda item: (-item["score"], normalize_term(item["term"])))
        selected = 0
        for item in site_candidates:
            if item["status"] == "validated" and selected < SELECTED_PER_SITE:
                item["status"] = "selected"
                selected += 1
        candidates.extend(site_candidates)
        report_by_site[site["id"]] = {
            "lang": site["lang"],
            "generated": len(site_candidates),
            "validated": sum(item["status"] in ("validated", "selected") for item in site_candidates),
            "selected": sum(item["status"] == "selected" for item in site_candidates),
            "needs_review": sum(item["status"] == "needs_review" for item in site_candidates),
            "rejected": sum(item["status"] == "rejected" for item in site_candidates),
        }

    report = {
        "version": 1,
        "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
        "mode": "phase1-generation-plus-free-validation",
        "profile_readiness": {
            "score": profile_report.get("overall_score"),
            "readiness": profile_report.get("readiness"),
        },
        "selection_note": "Selected terms are production recommendations based on attached free evidence; no traffic or ranking outcome is promised.",
        "evidence_files": evidence_files,
        "sites": report_by_site,
        "totals": {
            "generated": len(candidates),
            "validated": sum(item["status"] in ("validated", "selected") for item in candidates),
            "selected": sum(item["status"] == "selected" for item in candidates),
            "needs_review": sum(item["status"] == "needs_review" for item in candidates),
            "rejected": sum(item["status"] == "rejected" for item in candidates),
        },
        "candidates": candidates,
    }
    (BASE / "state" / "keyword_research.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    log = ["[00_keyword] 本地关键词前置研究："]
    for site_id, summary in report_by_site.items():
        log.append(
            f"  {site_id}: generated={summary['generated']}, "
            f"validated={summary['validated']}, selected={summary['selected']}"
        )
    log.append(f"  免费验证文件：{len(evidence_files)} 个 / 证据行 {sum(item['validated_rows'] for item in evidence_files)} 条")
    with (BASE / "state" / "pipeline.log").open("a", encoding="utf-8") as handle:
        handle.write("\n".join(log) + "\n")
    print("\n".join(log))


if __name__ == "__main__":
    main()
