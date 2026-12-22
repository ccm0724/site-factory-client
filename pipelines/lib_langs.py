#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""lib_langs.py — 多语言注册表（读取 content/languages.json）

流水线（04_build / 05_seo / 翻译链 / 审校 / QA）统一从这里取：
语言元数据、各语言 UI 文案、锚点 id、时区、是否 RTL、是否按空格分词、字数折算。
新增语种只改 content/languages.json 与行业骨架 locale，不在代码里写死 es/vi。
"""
import json
import os
import re

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REGISTRY_PATH = os.path.join(BASE, "content", "languages.json")

_CACHE = None


def _load():
    global _CACHE
    if _CACHE is None:
        with open(REGISTRY_PATH, encoding="utf-8") as fh:
            doc = json.load(fh)
        by_code = {str(item["code"]).lower(): item for item in doc.get("languages", [])}
        by_prefix = {str(item["prefix"]).lower(): item for item in doc.get("languages", [])}
        _CACHE = {
            "doc": doc,
            "by_code": by_code,
            "by_prefix": by_prefix,
            "default": doc.get("default", "en-US"),
        }
    return _CACHE


def supported_langs():
    return [item["code"] for item in _load()["doc"].get("languages", [])]


def _norm(code):
    return str(code or "").strip().replace("_", "-").lower()


def get_lang(code):
    """精确匹配语言代码（大小写/下划线不敏感），找不到返回 None。"""
    return _load()["by_code"].get(_norm(code))


def _by_prefix(prefix):
    reg = _load()
    return reg["by_prefix"].get(str(prefix or "").strip().lower()) or reg["by_code"].get(reg["default"].lower())


def lang_info(code):
    """取语言信息；未知代码回退英文（永不抛错，保证旧站点可继续构建）。"""
    info = get_lang(code)
    if info:
        return info
    prefix = re.split(r"[-_]", str(code or ""))[0].lower()
    return _by_prefix(prefix)


def prefix(code):
    info = get_lang(code)
    if info:
        return info["prefix"]
    return re.split(r"[-_]", str(code or ""))[0].lower()


def lang_zh(code):
    info = get_lang(code) or lang_info(code)
    return info.get("name_zh") or str(code)


def lang_display(code):
    info = get_lang(code) or lang_info(code)
    return info.get("locale_name") or str(code)


def market_hint(code):
    info = get_lang(code) or lang_info(code)
    return info.get("market_hint") or str(code)


def timezone_for(code):
    info = get_lang(code)
    return (info or {}).get("timezone") or "UTC"


def suffix_for(code):
    info = get_lang(code)
    return (info or {}).get("suffix") or ""


def is_rtl(code):
    info = get_lang(code)
    return bool(info and info.get("dir") == "rtl")


def dir_attr(code):
    return ' dir="rtl"' if is_rtl(code) else ""


def anchors(code):
    info = get_lang(code) or lang_info(code)
    return info.get("anchors") or {"products": "products", "contact": "contact"}


def ui(code):
    """各语言 UI 文案（缺键回退英文）。"""
    info = get_lang(code) or lang_info(code)
    merged = dict(lang_info(_load()["default"]).get("ui") or {})
    merged.update(info.get("ui") or {})
    return merged


def is_word_segmented(code):
    info = get_lang(code)
    if info is None:
        return True
    return info.get("word_segmented", True) is not False


def chars_per_word(code):
    info = get_lang(code)
    try:
        value = float((info or {}).get("chars_per_word") or 0)
    except (TypeError, ValueError):
        value = 0
    return value or 2.5


def word_count(body, code):
    """语言感知的字数统计：有空格分词按词数；泰/日/韩按字符数 ÷ chars_per_word 折算等效词数。"""
    text = str(body or "")
    if not is_word_segmented(code):
        chars = len(re.findall(r"[^\W_]", text, flags=re.UNICODE))
        return int(round(chars / chars_per_word(code)))
    return len(text.split())


def all_ui(key):
    """返回 {prefix: value}（给内嵌前端脚本用，如 Cookie 同意条文案）。"""
    reg = _load()
    out = {}
    for item in reg["doc"].get("languages", []):
        value = (item.get("ui") or {}).get(key)
        if value:
            out[item["prefix"]] = value
    return out


def all_contact_anchors():
    reg = _load()
    out = []
    for item in reg["doc"].get("languages", []):
        contact = (item.get("anchors") or {}).get("contact")
        if contact and contact not in out:
            out.append(contact)
    return out


def faq_heading_words():
    words = []
    reg = _load()
    for item in reg["doc"].get("languages", []):
        value = (item.get("ui") or {}).get("faq_heading")
        if value and value not in words:
            words.append(value)
    return words
