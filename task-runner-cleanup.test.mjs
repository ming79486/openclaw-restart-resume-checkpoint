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
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'task-runner-cleanup-'));
  const state = path.join(temp, 'tasks.json');
  const spec = path.join(temp, 'spec.json');
  const marker = path.join(temp, 'marker.txt');

  await writeJson(spec, {
    id: 'short-lived-task',
    title: 'short lived task',
    ttlMs: 60_000,
    cleanupAfterCompletedMs: 1,
    steps: [
      { id: 'step1', type: 'command', run: `printf ok > ${JSON.stringify(marker)}` }
    ]
  });

  let res = spawnSync('node', [runner, 'start', '--spec', spec], {
    env: { ...process.env, OPENCLAW_TASK_RUNNER_STATE: state },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  let taskState = await readJson(state);
  let task = taskState.tasks.find((item) => item.id === 'short-lived-task');
  if (!task || task.status !== 'completed' || !task.finishedAt || !task.expiresAt || task.cleanupAfterCompletedMs !== 1) {
    throw new Error(`completed task did not record lifecycle fields: ${JSON.stringify(taskState)}`);
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  res = spawnSync('node', [runner, 'cleanup'], {
    env: { ...process.env, OPENCLAW_TASK_RUNNER_STATE: state },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  taskState = await readJson(state);
  if (taskState.tasks.some((item) => item.id === 'short-lived-task')) {
    throw new Error(`completed task was not cleaned: ${JSON.stringify(taskState)}`);
  }

  const expiredAt = new Date(Date.now() - 1000).toISOString();
  await writeJson(state, {
    tasks: [
      {
        id: 'expired-waiting-task',
        title: 'expired waiting task',
        status: 'waiting_restart',
        currentStepIndex: 0,
        restartArmed: true,
        resumeNoticePending: true,
        expiresAt: expiredAt,
        cleanupAfterCompletedMs: null,
        steps: [{ id: 'restart', type: 'restart', verify: 'true' }],
        history: [],
        createdAt: expiredAt,
        updatedAt: expiredAt,
        finishedAt: null,
        lastError: ''
      }
    ]
  });

  res = spawnSync('node', [runner, 'cleanup'], {
    env: { ...process.env, OPENCLAW_TASK_RUNNER_STATE: state },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  taskState = await readJson(state);
  task = taskState.tasks.find((item) => item.id === 'expired-waiting-task');
  if (!task || task.status !== 'expired' || task.restartArmed !== false || !task.finishedAt || !task.lastError.includes('expired')) {
    throw new Error(`expired task was not marked safely: ${JSON.stringify(taskState)}`);
  }

  console.log('ok');
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
