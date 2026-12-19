#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Normalize enterprise evidence and score readiness before site generation."""
import datetime as dt
import json
import os
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE / "pipelines"))
from lib_yaml import load_yaml


DIMENSIONS = {
    "identity": {
        "weight": 20,
        "checks": [
            ("company.name_zh", "company", "name_zh", "请提供公司中文名称。", 4, False),
            ("company.name_en", "company", "name_en", "请提供公司英文名称及对外拼写。", 4, True),
            ("company.location", "company", "location", "请提供工厂或公司所在地。", 3, False),
            ("company.founded", "company", "founded", "请提供成立年份或可验证的经营年限。", 3, False),
            ("company.employees", "company", "employees", "请提供员工规模或区间。", 3, False),
            ("company.certifications", "company", "certifications", "请列出现有认证及证书编号/有效期。", 3, True),
        ],
    },
    "positioning": {
        "weight": 25,
        "checks": [
            ("positioning.industry", "positioning", "industry", "请说明一级行业和细分行业。", 5, True),
            ("positioning.category", "positioning", "category", "请用一句话定义客户应记住的产品类别。", 5, True),
            ("positioning.key_products", "positioning", "key_products", "请列出首批主推产品/规格。", 7, True),
            ("positioning.core_strengths", "positioning", "core_strengths", "请提供至少 3 个可证明的差异化优势。", 5, False),
            ("positioning.forbidden_claims", "positioning", "forbidden_claims", "请列出不能出现在页面上的承诺或敏感表述。", 3, False),
        ],
    },
    "export_evidence": {
        "weight": 25,
        "checks": [
            ("export_facts.experience_years", "export_facts", "experience_years", "请提供出口或行业经验年限。", 5, False),
            ("export_facts.export_markets", "export_facts", "export_markets", "请列出目标国家和已服务市场。", 7, True),
            ("export_facts.reference_cases", "export_facts", "reference_cases", "请提供可展示的客户案例、项目照片或验收资料。", 6, False),
            ("export_facts.moq", "export_facts", "moq", "请提供 MOQ 或计价单位。", 3, True),
            ("export_facts.lead_time", "export_facts", "lead_time", "请提供常规交期和加急交期。", 2, True),
            ("export_facts.payment_terms", "export_facts", "payment_terms", "请提供可接受的付款方式。", 2, True),
        ],
    },
    "operations": {
        "weight": 15,
        "checks": [
            ("ops_notes", None, "ops_notes", "请补充响应 SLA、验厂方式、售后和运输说明。", 6, False),
            ("contacts", None, "contacts", "请提供询盘接收邮箱/WhatsApp 及响应时区。", 5, True),
            ("multilingual_support", None, "multilingual_support", "请说明可支持的小语种沟通能力。", 4, False),
        ],
    },
    "brand_assets": {
        "weight": 20,
        "checks": [
            ("brand_assets.logo", "brand_assets", "logo", "请提供公司 Logo（清晰 PNG/SVG，用于页头/页脚与品牌一致性）。", 3, False),
            ("brand_assets.hero_image", "brand_assets", "hero_image", "请提供首屏主视觉底图（真实工厂/产线/产品/场景横图，≥1600px；可用 scripts/intake_profile.mjs 从官网/上传资料采集，scaffold --hero-image auto 会直接使用）。", 7, True),
            ("brand_assets.photo_library", "brand_assets", "photo_library", "请提供产品/工厂/应用场景实拍图（用于产品卡与案例；禁止用网图冒充客户素材）。", 4, False),
            ("brand_assets.theme_color", "brand_assets", "theme_color", "请确认品牌主色（#RRGGBB，用于按钮与强调色）。", 2, False),
            ("brand_assets.visual_tone", "brand_assets", "visual_tone", "请确认品牌视觉风格与语气（如：专业工程 / 高性价比工厂 / 高端定制）。", 2, False),
            ("brand_assets.official_website", "brand_assets", "official_website", "请提供企业官网 URL（用于补充文案、图片素材与品牌信号）。", 2, False),
        ],
    },
    "data_sources": {
        "weight": 15,
        "checks": [
            ("data_sources", None, "data_sources", "请补充官网、目录、案例或证书等资料来源。", 8, False),
            ("materials", None, "__materials__", "请把客户资料放入 content/materials/。", 7, False),
        ],
    },
}


def has_value(value):
    if isinstance(value, (list, dict)):
        return bool(value)
    return value not in (None, "")


def build_readiness_report(profile, materials, terminology):
    company = profile.get("company", {})
    dimensions = {}
    questions = []
    critical_missing = []
    overall_weight = 0
    overall_score = 0

    for name, spec in DIMENSIONS.items():
        checks = []
        earned = 0
        possible = 0
        for field, section, key, question, weight, critical in spec["checks"]:
            if key == "__materials__":
                value = materials
            elif section is None:
                value = profile.get(key)
            else:
                value = profile.get(section, {}).get(key)
            present = has_value(value)
            possible += weight
            if present:
                earned += weight
            else:
                questions.append({
                    "field": field,
                    "priority": "critical" if critical else "recommended",
                    "question": question,
                })
                if critical:
                    critical_missing.append(field)
            checks.append({"field": field, "pass": present, "critical": critical})
        score = round(100 * earned / possible) if possible else 0
        dimensions[name] = {"score": score, "weight": spec["weight"], "checks": checks}
        overall_weight += spec["weight"]
        overall_score += score * spec["weight"]

    overall = round(overall_score / overall_weight) if overall_weight else 0
    configured_locales = []
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    for site in cfg.get("sites", []):
        if site.get("lang") and site["lang"] not in configured_locales:
            configured_locales.append(site["lang"])
    term_locales = list((terminology.get("locales", {}) or {}).keys())

    return {
        "generated_at": dt.datetime.now().isoformat(timespec="seconds"),
        "profile_version": profile.get("version"),
        "overall_score": overall,
        "grade": "A" if overall >= 90 else "B" if overall >= 75 else "C" if overall >= 60 else "D",
        "readiness": "READY_FOR_PILOT" if overall >= 70 and not critical_missing else "NEEDS_INPUT",
        "critical_missing": critical_missing,
        "dimensions": dimensions,
        "questions": questions,
        "localization": {
            "configured_locales": configured_locales,
            "terminology_locales": term_locales,
            "missing_terminology_locales": [lang for lang in configured_locales if lang not in term_locales],
        },
        "source_inventory": materials,
    }


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"}
TEXT_EXTS = {".md", ".txt", ".html", ".htm", ".csv", ".tsv", ".json", ".xml", ".yml", ".yaml"}
DOC_EXTS = {".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"}
IGNORED_MATERIAL_NAMES = {"如何上传资料.txt", "README.md", "readme.md", ".gitkeep", ".DS_Store"}
ASSETS_DIRNAME = "assets"
GUIDE_TEXT = (
    "把客户资料放在这个目录（支持子目录），所有建站素材优先从这里拆解：\n"
    "- 文字资料：.md / .txt / .html / .csv（公司介绍、产品目录、认证文字、出口业绩、FAQ）\n"
    "- 文档：.docx / .xlsx / .pptx（自动抽取文字；PDF/旧版 Office 请另存文字版或补充 .md）\n"
    "- 图片：.jpg / .jpeg / .png / .webp（产品、工厂、证书、Logo；首屏主视觉需 ≥1600px 宽横图）\n"
    "- 官网：node scripts/intake_profile.mjs --url https://<客户官网>（采集文案与图片素材到 content/materials/assets/）\n"
    "之后重跑：python run_pipeline.py 或 node scripts/intake_profile.mjs（可加 --apply 写入 brand_assets）。\n"
)


def scan_materials(material_dir):
    """Inventory every uploaded material file (text / image / office / pdf) excluding generated assets/."""
    items = []
    if not material_dir.is_dir():
        return items
    for path in sorted(material_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(material_dir).as_posix()
        parts = rel.split("/")
        if parts[0] == ASSETS_DIRNAME or path.name in IGNORED_MATERIAL_NAMES or path.name.startswith("."):
            continue
        ext = path.suffix.lower()
        if ext in IMAGE_EXTS:
            kind = "image"
        elif ext in DOC_EXTS:
            kind = "document"
        elif ext in TEXT_EXTS:
            kind = "text"
        else:
            kind = "other"
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        item = {"file": rel, "kind": kind, "format": ext.lstrip(".") or "unknown", "bytes": size}
        if kind == "text":
            try:
                item["characters"] = len(path.read_text(encoding="utf-8", errors="ignore"))
            except OSError:
                item["characters"] = 0
        items.append(item)
    return items


def load_intake_summary(state_dir):
    """Summarize state/intake_report.json (website crawl + harvested assets) when present."""
    intake_path = state_dir / "intake_report.json"
    if not intake_path.is_file():
        return None
    try:
        intake = json.loads(intake_path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return None
    if not isinstance(intake, dict):
        return None
    assets = intake.get("assets") or {}
    hero = intake.get("hero") or {}
    return {
        "generated_at": intake.get("generated_at"),
        "total_assets": assets.get("total", 0),
        "by_role": assets.get("by_role", {}),
        "hero": hero.get("file"),
        "hero_origin": hero.get("origin"),
        "hero_source_url": hero.get("source_url"),
        "manifest": assets.get("manifest"),
        "profile_candidates": len(intake.get("profile_candidates") or []),
        "open_questions": len(intake.get("questions") or []),
    }


def main():
    material_dir = BASE / "content" / "materials"
    state_dir = BASE / "state"
    material_dir.mkdir(parents=True, exist_ok=True)
    state_dir.mkdir(parents=True, exist_ok=True)

    log = ["[00_profile] 企业画像："]
    materials = scan_materials(material_dir)
    if not materials and not (material_dir / "如何上传资料.txt").exists():
        (material_dir / "如何上传资料.txt").write_text(GUIDE_TEXT, encoding="utf-8")
        log.append("  · 无资料，已写入上传引导")
    elif not materials:
        log.append("  · content/materials/ 暂无客户资料（可放文字/文档/图片，或用 intake_profile.mjs 采集官网）")

    by_kind = {}
    for item in materials:
        kind = item["kind"]
        by_kind[kind] = by_kind.get(kind, 0) + 1
        if kind == "text":
            log.append(f"  · {item['file']}（文本 {item.get('characters', 0)} 字符）")
        elif kind == "image":
            log.append(f"  · {item['file']}（图片 {max(1, item['bytes'] // 1024)} KB，待 intake/骨架选用）")
        elif kind == "document":
            log.append(f"  · {item['file']}（文档 {item['format']}，{max(1, item['bytes'] // 1024)} KB）")
        else:
            log.append(f"  · {item['file']}（{item['bytes']} 字节，未识别类型）")
    if materials:
        log.append(f"  共 {len(materials)} 份资料（{by_kind}）→ 画像 sources")

    profile_path = BASE / "content" / "profile.yaml"
    terminology_path = BASE / "content" / "terminology.yaml"
    profile = load_yaml(str(profile_path)) if profile_path.is_file() else {}
    terminology = load_yaml(str(terminology_path)) if terminology_path.is_file() else {}
    report = build_readiness_report(profile, materials, terminology)
    report["source_summary"] = {"total": len(materials), "by_kind": by_kind}
    intake_summary = load_intake_summary(state_dir)
    if intake_summary:
        report["asset_intake"] = intake_summary
        log.append(
            f"  资料采集：素材 {intake_summary['total_assets']} 张"
            f"（{intake_summary['by_role'] or '无'}），"
            f"首屏主视觉 {'已找到 ' + str(intake_summary['hero']) if intake_summary['hero'] else '缺失'}，"
            f"画像候选 {intake_summary['profile_candidates']} 条"
        )

    (state_dir / "profile_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (state_dir / "profile_questions.json").write_text(
        json.dumps({"questions": report["questions"]}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    log.append(
        f"  画像完整度：{report['overall_score']}/100（{report['grade']}），"
        f"{report['readiness']}；待补充问题 {len(report['questions'])} 项"
    )
    with (state_dir / "pipeline.log").open("a", encoding="utf-8") as handle:
        handle.write("\n".join(log) + "\n")
    print("\n".join(log))


if __name__ == "__main__":
    main()
