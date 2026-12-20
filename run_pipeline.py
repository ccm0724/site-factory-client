#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
run_pipeline.py — 一键跑通全流程（模拟上线主入口）

顺序：01 选题 → 02 初稿 → 03 质检 → 03b 分级审校（免费事实闸+按风险送审）→ 04 构建 → 05 SEO → 06 发布调度 → 07 收录(dry) → 08 拨测日报
用法：python run_pipeline.py [--skip-monitor]
"""
import os, sys, subprocess, datetime as dt

BASE = os.path.dirname(os.path.abspath(__file__))
PY = sys.executable

for stream_name in ("stdout", "stderr"):
    stream = getattr(sys, stream_name, None)
    if stream is not None and hasattr(stream, "reconfigure") and (stream.encoding or "").lower() not in ("utf-8", "utf8"):
        stream.reconfigure(encoding="utf-8", errors="replace")

STEPS = ["00_profile.py", "00_keyword_research.py", "01_topic.py", "02_draft.py", "03_qa.py", "03b_review.py", "04_build.py", "05_seo.py", "06_publish.py", "07_indexnow.py", "09_visibility_audit.py"]

def main():
    args = sys.argv[1:]
    steps = STEPS + ([] if "--skip-monitor" in args else ["08_monitor.py"])
    banner = f"""
{'='*58}
  小语种站群 · site-factory 全流程（模拟上线）
  开始：{dt.datetime.now().isoformat(timespec='seconds')}
{'='*58}"""
    with open(os.path.join(BASE, "state", "pipeline.log"), "a", encoding="utf-8") as f:
        f.write(banner + "\n")

    print(banner)
    rc_all = 0
    child_env = os.environ.copy()
    child_env["PYTHONIOENCODING"] = "utf-8"
    for s in steps:
        print(f"\n>>> run {s}")
        r = subprocess.run([PY, os.path.join(BASE, "pipelines", s)], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", cwd=BASE, env=child_env)
        out = (r.stdout or "") + (r.stderr or "")
        print(out[:2000])
        if r.returncode != 0:
            print(f"!!! {s} 失败 rc={r.returncode}")
            with open(os.path.join(BASE, "state", "pipeline.log"), "a", encoding="utf-8") as f:
                f.write(f"!!! {s} FAILED rc={r.returncode}\n{out[:3000]}\n")
            rc_all = r.returncode
            break

    end = f"\n{'='*58}\n  全流程结束 rc={rc_all}：{dt.datetime.now().isoformat(timespec='seconds')}\n{'='*58}"
    print(end)
    with open(os.path.join(BASE, "state", "pipeline.log"), "a", encoding="utf-8") as f:
        f.write(end + "\n")
    sys.exit(rc_all)

if __name__ == "__main__":
    main()
