#!/usr/bin/env python3
"""Heartbeat self-healing runner for workflow automation."""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


BASE_DIR = Path(__file__).resolve().parents[1]
WORKFLOW_RESULTS = BASE_DIR / "workflow-results.json"
STATE_FILE = BASE_DIR / "memory" / "heartbeat-recovery.json"
RUNNER_FILE = BASE_DIR / "workflow-runner.js"
LOG_DIR = BASE_DIR / "logs"

GATEWAY_HEALTH_URL = "http://127.0.0.1:18789/health"
MAX_RETRIES_PER_WORKFLOW = 3
MAX_RERUNS_PER_HEARTBEAT = 1
RETRY_COOLDOWN_SECONDS = 30 * 60
HUNG_RUNTIME_SECONDS = 2 * 60 * 60


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_json(path: Path, default):
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)


def load_gateway_token() -> str:
    config_path = Path.home() / ".clawdbot" / "clawdbot.json"
    cfg = load_json(config_path, {})
    token = cfg.get("gateway", {}).get("auth", {}).get("token")
    return token or ""


def check_gateway_healthy() -> bool:
    try:
        with urllib.request.urlopen(GATEWAY_HEALTH_URL, timeout=3):
            return True
    except (urllib.error.URLError, TimeoutError, ValueError):
        return False


def restart_gateway(dry_run: bool) -> tuple[bool, str]:
    if dry_run:
        return True, "dry-run: skipped gateway restart"
    try:
        proc = subprocess.run(
            ["clawdbot", "gateway", "restart"],
            check=False,
            capture_output=True,
            text=True,
            timeout=90,
        )
        ok = proc.returncode == 0
        output = (proc.stdout or proc.stderr or "").strip()
        return ok, output[:300]
    except Exception as exc:
        return False, str(exc)


def running_pids(workflow_id: str) -> list[int]:
    pattern = f"workflow-runner.js {workflow_id}"
    proc = subprocess.run(
        ["pgrep", "-f", pattern],
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return []
    pids = []
    for line in (proc.stdout or "").splitlines():
        line = line.strip()
        if line.isdigit():
            pids.append(int(line))
    return pids


def pid_elapsed_seconds(pid: int) -> int:
    proc = subprocess.run(
        ["ps", "-o", "etimes=", "-p", str(pid)],
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return 0
    value = (proc.stdout or "").strip()
    try:
        return int(value)
    except ValueError:
        return 0


def spawn_rerun(workflow_id: str, spec_file: str, token: str, dry_run: bool) -> tuple[bool, str]:
    if dry_run:
        return True, "dry-run: skipped rerun spawn"

    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOG_DIR / f"recovery-{workflow_id}.log"
    env = dict(**os.environ)
    env["GATEWAY_TOKEN"] = token

    try:
        with log_path.open("ab") as out:
            proc = subprocess.Popen(
                ["node", str(RUNNER_FILE), workflow_id, spec_file],
                stdout=out,
                stderr=subprocess.STDOUT,
                env=env,
                cwd=str(BASE_DIR),
                start_new_session=True,
            )
        return True, f"spawned pid={proc.pid} log={log_path}"
    except Exception as exc:
        return False, str(exc)


def main() -> int:
    parser = argparse.ArgumentParser(description="Heartbeat workflow auto-recovery")
    parser.add_argument("--dry-run", action="store_true", help="Do not execute restart/rerun actions")
    args = parser.parse_args()

    state = load_json(
        STATE_FILE,
        {"version": 1, "lastHeartbeatAt": None, "workflows": {}, "lastGatewayRestartAt": None},
    )
    results = load_json(WORKFLOW_RESULTS, {})

    alerts: list[str] = []
    actions: list[str] = []
    reruns_this_heartbeat = 0
    now_ts = int(time.time())

    if not isinstance(results, dict):
        print("ALERT: workflow-results.json is invalid (expected object)")
        return 1

    token = load_gateway_token()
    if not token and not args.dry_run:
        print("ALERT: missing GATEWAY_TOKEN in ~/.clawdbot/clawdbot.json")
        return 1

    # Reset retry counters for completed workflows.
    for wf_id, payload in results.items():
        if isinstance(payload, dict) and payload.get("status") == "done":
            wf_state = state["workflows"].get(wf_id)
            if wf_state and wf_state.get("attempts", 0) != 0:
                wf_state["attempts"] = 0
                wf_state["last_result"] = "done"

    for workflow_id, result in results.items():
        if not isinstance(result, dict):
            continue
        status = result.get("status")
        context = result.get("context") or {}
        spec_file = context.get("spec_file")

        pids = running_pids(workflow_id)
        if pids:
            max_runtime = max(pid_elapsed_seconds(pid) for pid in pids)
            if max_runtime > HUNG_RUNTIME_SECONDS:
                alerts.append(
                    f"{workflow_id}: workflow-runner appears hung ({max_runtime}s runtime, pid(s)={pids})"
                )
            # If currently running, never spawn a duplicate.
            continue

        if status not in {"stuck", "blocked", "error"}:
            continue

        wf_state = state["workflows"].setdefault(
            workflow_id,
            {"attempts": 0, "last_attempt_at": 0, "last_result": None, "last_spec_file": None},
        )

        attempts = int(wf_state.get("attempts", 0))
        last_attempt_at = int(wf_state.get("last_attempt_at", 0))
        cooldown_ok = (now_ts - last_attempt_at) >= RETRY_COOLDOWN_SECONDS

        if attempts >= MAX_RETRIES_PER_WORKFLOW:
            alerts.append(
                f"{workflow_id}: reached max auto-retries ({MAX_RETRIES_PER_WORKFLOW}), manual intervention required"
            )
            continue

        if not spec_file:
            alerts.append(f"{workflow_id}: missing context.spec_file, cannot auto-rerun")
            continue

        spec_path = Path(spec_file)
        if not spec_path.exists():
            alerts.append(f"{workflow_id}: spec file missing ({spec_file})")
            continue

        if not cooldown_ok:
            continue

        if reruns_this_heartbeat >= MAX_RERUNS_PER_HEARTBEAT:
            continue

        # Ensure gateway is healthy before rerun.
        if not check_gateway_healthy():
            ok, note = restart_gateway(args.dry_run)
            if ok:
                state["lastGatewayRestartAt"] = now_iso()
                actions.append(f"gateway restart: {note}")
            else:
                alerts.append(f"gateway restart failed: {note}")
                continue

        ok, note = spawn_rerun(workflow_id, spec_file, token, args.dry_run)
        reruns_this_heartbeat += 1
        if not args.dry_run:
            wf_state["attempts"] = attempts + 1
            wf_state["last_attempt_at"] = now_ts
            wf_state["last_spec_file"] = spec_file
            wf_state["last_result"] = "rerun_spawned" if ok else "rerun_failed"

        if ok:
            actions.append(f"{workflow_id}: auto-rerun triggered ({note})")
        else:
            alerts.append(f"{workflow_id}: auto-rerun failed ({note})")

    if not args.dry_run:
        state["lastHeartbeatAt"] = now_iso()
        save_json(STATE_FILE, state)

    if alerts:
        print("ALERT")
        for line in alerts:
            print(f"- {line}")
        if actions:
            print("ACTIONS")
            for line in actions:
                print(f"- {line}")
        return 1

    if actions:
        print("RECOVERY_ACTION")
        for line in actions:
            print(f"- {line}")
        return 0

    print("HEARTBEAT_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
