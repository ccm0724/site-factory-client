#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Create and persist a deploy state machine for scheduled site releases."""
from pathlib import Path
from urllib.parse import urlparse
import datetime as dt
import hashlib
import json
import os
import shlex
import subprocess
import sys

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / "state"

def _site_deploy(cfg, site_id):
    for site in (cfg.get("sites") or []):
        if site.get("id") == site_id:
            deploy = site.get("deploy") or {}
            return {
                "channel": deploy.get("provider") or "manual",
                "region": deploy.get("region"),
            }
    return {"channel": "manual", "region": None}


def main():
    args = set(sys.argv[1:])
    log = ["[06_publish] deploy state machine:"]
    sys.path.insert(0, str(BASE / "pipelines"))
    from lib_yaml import load_yaml
    from lib_sites import ConfigError, plan_groups, site_base_path, site_url
    cfg = load_yaml(str(BASE / "sites.config.yaml"))
    try:
        plan_groups(cfg.get("sites") or [])
    except ConfigError as exc:
        raise SystemExit(f"publish blocked: invalid site config: {exc}")
    sites_by_id = {site["id"]: site for site in cfg["sites"]}
    schedule = json.loads((STATE / "schedule.json").read_text(encoding="utf-8"))
    qa = json.loads((STATE / "qa_report.json").read_text(encoding="utf-8"))
    build = json.loads((STATE / "build_report.json").read_text(encoding="utf-8"))
    if build.get("failures"):
        raise SystemExit("publish blocked: build failed")

    previous = load_state()
    draft_by_topic = {}
    for sid, filename in qa.get("passed", []):
        fm = frontmatter(BASE / "content" / "drafts" / sid / filename)
        if fm.get("topic_id"):
            draft_by_topic[(sid, fm["topic_id"])] = (filename, fm)

    plan = []
    for sid, items in schedule.get("week_plan", {}).items():
        routes = build.get("routes", {}).get(sid, {})
        for item in items:
            key = (sid, item["topic_id"])
            filename, fm = draft_by_topic.get(key, ("", {}))
            route = f"/{fm['slug']}/" if fm.get("slug") else None
            if route and route not in routes:
                raise SystemExit(f"publish blocked: {sid}{route} absent from build manifest")
            old = find_previous(previous, sid, item["topic_id"])
            deploy = _site_deploy(cfg, sid)
            site_cfg = sites_by_id.get(sid) or {}
            record = {
                "site": sid,
                "topic_id": item["topic_id"],
                "file": filename,
                "slug": fm.get("slug", ""),
                "route": route,
                "public_url": site_url(site_cfg, route) if (route and site_cfg) else None,
                "group_root": site_cfg.get("group_root") or sid,
                "base_path": site_base_path(site_cfg) if site_cfg else "/",
                "title": item.get("title_native", fm.get("title", "")),
                "scheduled_at": item.get("run_at"),
                "window": item.get("window"),
                "channel": deploy.get("channel"),
                "region": deploy.get("region"),
                "jitter_sec": stable_jitter(sid, item["topic_id"]),
                "status": old.get("status", "SCHEDULED"),
                "attempt": old.get("attempt", 0),
                "published_at": old.get("published_at"),
                "deployment_id": old.get("deployment_id"),
            }
            plan.append(record)
            log.append(
                f"  {sid} {record['scheduled_at']} {record['topic_id']} "
                f"route={record['route'] or 'UNRESOLVED'} status={record['status']}"
            )

    if "--execute" in args:
        for record in plan:
            execute(record)
    if "--mark-published" in args:
        site_arg = arg_value("--site")
        deployment_id = arg_value("--deployment-id") or "manual"
        for record in plan:
            if site_arg and record["site"] != site_arg:
                continue
            mark_published(record, deployment_id)

    write_state(plan)
    (STATE / "publish_plan.json").write_text(
        json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (STATE / "pipeline.log").open("a", encoding="utf-8").write("\n".join(log) + "\n")
    print("\n".join(log))


def stable_jitter(sid, topic_id):
    value = int(hashlib.sha256(f"{sid}:{topic_id}".encode()).hexdigest()[:8], 16)
    return 30 + value % 871


def state_path():
    return STATE / "publish_state.jsonl"


def load_state():
    if not state_path().exists():
        return []
    result = []
    for line in state_path().read_text(encoding="utf-8").splitlines():
        try:
            result.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return result


def find_previous(records, sid, topic_id):
    return next((x for x in records if x.get("site") == sid and x.get("topic_id") == topic_id), {})


def execute(record):
    env_name = "PUBLISH_COMMAND_" + record["site"].upper().replace("-", "_")
    command = os.environ.get(env_name)
    if not command:
        record["status"] = "BLOCKED_NO_DEPLOY_COMMAND"
        record["error"] = f"{env_name} is not configured"
        return
    record["attempt"] += 1
    record["started_at"] = dt.datetime.now().isoformat(timespec="seconds")
    try:
        result = subprocess.run(
            shlex.split(command),
            cwd=str(BASE),
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=900,
        )
        record["deployment_id"] = result.stdout.strip().splitlines()[-1] if result.stdout.strip() else ""
        mark_published(record, record["deployment_id"] or "external")
    except subprocess.CalledProcessError as exc:
        record["status"] = "FAILED"
        record["error"] = (exc.stderr or exc.stdout or "").strip()[-2000:]
    except Exception as exc:
        record["status"] = "FAILED"
        record["error"] = f"{type(exc).__name__}: {exc}"


def mark_published(record, deployment_id):
    record["status"] = "PUBLISHED"
    record["published_at"] = dt.datetime.now().isoformat(timespec="seconds")
    record["deployment_id"] = deployment_id
    record.pop("error", None)


def write_state(plan):
    existing = load_state()
    output = list(existing)
    for record in plan:
        output = [
            x for x in output
            if not (x.get("site") == record["site"] and x.get("topic_id") == record["topic_id"])
        ]
        output.append(record)
    state_path().write_text(
        "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in output), encoding="utf-8"
    )


def arg_value(name):
    prefix = name + "="
    for arg in sys.argv[1:]:
        if arg.startswith(prefix):
            return arg[len(prefix):]
    return ""


def frontmatter(path):
    text = path.read_text(encoding="utf-8")
    match = __import__("re").match(r"^---\n(.*?)\n---", text, __import__("re").S)
    if not match:
        return {}
    result = {}
    for line in match.group(1).splitlines():
        item = __import__("re").match(r"^([\w-]+):\s*(.*)$", line)
        if item:
            result[item.group(1)] = item.group(2).strip().strip("\"'")
    return result


if __name__ == "__main__":
    main()
