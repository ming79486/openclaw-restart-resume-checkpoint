import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname);
const script = path.join(root, 'post-restart-verify.mjs');

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'post-verify-'));
  const state = path.join(temp, 'state.json');
  const sent = path.join(temp, 'sent.txt');
  const resumed = path.join(temp, 'resumed.txt');
  const sendBin = path.join(temp, 'send.sh');
  await fs.writeFile(sendBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(sent)}\n`, { mode: 0o755 });

  let res = spawnSync('node', [script, 'enqueue', '--channel', 'telegram', '--target', '123', '--account', 'default', '--thread-id', 'thread-1', '--group-id', 'group-1', '--reply-to', 'msg-9', '--verify', 'printf ok', '--success', 'success:{stdout}', '--failure', 'failure:{code}:{stderr}'], {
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
  if (!sentText.includes('--channel telegram --target 123 --message success:ok --account default --thread-id thread-1 --group-id group-1 --reply-to msg-9')) {
    throw new Error(`unexpected send payload: ${sentText}`);
  }

  res = spawnSync('node', [script, 'enqueue', '--channel', 'telegram', '--target', '456', '--verify', 'printf tools-ok', '--resume', `printf resumed > ${JSON.stringify(resumed)}`, '--resume-success', 'continued:{verify_stdout}:{resume_stdout}'], {
    env: { ...process.env, OPENCLAW_POST_VERIFY_STATE: state },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  res = spawnSync('node', [script, 'run'], {
    env: { ...process.env, OPENCLAW_POST_VERIFY_STATE: state, OPENCLAW_POST_VERIFY_SEND_BIN: sendBin },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);

  const resumedText = await fs.readFile(resumed, 'utf8');
  if (!resumedText.includes('resumed')) {
    throw new Error(`resume command did not run: ${resumedText}`);
  }

  const sentText2 = await fs.readFile(sent, 'utf8');
  if (!sentText2.includes('--channel telegram --target 456 --message continued:tools-ok:')) {
    throw new Error(`unexpected resume send payload: ${sentText2}`);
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
