#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, '..', '..');
const statePath = process.env.OPENCLAW_POST_VERIFY_STATE || path.join(workspaceRoot, 'state', 'restart-post-verify.json');
const defaultSendBin = process.env.OPENCLAW_POST_VERIFY_SEND_BIN || 'openclaw';
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_DELAY_MS = 30_000;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    args[key] = value;
  }
  return args;
}

const trim = (value) => typeof value === 'string' ? value.trim() : '';
const toNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureDir(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

async function loadState() {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data?.tickets)) return data;
  } catch {}
  return { tickets: [] };
}

async function saveState(state) {
  await ensureDir(statePath);
  await fs.writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function runCommand(command, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, signal: signal ?? '', stdout, stderr });
    });
  });
}

function buildTemplateContext(ticket, verifyResult, resumeResult) {
  const active = resumeResult || verifyResult || { code: '', stdout: '', stderr: '', signal: '' };
  return {
    stdout: trim(active.stdout),
    stderr: trim(active.stderr),
    code: String(active.code ?? ''),
    signal: trim(active.signal),
    verify: ticket.verify || '',
    verify_stdout: trim(verifyResult?.stdout),
    verify_stderr: trim(verifyResult?.stderr),
    verify_code: String(verifyResult?.code ?? ''),
    verify_signal: trim(verifyResult?.signal),
    resume: ticket.resume || '',
    resume_stdout: trim(resumeResult?.stdout),
    resume_stderr: trim(resumeResult?.stderr),
    resume_code: String(resumeResult?.code ?? ''),
    resume_signal: trim(resumeResult?.signal),
  };
}

function renderTemplate(template, context) {
  return String(template || '').replaceAll(/\{([a-z_]+)\}/g, (_, key) => context[key] ?? '');
}

async function sendMessage(ticket, text) {
  const bin = defaultSendBin;
  const args = ['message', 'send', '--channel', ticket.channel, '--target', ticket.target, '--message', text];
  if (ticket.accountId) args.push('--account', ticket.accountId);
  if (ticket.threadId) args.push('--thread-id', ticket.threadId);
  if (ticket.groupId) args.push('--group-id', ticket.groupId);
  if (ticket.replyTo) args.push('--reply-to', ticket.replyTo);
  const result = await runCommand([bin, ...args.map((x) => JSON.stringify(x))].join(' '), { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`send failed: ${result.stderr || result.stdout || result.code}`);
}

async function sendTemplate(ticket, template, verifyResult, resumeResult) {
  const text = trim(renderTemplate(template, buildTemplateContext(ticket, verifyResult, resumeResult)));
  if (!text) return;
  await sendMessage(ticket, text);
}

function makeTicket(args) {
  const id = args.id || `verify-${Date.now()}`;
  const success = trim(args.success);
  const failure = trim(args.failure);
  const resume = trim(args.resume || args.continue);
  const resumeSuccess = trim(args['resume-success']);
  const resumeFailure = trim(args['resume-failure']);
  if (!args.channel || !args.target || !args.verify) throw new Error('enqueue requires --channel --target --verify');
  if (!success && !failure && !resumeSuccess && !resumeFailure) {
    throw new Error('enqueue requires at least one message template (--success / --failure / --resume-success / --resume-failure)');
  }
  return {
    id,
    channel: args.channel,
    target: args.target,
    accountId: trim(args.account || args['account-id']) || '',
    threadId: trim(args['thread-id']) || '',
    groupId: trim(args['group-id']) || '',
    replyTo: trim(args['reply-to']) || '',
    verify: args.verify,
    success,
    failure,
    resume,
    resumeSuccess,
    resumeFailure,
    attempts: 0,
    maxAttempts: toNumber(args['max-attempts'], 3),
    retryDelayMs: toNumber(args['retry-delay-ms'], DEFAULT_RETRY_DELAY_MS),
    verifyTimeoutMs: toNumber(args['verify-timeout-ms'], DEFAULT_TIMEOUT_MS),
    resumeTimeoutMs: toNumber(args['resume-timeout-ms'], DEFAULT_TIMEOUT_MS),
    nextAttemptAt: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    done: false,
  };
}

async function persistActiveState(state) {
  await saveState({ tickets: state.tickets.filter((ticket) => !ticket.done) });
}

async function enqueue(args) {
  const state = await loadState();
  const ticket = makeTicket(args);
  state.tickets = state.tickets.filter((item) => item.id !== ticket.id);
  state.tickets.push(ticket);
  await saveState(state);
  console.log(ticket.id);
}

async function runTicket(state, ticket) {
  while (!ticket.done) {
    const waitMs = Math.max(0, Number(ticket.nextAttemptAt || 0) - Date.now());
    if (waitMs > 0) await sleep(waitMs);

    ticket.attempts = Number(ticket.attempts || 0) + 1;
    ticket.updatedAt = new Date().toISOString();
    await persistActiveState(state);

    const verifyResult = await runCommand(ticket.verify, { timeoutMs: toNumber(ticket.verifyTimeoutMs, DEFAULT_TIMEOUT_MS) });
    if (verifyResult.code !== 0) {
      if (ticket.attempts < Number(ticket.maxAttempts || 3)) {
        ticket.nextAttemptAt = Date.now() + toNumber(ticket.retryDelayMs, DEFAULT_RETRY_DELAY_MS);
        ticket.updatedAt = new Date().toISOString();
        await persistActiveState(state);
        continue;
      }
      if (ticket.failure) {
        try {
          await sendTemplate(ticket, ticket.failure, verifyResult, null);
        } catch {}
      }
      ticket.done = true;
      ticket.nextAttemptAt = 0;
      ticket.updatedAt = new Date().toISOString();
      await persistActiveState(state);
      return;
    }

    ticket.nextAttemptAt = 0;
    if (!ticket.resume) {
      if (ticket.success) await sendTemplate(ticket, ticket.success, verifyResult, null);
      ticket.done = true;
      ticket.updatedAt = new Date().toISOString();
      await persistActiveState(state);
      return;
    }

    const resumeResult = await runCommand(ticket.resume, { timeoutMs: toNumber(ticket.resumeTimeoutMs, DEFAULT_TIMEOUT_MS) });
    if (resumeResult.code === 0) {
      if (ticket.resumeSuccess || ticket.success) {
        await sendTemplate(ticket, ticket.resumeSuccess || ticket.success, verifyResult, resumeResult);
      }
      ticket.done = true;
      ticket.updatedAt = new Date().toISOString();
      await persistActiveState(state);
      return;
    }

    if (ticket.resumeFailure || ticket.failure) {
      try {
        await sendTemplate(ticket, ticket.resumeFailure || ticket.failure, verifyResult, resumeResult);
      } catch {}
    }
    ticket.done = true;
    ticket.updatedAt = new Date().toISOString();
    await persistActiveState(state);
    return;
  }
}

async function runPending() {
  const state = await loadState();
  for (const ticket of state.tickets) {
    if (ticket.done) continue;
    await runTicket(state, ticket);
  }
  await persistActiveState(state);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'run';
  if (command === 'enqueue') {
    await enqueue(args);
    return;
  }
  if (command === 'run') {
    await runPending();
    return;
  }
  if (command === 'show') {
    console.log(JSON.stringify(await loadState(), null, 2));
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
