import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname);
const runner = path.join(root, 'task-runner.mjs');

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'task-runner-'));
  const state = path.join(temp, 'tasks.json');
  const sent = path.join(temp, 'sent.txt');
  const log = path.join(temp, 'task.log');
  const step1 = path.join(temp, 'step1.txt');
  const step4 = path.join(temp, 'step4.txt');
  const spec = path.join(temp, 'spec.json');
  const sendBin = path.join(temp, 'send.sh');
  await fs.writeFile(sendBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(sent)}\n`, { mode: 0o755 });

  await writeJson(spec, {
    id: 'demo-task',
    title: 'demo restart task',
    channel: 'telegram',
    target: '123456789',
    replyTo: '1001',
    onComplete: 'done:{task_id}:{step_index}',
    onFailure: 'failed:{step_id}:{code}:{stderr}{stdout}',
    onBlocked: 'blocked:{verify_code}:{verify_stderr}{verify_stdout}',
    onResumed: 'resumed:{task_id}:{step_index}',
    steps: [
      { id: 'step1', type: 'command', run: `printf one > ${JSON.stringify(step1)}` },
      { id: 'step3', type: 'restart', verify: 'printf tools-ok' },
      { id: 'step4', type: 'command', run: `printf four > ${JSON.stringify(step4)}` }
    ]
  });

  let res = spawnSync('node', [runner, 'start', '--spec', spec], {
    env: {
      ...process.env,
      OPENCLAW_TASK_RUNNER_STATE: state,
      OPENCLAW_TASK_RUNNER_SEND_BIN: sendBin,
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const step1Text = await fs.readFile(step1, 'utf8');
  if (!step1Text.includes('one')) throw new Error('step1 did not run');

  const taskState = await readJson(state);
  const task = taskState.tasks.find((item) => item.id === 'demo-task');
  if (!task || task.status !== 'waiting_restart') {
    throw new Error(`unexpected waiting state: ${JSON.stringify(taskState)}`);
  }

  res = spawnSync('node', [runner, 'resume', '--id', 'demo-task'], {
    env: {
      ...process.env,
      OPENCLAW_TASK_RUNNER_STATE: state,
      OPENCLAW_TASK_RUNNER_SEND_BIN: sendBin,
    },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const step4Text = await fs.readFile(step4, 'utf8');
  if (!step4Text.includes('four')) throw new Error('step4 did not run after restart verify');

  const finalState = await readJson(state);
  const finalTask = finalState.tasks.find((item) => item.id === 'demo-task');
  if (!finalTask || finalTask.status !== 'completed' || finalTask.currentStepIndex !== 3) {
    throw new Error(`unexpected completed state: ${JSON.stringify(finalState)}`);
  }

  const sentText = await fs.readFile(sent, 'utf8');
  if (!sentText.includes('--message resumed:demo-task:3')) {
    throw new Error(`missing resumed notice: ${sentText}`);
  }
  if (!sentText.includes('--message done:demo-task:3')) {
    throw new Error(`missing done notice: ${sentText}`);
  }

  await fs.writeFile(log, 'ok\n');
  console.log('ok');
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
