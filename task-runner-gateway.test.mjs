import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname);
const runner = path.join(root, 'task-runner.mjs');

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-restart-task-'));
  const state = path.join(temp, 'tasks.json');
  const sent = path.join(temp, 'sent.txt');
  const marker = path.join(temp, 'marker.txt');
  const sendBin = path.join(temp, 'send.sh');
  await fs.writeFile(sendBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(sent)}\n`, { mode: 0o755 });

  let res = spawnSync('node', [runner, 'start-gateway-restart', '--channel', 'telegram', '--target', '123456789', '--reply-to', '1002', '--id', 'gw-flow', '--precheck', 'printf precheck', '--restart', `printf restarted > ${JSON.stringify(marker)}`, '--verify', 'printf running', '--postcheck', 'printf postcheck', '--postcheck-success', 'postcheck-ok', '--on-resumed', 'resumed-ok', '--on-complete', 'complete-ok'], {
    env: {
      ...process.env,
      OPENCLAW_TASK_RUNNER_STATE: state,
      OPENCLAW_TASK_RUNNER_SEND_BIN: sendBin,
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const markerText = await fs.readFile(marker, 'utf8');
  if (!markerText.includes('restarted')) throw new Error('restart trigger did not run');

  const taskState = await readJson(state);
  const task = taskState.tasks.find((item) => item.id === 'gw-flow');
  if (!task || task.status !== 'waiting_restart') {
    throw new Error(`unexpected gateway waiting state: ${JSON.stringify(taskState)}`);
  }

  res = spawnSync('node', [runner, 'resume', '--id', 'gw-flow'], {
    env: {
      ...process.env,
      OPENCLAW_TASK_RUNNER_STATE: state,
      OPENCLAW_TASK_RUNNER_SEND_BIN: sendBin,
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const finalState = await readJson(state);
  const finalTask = finalState.tasks.find((item) => item.id === 'gw-flow');
  if (!finalTask || finalTask.status !== 'completed' || finalTask.currentStepIndex !== 3) {
    throw new Error(`unexpected gateway completed state: ${JSON.stringify(finalState)}`);
  }

  const sentText = await fs.readFile(sent, 'utf8');
  if (!sentText.includes('--message resumed-ok')) throw new Error(`missing resumed-ok: ${sentText}`);
  if (!sentText.includes('--message postcheck-ok')) throw new Error(`missing postcheck-ok: ${sentText}`);
  if (!sentText.includes('--message complete-ok')) throw new Error(`missing complete-ok: ${sentText}`);

  console.log('ok');
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
