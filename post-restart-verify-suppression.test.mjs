import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-hook-'));
  const stateDir = path.join(temp, 'state');
  const statePath = path.join(stateDir, 'restart-resume.json');
  const postVerifyPath = path.join(stateDir, 'restart-post-verify.json');
  const logPath = path.join(stateDir, 'restart-resume.log');

  await writeJson(statePath, {
    version: 1,
    target: { channel: 'telegram', target: '123456789' },
    lastResumeCheckpointId: 'cp-1',
    resumeTextHint: '我回来了，继续刚才这件事',
    checkpoints: [
      {
        id: 'cp-1',
        pending: true,
        source: { channel: 'telegram', target: '123456789' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        userText: 'test',
      },
    ],
  });
  await writeJson(postVerifyPath, { tickets: [{ id: 'v1', done: false }] });

  process.env.OPENCLAW_WORKSPACE_DIR = temp;
  process.env.OPENCLAW_RESUME_TEST_MODE = '1';
  process.env.OPENCLAW_RESUME_LOG_PATH = logPath;
  const { default: handler } = await import(`./handler.ts?suppression=${Date.now()}`);
  await handler({ type: 'gateway', action: 'startup', context: {} });

  const log = await fs.readFile(logPath, 'utf8');
  if (!log.includes('skip generic resume notice because a post-restart verification ticket is pending')) {
    throw new Error(`expected skip log, got: ${log}`);
  }
  console.log('ok');
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
