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

### 3. Context Health (NEW)
- Monitor context compaction events
- Check for repeated overflow errors
- Verify memory flush is extracting key info

## Alerts

**Send alert if:**
- Gateway is not running
- Workflow is blocked

## Rules

- **If nothing needs attention:** Reply `HEARTBEAT_OK`
- **If alert needed:** Send alert message (do NOT include HEARTBEAT_OK)

---

*Last updated: 2026-01-29*
*Minimal monitoring - 1 hour interval*
