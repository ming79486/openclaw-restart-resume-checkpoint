[中文说明](README-zh-CN.md) | English

# openclaw-restart-resume-checkpoint

A restart-safe OpenClaw internal hook for preserving conversation checkpoints and resuming bounded workflows after a Gateway restart.

This started as a practical hook for one annoying failure mode: an assistant starts a multi-step maintenance task, restarts the OpenClaw Gateway in the middle, then loses the exact post-restart work it still needed to finish. This hook keeps the generic chat resume path thin, and pushes real multi-step continuation into an explicit task runner.

## What it does

The hook listens to:

- `message:preprocessed`
- `message:sent`
- `gateway:startup`

It provides three layers:

1. **Conversation checkpoint**
   - remembers the latest active route and pending checkpoint
   - on startup, sends a short resume notice only when no stronger recovery owner exists

2. **Post-restart verification helper**
   - enqueue a verification command before restart
   - after restart, verify the system is healthy
   - optionally run one bounded resume command
   - notify the original route on success/failure

3. **Minimal durable task runner**
   - persists step state into `state/restart-task-runner.json`
   - supports `command` and `restart` steps
   - after Gateway startup, resumes `waiting_restart` tasks automatically
   - supports task TTL and terminal-task cleanup

## Files

- `HOOK.md` — OpenClaw hook metadata and operational notes
- `handler.ts` — hook handler for message/gateway events
- `task-runner.mjs` — durable step runner for restart-safe workflows
- `post-restart-verify.mjs` — small verification/resume ticket helper
- `*.test.mjs` — standalone Node smoke/regression tests

## Install

Copy this directory into your OpenClaw workspace:

```bash
mkdir -p ~/.openclaw/workspace/hooks
cp -a restart-resume-checkpoint ~/.openclaw/workspace/hooks/
```

Enable the internal hook in `openclaw.json`:

```json
{
  "hooks": {
    "internal": {
      "enabled": true,
      "entries": {
        "restart-resume-checkpoint": {
          "enabled": true
        }
      }
    }
  }
}
```

Then restart the Gateway:

```bash
openclaw gateway restart
```

## Durable restart task example

Use `task-runner.mjs` when the task itself must continue after restart.

```json
{
  "id": "gateway-maintenance-demo",
  "title": "Gateway maintenance demo",
  "ttlMs": 1200000,
  "cleanupAfterCompletedMs": 86400000,
  "channel": "telegram",
  "target": "123456789",
  "onResumed": "Gateway is back; continuing post-restart checks.",
  "onComplete": "Maintenance flow completed.",
  "onFailure": "Maintenance failed: {step_id} {stderr}{stdout}",
  "onBlocked": "Gateway did not verify after restart: {verify_stderr}{verify_stdout}",
  "steps": [
    {
      "id": "precheck",
      "type": "command",
      "run": "openclaw gateway status || true"
    },
    {
      "id": "restart",
      "type": "restart",
      "run": "openclaw gateway restart",
      "verify": "openclaw gateway status | rg 'running|active|reachable'",
      "maxAttempts": 12,
      "retryDelayMs": 5000
    },
    {
      "id": "postcheck",
      "type": "command",
      "run": "openclaw status"
    }
  ]
}
```

Run it:

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs start --spec /path/to/spec.json
```

On restart, `handler.ts` receives `gateway:startup`, finds `waiting_restart` tasks with `restartArmed=true`, and respawns:

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs resume --id <task-id>
```

## Lifecycle controls

Task specs may include:

- `ttlMs` — relative lifetime in milliseconds
- `expiresAt` — absolute ISO timestamp deadline
- `cleanupAfterCompletedMs` — retention window for terminal tasks

Terminal statuses:

- `completed`
- `failed`
- `blocked`
- `expired`

Expired non-terminal tasks are marked `expired`, disarmed, and will not suppress generic conversation resume forever.

Manual cleanup:

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs cleanup
```

Show current state:

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs show
node hooks/restart-resume-checkpoint/task-runner.mjs show --id <task-id>
```

## Post-restart verify helper

For smaller workflows that only need one verification and optional continuation:

```bash
node hooks/restart-resume-checkpoint/post-restart-verify.mjs enqueue \
  --channel telegram \
  --target 123456789 \
  --verify 'openclaw gateway status | rg "running|active|reachable"' \
  --success 'Gateway restart verified.'
```

Run pending tickets:

```bash
node hooks/restart-resume-checkpoint/post-restart-verify.mjs run
```

## Testing

The tests are standalone Node scripts and use temporary state files. They do not require a real Gateway restart.

```bash
node test.mjs
node post-restart-verify.test.mjs
node post-restart-verify-suppression.test.mjs
node post-restart-verify-resume-failure.test.mjs
node task-runner.test.mjs
node task-runner-inline-restart.test.mjs
node task-runner-gateway.test.mjs
node task-runner-cleanup.test.mjs
```

Syntax checks:

```bash
node --check task-runner.mjs
node --check post-restart-verify.mjs
node --check task-runner-cleanup.test.mjs
```

## Design notes

The hook intentionally separates responsibilities:

- `handler.ts` decides and dispatches startup recovery
- `task-runner.mjs` owns durable multi-step workflows
- `post-restart-verify.mjs` owns simple post-restart verification tickets
- generic conversation resume stays thin and is suppressed when a stronger owner exists

This avoids the common trap of turning a chat checkpoint into an implicit workflow engine.

## Security / privacy

Do not commit real `state/` files. They may contain conversation IDs, channel targets, message IDs, or local operational details.

This repository contains only the hook implementation and sanitized tests/examples.

## License

MIT
