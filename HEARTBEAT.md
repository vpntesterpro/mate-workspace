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

### 4. Workflow Auto-Recovery (Lessons 45, 46, 47)

**Rate Limits (ENFORCED):**
- ✅ 1 rerun per heartbeat (prevents spam)
- ✅ 3 max retries per workflow (gives up after permanent failures)
- ✅ 30 minute cooldown between retries (prevents rapid-fire)

**State tracking:** `/Users/balkan/clawd/logs/heartbeat-recovery-state.json`
```json
{
  "AW-2001": {
    "lastAttempt": "2026-02-02T01:30:00Z",
    "retryCount": 2,
    "lastStatus": "stuck"
  }
}
```

**Complete auto-recovery logic:**

```bash
# Detect stuck workflows
jq -r 'to_entries[] | select(.value.status == "blocked" or .value.status == "running") | "\(.key)|\(.value.context.spec_file)"' ~/workflow-results.json | while IFS="|" read -r WORKFLOW_ID SPEC_FILE; do
  
  STATE_FILE="/Users/balkan/clawd/logs/heartbeat-recovery-state.json"
  COOLDOWN_MINUTES=30
  MAX_RETRIES=3
  
  # Load state
  STATE=$(cat $STATE_FILE 2>/dev/null || echo '{}')
  LAST_ATTEMPT=$(echo $STATE | jq -r ".\"$WORKFLOW_ID\".lastAttempt // empty")
  RETRY_COUNT=$(echo $STATE | jq -r ".\"$WORKFLOW_ID\".retryCount // 0")
  
  # LIMIT 1: Check cooldown (30 minutes)
  if [ -n "$LAST_ATTEMPT" ]; then
    LAST_EPOCH=$(date -j -f "%Y-%m-%dT%H:%M:%SZ" "$LAST_ATTEMPT" "+%s" 2>/dev/null || date -d "$LAST_ATTEMPT" "+%s" 2>/dev/null || echo 0)
    NOW_EPOCH=$(date "+%s")
    ELAPSED=$(( ($NOW_EPOCH - $LAST_EPOCH) / 60 ))
    
    if [ $ELAPSED -lt $COOLDOWN_MINUTES ]; then
      echo "[$WORKFLOW_ID] ⏸️ Cooldown active (${ELAPSED}m ago), skip"
      continue
    fi
  fi
  
  # LIMIT 2: Check max retries
  if [ $RETRY_COUNT -ge $MAX_RETRIES ]; then
    echo "[$WORKFLOW_ID] 🚫 Max retries ($MAX_RETRIES) reached, skip"
    # Alert user only once
    if ! grep -q "$WORKFLOW_ID" /tmp/heartbeat-alerted.txt 2>/dev/null; then
      echo "[$WORKFLOW_ID] 🚨 ALERT: Max retries reached, manual intervention needed"
      echo "$WORKFLOW_ID" >> /tmp/heartbeat-alerted.txt
    fi
    continue
  fi
  
  # Pre-flight check (Lesson 44)
  if pgrep -f "workflow-runner.js $WORKFLOW_ID" > /dev/null; then
    echo "[$WORKFLOW_ID] ✅ Already running, skip"
    continue
  fi
  
  # LIMIT 3: Re-run once (this heartbeat)
  echo "[$WORKFLOW_ID] 🔄 Attempting recovery (retry #$((RETRY_COUNT + 1)))..."
  
  mkdir -p /Users/balkan/clawd/logs
  
  GATEWAY_TOKEN=$(python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.clawdbot/clawdbot.json')))['gateway']['auth']['token'])") \
    nohup node /Users/balkan/clawd/workflow-runner.js \
    $WORKFLOW_ID \
    $SPEC_FILE \
    >> /Users/balkan/clawd/logs/recovery-$WORKFLOW_ID.log 2>&1 &
  
  # Update state
  NOW_ISO=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  cat $STATE_FILE | jq ".\"$WORKFLOW_ID\" = {
    \"lastAttempt\": \"$NOW_ISO\",
    \"retryCount\": $((RETRY_COUNT + 1)),
    \"lastStatus\": \"running\"
  }" > $STATE_FILE.tmp && mv $STATE_FILE.tmp $STATE_FILE
  
  echo "[$WORKFLOW_ID] ✅ Recovery started (PID: $!)"
done
```

**Reset counter on success:**
```bash
# After workflow completes with status "done"
WORKFLOW_ID="AW-2001"
STATE_FILE="/Users/balkan/clawd/logs/heartbeat-recovery-state.json"

cat $STATE_FILE | jq ".\"$WORKFLOW_ID\".retryCount = 0" > $STATE_FILE.tmp
mv $STATE_FILE.tmp $STATE_FILE

# Remove from alert list
rg -v "$WORKFLOW_ID" /tmp/heartbeat-alerted.txt 2>/dev/null > /tmp/heartbeat-alerted.txt.tmp
mv /tmp/heartbeat-alerted.txt.tmp /tmp/heartbeat-alerted.txt
```

**What counts as "stuck":**
- `status: "blocked"` - workflow failed and needs retry
- `status: "running"` for >2 hours - likely hung/crashed
- `iterations: 3+` with no "approve" - stuck in fix loop

**Monitoring recovery:**
```bash
# Check state
cat /Users/balkan/clawd/logs/heartbeat-recovery-state.json | jq .

# Check recovery log
tail -f /Users/balkan/clawd/logs/recovery-AW-2001.log

# Check if workflow is running
pgrep -fl "workflow-runner.js AW-2001"

# Check workflow results
cat ~/workflow-results.json | jq '.AW-2001'

# Check which workflows alerted
cat /tmp/heartbeat-alerted.txt
```

## Alerts

**Send alert if:**
- Gateway is not running
- Workflow is blocked
- Workflow auto-recovery failed (3 attempts - one-time alert)
- Workflow stuck in "running" state for >2 hours

## Rules

- **If nothing needs attention:** Reply `HEARTBEAT_OK`
- **If alert needed:** Send alert message (do NOT include HEARTBEAT_OK)
- **If auto-recovery triggered:** Log action, re-run workflow, update state, monitor result

---

*Last updated: 2026-02-02*
*Monitoring interval: 30 minutes*
*Auto-recovery: Enabled (Lessons 45 + 46 + 47)*
*Rate limits: 1 rerun/heartbeat, 3 max retries, 30m cooldown*
