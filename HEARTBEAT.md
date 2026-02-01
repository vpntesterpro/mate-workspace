# HEARTBEAT.md - Workflow System Monitoring

## Quick Checks

Run these checks every heartbeat (every 30 minutes):

### 1. Gateway Status
- Is Gateway running? Check: `curl -s http://127.0.0.1:18789/health`
- If not running, remind: Gateway is down - start with `clawdbot gateway run`

### 2. Workflow Results
- Check `~/clawd/workflow-results.json`
- Any blocked workflows?
- Any workflows with 3+ failed iterations?

### 3. Context Health
- Monitor context compaction events
- Check for repeated overflow errors
- Verify memory flush is extracting key info

### 4. Workflow Auto-Recovery (Lesson 45 + 46)
- **Detect stuck/blocked workflows:**
  ```bash
  jq -r 'to_entries[] | select(.value.status == "blocked" or .value.status == "running") | "\(.key)|\(.value.context.spec_file)"' ~/workflow-results.json
  ```
- **For each stuck workflow, use this exact command pattern:**
  ```bash
  # Extract workflowId and spec_file
  WORKFLOW_ID="AW-2001"
  SPEC_FILE="/Users/balkan/clawd/orchestration/projects/morning-briefing/tasks/AW-2001.md"
  
  # Pre-flight check (Lesson 44)
  if pgrep -f "workflow-runner.js $WORKFLOW_ID" > /dev/null; then
    echo "[$WORKFLOW_ID] Already running, skip re-run"
    continue
  fi
  
  # Ensure logs directory exists
  mkdir -p /Users/balkan/clawd/logs
  
  # Re-run workflow in background (Lesson 46 pattern)
  GATEWAY_TOKEN=$(python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.clawdbot/clawdbot.json')))['gateway']['auth']['token'])") \
    nohup node /Users/balkan/clawd/workflow-runner.js \
    $WORKFLOW_ID \
    $SPEC_FILE \
    >> /Users/balkan/clawd/logs/recovery-$WORKFLOW_ID.log 2>&1 &
  
  echo "[$WORKFLOW_ID] Auto-recovery started (PID: $!)"
  ```

**What counts as "stuck":**
- `status: "blocked"` - workflow failed and needs retry
- `status: "running"` for >2 hours - likely hung/crashed
- `iterations: 3+` with no "approve" - stuck in fix loop

**Safety limits:**
- Pre-flight check: Skip if workflow already running (pgrep)
- Re-run ONCE per heartbeat per workflow
- Log all re-run attempts to `/Users/balkan/clawd/logs/recovery-AW-XXXX.log`
- Alert user after 3 failed re-run attempts

**Monitoring recovery:**
```bash
# Check recovery log
tail -f /Users/balkan/clawd/logs/recovery-AW-2001.log

# Check if workflow is running
pgrep -fl "workflow-runner.js AW-2001"

# Check workflow results
cat ~/workflow-results.json | jq '.AW-2001'
```

## Alerts

**Send alert if:**
- Gateway is not running
- Workflow is blocked
- Workflow auto-recovery failed (3 attempts)
- Workflow stuck in "running" state for >2 hours

## Rules

- **If nothing needs attention:** Reply `HEARTBEAT_OK`
- **If alert needed:** Send alert message (do NOT include HEARTBEAT_OK)
- **If auto-recovery triggered:** Log action, re-run workflow, monitor result

---

*Last updated: 2026-02-02*
*Monitoring interval: 30 minutes*
*Auto-recovery: Enabled (Lessons 45 + 46)*
