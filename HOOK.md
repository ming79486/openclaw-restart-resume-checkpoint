---
name: restart-resume-checkpoint
description: "Remember the most recent conversation target and checkpoint so startup can resume naturally after a gateway restart"
metadata:
  {
    "openclaw":
      {
        "emoji": "🔁",
        "events": ["message:preprocessed", "message:sent", "gateway:startup"],
        "requires": { "os": ["linux", "darwin"] },
      },
  }
---

# Restart Resume Checkpoint

Persists a small restart-safe checkpoint for the latest active conversation so gateway startup can send a short resume reply only when a user message was still pending during restart.

## Post-restart verification helper

This hook directory also includes `post-restart-verify.mjs`, a narrow helper for changes that are only truly complete **after restart and verification**.

Enqueue a verification ticket before restart:

```bash
node hooks/restart-resume-checkpoint/post-restart-verify.mjs enqueue \
  --channel telegram \
  --target 123456789 \
  --verify 'openclaw gateway status | rg "running"' \
  --success '已重启完成，新的配置已生效。'
```

If a task must continue after restart, add a bounded `--resume` command. The helper will:
- run `--verify` first
- only continue when verification passes
- run `--resume` once
- notify the original conversation whether it continued or why it stopped

## Minimal step runner

`task-runner.mjs` is the next layer up: a tiny resumable step journal for narrow workflows like `1 -> 2 -> restart -> 4 -> 5`.

Current model:
- before restart: runner persists `waiting_restart`
- real gateway restart may kill the current runner process
- after gateway startup: this hook now listens on `gateway:startup` and respawns `task-runner resume --id <task>` for pending `waiting_restart` tasks
- expired restart tasks are ignored by startup suppression/resume decisions, so stale task state cannot block the generic conversation resume path forever
- resumed runner then performs verify retry loop and continues next steps if ready

Task lifecycle controls:
- task specs may set `ttlMs` or `expiresAt`; expired non-terminal tasks become `expired`, disarm `restartArmed`, and stop instead of resuming later
- task specs may set `cleanupAfterCompletedMs`; terminal tasks older than that retention window are removed by `task-runner.mjs cleanup` or `show`
- terminal task statuses are `completed`, `failed`, `blocked`, and `expired`

Example lifecycle fields:

```json
{
  "ttlMs": 1200000,
  "cleanupAfterCompletedMs": 86400000,
  "steps": [
    { "id": "precheck", "type": "command", "run": "openclaw gateway status || true" },
    { "id": "restart", "type": "restart", "run": "openclaw gateway restart", "verify": "openclaw gateway status | rg running" }
  ]
}
```

Manual cleanup:

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs cleanup
```

This is the **B plan** architecture: startup-driven resume, instead of assuming the pre-restart process survives.
