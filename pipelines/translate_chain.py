#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
translate_chain.py — 三模型翻译链（编辑部模式）

流程（对应用户设计的"A翻 B纠 C检，2:1 定稿"）：
  A 道（translator） ：全文翻译。   —— 已接 DeepSeek
  B 道（reviewer）   ：逐句审校：改错 + 标记存疑句。
  C 道（arbiter）    ：只裁决 B 标记的存疑句，给最终裁决。
  定稿规则（2:1）：
    - B 未标记存疑的句：A/B 一致 → 自动定稿（2票）
    - B 标记存疑的句：C 裁决。
        C 同意 B 的修改 → B+C 两票 → 用 B 版（2票）
        C 维持 A 版     → A+C 两票 → 用 A 版（2票）
        C 给第三种译法  → 三方分歧 → 进人工队列 human_review
  降级：B/C 未配置 key 时自动单道直通（A 版 + 标记"未经链审"）。

配置来源 site-factory/.env：
  DEEPSEEK_API_KEY（或 XINGHE_API_KEY）/ _BASE / _MODEL —— A 道（必填；默认走星核广场 DeepSeek-V4.1-Flash）
  CHAIN_B_KEY / CHAIN_B_BASE / CHAIN_B_MODEL  —— B 道（可选，OpenAI 兼容端点）
  CHAIN_C_KEY / CHAIN_C_BASE / CHAIN_C_MODEL  —— C 道（可选）
术语锚：content/glossary.yaml 注入三道 prompt。
产物：state/translation_ledger.json（定稿对照表，后台展示）
"""
import os, sys, json, re, datetime as dt
import urllib.request, urllib.error

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE, "pipelines"))
from lib_yaml import load_yaml
from lib_langs import lang_display, lang_zh


# ---------- env ----------
def load_env():
    env = {}
    p = os.path.join(BASE, ".env")
    if os.path.exists(p):
        for line in open(p, encoding="utf-8"):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env

ENV = load_env()

ROUTES = {
    "A": {"key": ENV.get("DEEPSEEK_API_KEY") or ENV.get("XINGHE_API_KEY") or "", "base": ENV.get("DEEPSEEK_BASE", "https://api.lk888.ai/api/v1"), "model": ENV.get("DEEPSEEK_MODEL", "deepseek-v4.1-flash")},
    "B": {"key": ENV.get("CHAIN_B_KEY", ""), "base": ENV.get("CHAIN_B_BASE", ""), "model": ENV.get("CHAIN_B_MODEL", "")},
    "C": {"key": ENV.get("CHAIN_C_KEY", ""), "base": ENV.get("CHAIN_C_BASE", ""), "model": ENV.get("CHAIN_C_MODEL", "")},
}


# ---------- LLM 调用 ----------
def chat(route, system, user, timeout=120, max_tokens=4096):
    r = ROUTES[route]
    if not r["key"]:
        return None
    body = json.dumps({
        "model": r["model"],
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "temperature": 0.2,
        "max_tokens": max_tokens,
    }).encode()
    req = urllib.request.Request(r["base"].rstrip("/") + "/chat/completions", data=body,
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {r['key']}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            d = json.loads(resp.read().decode())
        return d["choices"][0]["message"]["content"]
    except urllib.error.HTTPError as e:
        return {"__error__": f"HTTP {e.code}: {e.read().decode('utf-8','ignore')[:120]}"}
    except Exception as e:
        return {"__error__": f"{type(e).__name__}: {str(e)[:120]}"}


def _ok(x):
    return isinstance(x, str) and x.strip()


# ---------- 术语锚 ----------
def glossary_block(lang):
    g = load_yaml(os.path.join(BASE, "content", "glossary.yaml"))
    terms = g.get("terms", [])
    lines = [f"- {t['anchor']} → {t.get(lang, t.get('en',''))}" for t in terms if t.get(lang) or t.get("en")]
    return "术语表（必须严格使用右侧译名，缩写/型号/数字不得改动）：\n" + "\n".join(lines)


# ---------- 三道链 ----------
def translate_chain(zh_text, lang, purpose="seo-article"):
    """主入口。返回 ledger dict。"""
    started = dt.datetime.now().isoformat(timespec="seconds")
    gb = glossary_block(lang)
    lang_name = f"{lang_zh(lang)}（{lang_display(lang)}）" if lang else lang

    # A 道：翻译
    a_sys = f"你是资深 B2B 工业内容译者。把中文译成{lang_name}，保留 markdown 结构、缩写（MBR/PVDF/PTFE）、数字与单位。\n{gb}"
    a_out = chat("A", a_sys, zh_text)
    if not _ok(a_out):
        return {"ok": False, "stage": "A", "error": (a_out or {}).get("__error__", "A 道未配置或失败"), "at": started}
    a_text = a_out.strip()

    ledger = {
        "ok": True, "lang": lang, "purpose": purpose, "at": started,
        "routes": {k: (v["model"] if v["key"] else None) for k, v in ROUTES.items()},
        "final": a_text, "mode": "A-only(降级)", "stats": {}, "disputed": [], "human_review": False,
    }

    # B 道：逐句审
    if not ROUTES["B"]["key"]:
        ledger["stats"] = {"A": len(a_text)}
        return ledger

    b_sys = (f"你是译审。逐句核对下面的{lang_name}译文（原文在【原文】段）。"
             f"输出 JSON：{{\"edits\":[{{\"i\":句号,\"orig\":\"原句\",\"fixed\":\"修正句\",\"reason\":\"理由\",\"doubt\":true/false}}]}}。"
             f"只列有改动的句；严重问题（术语错/数字错/漏译/语法错）必须 doubt=true。\n{gb}")
    b_out = chat("B", b_sys, f"【原文】\n{zh_text}\n\n【译文】\n{a_text}")
    if not _ok(b_out) or b_out.startswith("{__error"):
        ledger["mode"] = "A+B(B失败,降级)"
        return ledger
    try:
        m = re.search(r"\{.*\}", b_out, re.S)
        b_json = json.loads(m.group(0)) if m else {}
    except Exception:
        b_json = {}
    edits = b_json.get("edits", [])
    disputed = [e for e in edits if e.get("doubt")]
    ledger["b_edits"] = edits
    ledger["disputed"] = disputed

    # 无存疑 → A/B 一致，全部定稿（先应用 B 的无争议修正）
    final_text = a_text
    for e in edits:
        if not e.get("doubt") and e.get("orig") and e.get("fixed"):
            final_text = final_text.replace(e["orig"], e["fixed"])
    ledger["final"] = final_text

    if not disputed:
        ledger["mode"] = "A+B(2票定稿)"
        ledger["stats"] = {"A": len(a_text), "B_edits": len(edits)}
        return ledger

    # C 道：裁决存疑句
    if not ROUTES["C"]["key"]:
        ledger["mode"] = "A+B(C缺,存疑待人工)"
        ledger["human_review"] = True
        return ledger

    c_sys = (f"你是终审仲裁。对每个存疑句给出裁决，输出 JSON：{{\"rulings\":[{{\"i\":句号,\"choice\":\"A\"或\"B\",\"final\":\"最终句\"}}]}}。"
             f"A=保留A道原句，B=采用B道修正。\n{gb}")
    c_payload = json.dumps([{"i": e.get("i"), "A": e.get("orig"), "B": e.get("fixed"), "reason": e.get("reason")} for e in disputed],
                            ensure_ascii=False)
    c_out = chat("C", c_sys, c_payload)
    if _ok(c_out) and not c_out.startswith("{__error"):
        try:
            m = re.search(r"\{.*\}", c_out, re.S)
            rulings = (json.loads(m.group(0)) if m else {}).get("rulings", [])
        except Exception:
            rulings = []
        unresolved = []
        rmap = {r.get("i"): r for r in rulings}
        for e in disputed:
            r = rmap.get(e.get("i"))
            if r and r.get("choice") in ("A", "B") and r.get("final"):
                src = e["orig"] if r["choice"] == "A" else (e.get("fixed") or e["orig"])
                final_text = final_text.replace(e["orig"], r["final"])
                e["resolved_by"] = f"C→{r['choice']}"
            else:
                unresolved.append(e)
        ledger["final"] = final_text
        ledger["disputed"] = disputed
        if unresolved:
            ledger["mode"] = "A+B+C(部分存疑进人工)"
            ledger["human_review"] = True
        else:
            ledger["mode"] = "A+B+C(全链定稿)"
        ledger["stats"] = {"A": len(a_text), "B_edits": len(edits), "disputed": len(disputed),
                           "resolved": len(disputed) - len(unresolved), "human": len(unresolved)}
    else:
        ledger["mode"] = "A+B(C失败,存疑待人工)"
        ledger["human_review"] = True
    return ledger


# ---------- ledger 落盘 ----------
def append_ledger(entry):
    p = os.path.join(BASE, "state", "translation_ledger.json")
    arr = []
    if os.path.exists(p):
        try:
            arr = json.load(open(p, encoding="utf-8"))
        except Exception:
            arr = []
    arr.append(entry)
    json.dump(arr[-200:], open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    # 自测：跑一段示例
    zh = "我们的帘式膜组件采用增强型 PVDF 中空纤维膜，膜通量 15–25 L/m²·h。产品适用于市政污水处理厂的 MBR 改造项目。"
    led = translate_chain(zh, "es-MX", purpose="self-test")
    append_ledger(led)
    print(json.dumps({k: led[k] for k in ("ok", "mode", "final") if k in led}, ensure_ascii=False, indent=1))
