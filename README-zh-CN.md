# openclaw-restart-resume-checkpoint

一个用于 OpenClaw 的重启安全内部 hook：保存会话 checkpoint，并在 Gateway 重启后恢复有边界的后续任务。

这个 hook 解决的是一个很实际的问题：AI 助理正在做多步维护任务，中途需要重启 OpenClaw Gateway；Gateway 回来后，普通聊天上下文也许能恢复一句“我回来了”，但原本还要继续执行的验证、消息发送、查询、收尾步骤容易丢失。这个仓库把两类恢复明确分开：

- 普通聊天恢复保持很薄
- 真正的多步任务恢复交给持久化 task runner

## 能力概览

hook 监听这些 OpenClaw 事件：

- `message:preprocessed`
- `message:sent`
- `gateway:startup`

它包含三层能力：

### 1. 会话 checkpoint

- 记录最近活跃会话的 channel / target / thread 等 route
- 如果用户消息还处于 pending 状态，Gateway 启动后可发送一条简短恢复提示
- 如果存在更强的恢复 owner，例如 task-runner 或 post-verify ticket，则自动抑制 generic resume，避免重复通知

### 2. 重启后验证 helper

`post-restart-verify.mjs` 适合小型流程：

- 重启前写入一个 verification ticket
- 重启后运行 verify 命令
- 可选运行一个 bounded resume 命令
- 根据成功 / 失败通知原会话

### 3. 最小持久化 task runner

`task-runner.mjs` 适合真正需要“重启后继续”的多步任务：

- 将步骤状态写入 `state/restart-task-runner.json`
- 支持 `command` 和 `restart` 两类 step
- 在 Gateway 启动后自动恢复 `waiting_restart` 任务
- 支持任务 TTL 和终态清理

## 文件说明

- `HOOK.md`：OpenClaw hook 元数据与操作说明
- `handler.ts`：处理 message / gateway 事件的 hook 主体
- `task-runner.mjs`：可重启恢复的最小 step runner
- `post-restart-verify.mjs`：重启后验证 / 恢复 ticket helper
- `*.test.mjs`：独立 Node 测试脚本

## 安装

把目录复制到 OpenClaw workspace 的 hooks 目录下：

```bash
mkdir -p ~/.openclaw/workspace/hooks
cp -a restart-resume-checkpoint ~/.openclaw/workspace/hooks/
```

在 `openclaw.json` 中启用 internal hook：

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

然后重启 Gateway：

```bash
openclaw gateway restart
```

## 持久化重启任务示例

如果一个任务在重启 Gateway 后还必须继续执行，就应该使用 `task-runner.mjs`。

示例 spec：

```json
{
  "id": "gateway-maintenance-demo",
  "title": "Gateway maintenance demo",
  "ttlMs": 1200000,
  "cleanupAfterCompletedMs": 86400000,
  "channel": "telegram",
  "target": "123456789",
  "onResumed": "Gateway 已恢复，继续执行重启后检查。",
  "onComplete": "维护流程完成。",
  "onFailure": "维护失败：{step_id} {stderr}{stdout}",
  "onBlocked": "Gateway 重启后验证未通过：{verify_stderr}{verify_stdout}",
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

启动任务：

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs start --spec /path/to/spec.json
```

执行到 `restart` step 时，runner 会把任务状态置为：

```text
waiting_restart + restartArmed=true
```

Gateway 重启回来后，`handler.ts` 收到 `gateway:startup`，会自动恢复：

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs resume --id <task-id>
```

恢复后 runner 会先执行 verify，verify 通过才继续后续 steps。

## 生命周期控制

task spec 可设置：

- `ttlMs`：相对生命周期，单位毫秒
- `expiresAt`：绝对过期时间，ISO timestamp
- `cleanupAfterCompletedMs`：终态任务保留多久后清理

终态状态包括：

- `completed`
- `failed`
- `blocked`
- `expired`

过期的非终态任务会被标记为 `expired`，并自动解除：

- `restartArmed=false`
- `resumeNoticePending=false`

这样 stale task 不会永久压住 generic conversation resume。

手动清理：

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs cleanup
```

查看状态：

```bash
node hooks/restart-resume-checkpoint/task-runner.mjs show
node hooks/restart-resume-checkpoint/task-runner.mjs show --id <task-id>
```

## post-restart verify helper

对于只需要“重启后验证一下，并可选继续一个命令”的小任务，可以用：

```bash
node hooks/restart-resume-checkpoint/post-restart-verify.mjs enqueue \
  --channel telegram \
  --target 123456789 \
  --verify 'openclaw gateway status | rg "running|active|reachable"' \
  --success 'Gateway 重启已验证。'
```

运行 pending ticket：

```bash
node hooks/restart-resume-checkpoint/post-restart-verify.mjs run
```

## 测试

这些测试都是独立 Node 脚本，使用临时 state 文件，不需要真实重启 Gateway。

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

语法检查：

```bash
node --check task-runner.mjs
node --check post-restart-verify.mjs
node --check task-runner-cleanup.test.mjs
```

## 设计原则

这个 hook 刻意分离职责：

- `handler.ts` 负责启动恢复时的判定与派发
- `task-runner.mjs` 负责持久化多步任务
- `post-restart-verify.mjs` 负责轻量重启后验证 ticket
- generic conversation resume 只做很薄的一层，并在更强 owner 存在时自动让路

核心判断是：

> 聊天 checkpoint 不应该隐式长成 workflow engine。真正需要重启后继续的任务，应该显式进入 durable task-runner。

## 安全与隐私

不要提交真实 `state/` 文件。它们可能包含：

- 会话 ID
- channel target
- message ID
- 本地运维细节

这个仓库只包含 hook 实现、脱敏测试和示例。

## License

MIT
