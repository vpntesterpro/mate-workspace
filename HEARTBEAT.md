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

### 4. Workflow Auto-Recovery (NEW - Lesson 45)
- **Detect stuck/blocked workflows:**
  ```bash
  jq -r 'to_entries[] | select(.value.status == "blocked" or .value.status == "running") | "\(.key)|\(.value.context.spec_file)"' ~/workflow-results.json
  ```
- **For each stuck workflow:**
  1. Extract `workflowId` and `context.spec_file`
  2. Pre-flight check: `pgrep -f "workflow-runner.js WORKFLOW_ID"`
  3. If not running, re-run: `GATEWAY_TOKEN=... node workflow-runner.js WORKFLOW_ID SPEC_FILE`
  4. Limit: Re-run ONCE per heartbeat (don't spam)
  5. Alert after 3 failed re-run attempts

**What counts as "stuck":**
- `status: "blocked"` - workflow failed and needs retry
- `status: "running"` for >2 hours - likely hung/crashed
- `iterations: 3+` with no "approve" - stuck in fix loop

**Safety limits:**
- Pre-flight check: Skip if workflow already running (pgrep)
- Re-run ONCE per heartbeat per workflow
- Log all re-run attempts
- Alert user after 3 failed re-run attempts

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
*Auto-recovery: Enabled (Lesson 45)*
