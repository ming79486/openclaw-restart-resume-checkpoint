import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname);
const script = path.join(root, 'post-restart-verify.mjs');

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'post-verify-fail-'));
  const state = path.join(temp, 'state.json');
  const sent = path.join(temp, 'sent.txt');
  const sendBin = path.join(temp, 'send.sh');
  await fs.writeFile(sendBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(sent)}\n`, { mode: 0o755 });

  let res = spawnSync('node', [script, 'enqueue', '--channel', 'telegram', '--target', '789', '--verify', 'printf ok', '--resume', 'printf broken >&2; exit 7', '--resume-failure', 'cannot-continue:{resume_code}:{resume_stderr}:{verify_stdout}'], {
    env: { ...process.env, OPENCLAW_POST_VERIFY_STATE: state },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  res = spawnSync('node', [script, 'run'], {
    env: { ...process.env, OPENCLAW_POST_VERIFY_STATE: state, OPENCLAW_POST_VERIFY_SEND_BIN: sendBin },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const sentText = await fs.readFile(sent, 'utf8');
  if (!sentText.includes('--channel telegram --target 789 --message cannot-continue:7:broken:ok')) {
    throw new Error(`unexpected resume failure payload: ${sentText}`);
  }

  const finalState = JSON.parse(await fs.readFile(state, 'utf8'));
  if ((finalState.tickets || []).length !== 0) {
    throw new Error(`expected empty final state, got ${JSON.stringify(finalState)}`);
  }

  console.log('ok');
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
