#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, '..', '..');
const statePath = process.env.OPENCLAW_TASK_RUNNER_STATE || path.join(workspaceRoot, 'state', 'restart-task-runner.json');
const sendBin = process.env.OPENCLAW_TASK_RUNNER_SEND_BIN || 'openclaw';
const DEFAULT_TIMEOUT_MS = 45_000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'expired']);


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
const toOptionalNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const nowIso = () => new Date().toISOString();
const isoAfter = (ms) => new Date(Date.now() + ms).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureDir(filePath) { await fs.mkdir(path.dirname(filePath), { recursive: true }); }
async function loadState() {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const data = JSON.parse(raw);
    if (Array.isArray(data?.tasks)) return data;
  } catch {}
  return { tasks: [] };
}
async function saveState(state) { await ensureDir(statePath); await fs.writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8'); }
async function updateTask(task) {
  const state = await loadState();
  const index = state.tasks.findIndex((item) => item.id === task.id);
  if (index >= 0) state.tasks[index] = task; else state.tasks.push(task);
  await saveState(state);
}
async function getTask(id) {
  const state = await loadState();
  return state.tasks.find((task) => task.id === id) || null;
}
function isTerminalTask(task) { return TERMINAL_STATUSES.has(String(task?.status || '')); }
function parseDateMs(value) {
  const time = Date.parse(trim(value));
  return Number.isFinite(time) ? time : null;
}
function taskDeadlineMs(task) { return parseDateMs(task?.expiresAt); }
function isTaskExpired(task, now = Date.now()) {
  const deadline = taskDeadlineMs(task);
  return !isTerminalTask(task) && deadline !== null && deadline <= now;
}
function finishedAtMs(task) { return parseDateMs(task?.finishedAt || task?.completedAt || task?.updatedAt); }
async function cleanupState({ now = Date.now(), write = true } = {}) {
  const state = await loadState();
  const kept = [];
  const expired = [];
  const removed = [];
  for (const rawTask of state.tasks) {
    const task = rawTask && typeof rawTask === 'object' ? rawTask : {};
    if (isTaskExpired(task, now)) {
      task.status = 'expired';
      task.restartArmed = false;
      task.resumeNoticePending = false;
      task.lastError = `task expired at ${task.expiresAt}`;
      task.finishedAt = new Date(now).toISOString();
      task.updatedAt = new Date(now).toISOString();
      expired.push(task.id || '');
    }
    const cleanupAfter = toOptionalNumber(task.cleanupAfterCompletedMs);
    const finished = finishedAtMs(task);
    if (isTerminalTask(task) && cleanupAfter !== null && finished !== null && finished + cleanupAfter <= now) {
      removed.push(task.id || '');
      continue;
    }
    kept.push(task);
  }
  const next = { ...state, tasks: kept };
  if (write && (expired.length || removed.length || kept.length !== state.tasks.length)) await saveState(next);
  return { state: next, expired: expired.filter(Boolean), removed: removed.filter(Boolean) };
}

function runCommand(command, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code: code ?? 1, signal: signal ?? '', stdout, stderr }); });
  });
}

function renderTemplate(template, context) { return String(template || '').replaceAll(/\{([a-z0-9_]+)\}/gi, (_, key) => context[key] ?? ''); }
function buildMessageContext(task, step, result = null) {
  const actualIndex = step?.id ? task.steps.findIndex((item) => item.id === step.id) : -1;
  const stepIndex = actualIndex >= 0 ? actualIndex : task.currentStepIndex;
  const stdout = trim(result?.stdout), stderr = trim(result?.stderr), code = String(result?.code ?? ''), signal = trim(result?.signal);
  return { task_id: task.id, task_title: task.title || '', step_index: String(stepIndex + 1), step_zero_index: String(stepIndex), step_id: trim(step?.id), step_title: trim(step?.title), step_type: trim(step?.type), stdout, stderr, code, signal, verify_stdout: stdout, verify_stderr: stderr, verify_code: code, verify_signal: signal, resume_stdout: stdout, resume_stderr: stderr, resume_code: code, resume_signal: signal };
}

async function sendMessage(task, text) {
  const message = trim(text);
  if (!message || !task.channel || !task.target) return;
  const args = ['message', 'send', '--channel', task.channel, '--target', task.target, '--message', message];
  if (task.accountId) args.push('--account', task.accountId);
  if (task.threadId) args.push('--thread-id', task.threadId);
  if (task.groupId) args.push('--group-id', task.groupId);
  if (task.replyTo) args.push('--reply-to', task.replyTo);
  const result = await runCommand([sendBin, ...args.map((x) => JSON.stringify(x))].join(' '), { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `send failed: ${result.code}`);
}

function normalizeStep(raw, index) {
  const step = raw && typeof raw === 'object' ? raw : {};
  const type = trim(step.type) || 'command';
  if (type !== 'command' && type !== 'restart') throw new Error(`unsupported step type at index ${index}: ${type}`);
  if (type === 'command' && !trim(step.run)) throw new Error(`command step ${index} requires run`);
  if (type === 'restart' && !trim(step.verify)) throw new Error(`restart step ${index} requires verify`);
  return { id: trim(step.id) || `step-${index + 1}`, title: trim(step.title) || `Step ${index + 1}`, type, run: trim(step.run), verify: trim(step.verify), timeoutMs: toNumber(step.timeoutMs, DEFAULT_TIMEOUT_MS), verifyTimeoutMs: toNumber(step.verifyTimeoutMs, DEFAULT_TIMEOUT_MS), resumeTimeoutMs: toNumber(step.resumeTimeoutMs, DEFAULT_TIMEOUT_MS), maxAttempts: toNumber(step.maxAttempts, 3), retryDelayMs: toNumber(step.retryDelayMs, 30_000), successMessage: trim(step.successMessage) };
}

function normalizeTaskSpec(spec, args = {}) {
  const steps = Array.isArray(spec.steps) ? spec.steps.map(normalizeStep) : [];
  if (!steps.length) throw new Error('task spec requires non-empty steps');
  const id = trim(args.id || spec.id) || `task-${Date.now()}`;
  const ttlMs = toOptionalNumber(args['ttl-ms'] || spec.ttlMs);
  const explicitExpiresAt = trim(args['expires-at'] || spec.expiresAt);
  const expiresAt = explicitExpiresAt || (ttlMs ? isoAfter(ttlMs) : '');
  const cleanupAfterCompletedMs = toOptionalNumber(args['cleanup-after-completed-ms'] || spec.cleanupAfterCompletedMs);
  return { id, title: trim(spec.title) || id, channel: trim(args.channel || spec.channel), target: trim(args.target || spec.target), accountId: trim(args.account || args['account-id'] || spec.accountId), threadId: trim(args['thread-id'] || spec.threadId), groupId: trim(args['group-id'] || spec.groupId), replyTo: trim(args['reply-to'] || spec.replyTo), onComplete: trim(args['on-complete'] || spec.onComplete), onFailure: trim(args['on-failure'] || spec.onFailure), onBlocked: trim(args['on-blocked'] || spec.onBlocked), onResumed: trim(args['on-resumed'] || spec.onResumed), onResumeFailure: trim(args['on-resume-failure'] || spec.onResumeFailure), steps, status: 'queued', currentStepIndex: 0, history: [], restartArmed: false, resumeNoticePending: false, restartTriggeredAt: null, expiresAt: expiresAt || null, cleanupAfterCompletedMs, createdAt: nowIso(), updatedAt: nowIso(), finishedAt: null, lastError: '' };
}

function buildGatewayRestartSpec(args) {
  return {
    id: trim(args.id) || `openclaw-gateway-restart-${Date.now()}`,
    title: trim(args.title) || 'OpenClaw gateway restart flow',
    channel: trim(args.channel),
    target: trim(args.target),
    accountId: trim(args.account || args['account-id']),
    threadId: trim(args['thread-id']),
    groupId: trim(args['group-id']),
    replyTo: trim(args['reply-to']),
    onComplete: trim(args['on-complete']) || 'OpenClaw 重启链路已完成。',
    onFailure: trim(args['on-failure']) || 'OpenClaw 任务失败：{step_id} {stderr}{stdout}',
    onBlocked: trim(args['on-blocked']) || '重启后检查未通过，未继续执行：{verify_stderr}{verify_stdout}',
    onResumed: trim(args['on-resumed']) || '重启完成，状态已确认，继续执行后续检查。',
    onResumeFailure: trim(args['on-resume-failure']) || '重启完成，但继续执行失败：{resume_stderr}{resume_stdout}',
    steps: [
      { id: 'precheck', title: 'Precheck gateway status', type: 'command', run: trim(args.precheck) || 'openclaw gateway status || true', successMessage: trim(args['precheck-success']) },
      { id: 'restart', title: 'Restart gateway', type: 'restart', run: trim(args.restart) || 'openclaw gateway restart', verify: trim(args.verify) || 'openclaw gateway status | rg "running"', timeoutMs: toNumber(args['restart-timeout-ms'], DEFAULT_TIMEOUT_MS), verifyTimeoutMs: toNumber(args['verify-timeout-ms'], DEFAULT_TIMEOUT_MS), resumeTimeoutMs: toNumber(args['resume-timeout-ms'], DEFAULT_TIMEOUT_MS), maxAttempts: toNumber(args['max-attempts'], 3), retryDelayMs: toNumber(args['retry-delay-ms'], 30_000) },
      { id: 'postcheck', title: 'Postcheck OpenClaw status', type: 'command', run: trim(args.postcheck) || 'openclaw status', successMessage: trim(args['postcheck-success']) || '已完成重启后状态检查。' },
    ],
  };
}

async function loadSpec(specPath) { return JSON.parse(await fs.readFile(specPath, 'utf8')); }
function pushHistory(task, entry) { task.history.push({ at: nowIso(), ...entry }); if (task.history.length > 100) task.history = task.history.slice(-100); }

async function waitForVerify(task, step) {
  let lastResult = { code: 1, signal: '', stdout: '', stderr: 'verify did not run' };
  for (let attempt = 1; attempt <= Number(step.maxAttempts || 1); attempt += 1) {
    lastResult = await runCommand(step.verify, { timeoutMs: step.verifyTimeoutMs });
    pushHistory(task, { stepId: step.id, stepTitle: step.title, type: 'restart-verify', attempt, code: lastResult.code, stdout: trim(lastResult.stdout), stderr: trim(lastResult.stderr) });
    task.updatedAt = nowIso();
    await updateTask(task);
    if (lastResult.code === 0) return { ok: true, result: lastResult, attempt };
    if (attempt < Number(step.maxAttempts || 1)) await sleep(Number(step.retryDelayMs || 0));
  }
  return { ok: false, result: lastResult, attempt: Number(step.maxAttempts || 1) };
}

async function failTask(task, status, step, result, template) {
  task.status = status;
  task.lastError = trim(result?.stderr || result?.stdout || `task ${status}`);
  task.finishedAt = nowIso();
  task.updatedAt = nowIso();
  await updateTask(task);
  if (template) await sendMessage(task, renderTemplate(template, buildMessageContext(task, step, result)));
  return { code: Number(result?.code || 1) || 1 };
}
async function expireTask(task, { notify = false } = {}) {
  const result = { code: 1, signal: '', stdout: '', stderr: `task expired at ${task.expiresAt}` };
  const step = task.steps?.[task.currentStepIndex] || null;
  return failTask(task, 'expired', step, result, notify ? (task.onFailure || task.onBlocked) : '');
}

async function continueAfterRestart(task, step) {
  const verifyOutcome = await waitForVerify(task, step);
  if (!verifyOutcome.ok) return { ok: false, failed: await failTask(task, 'blocked', step, verifyOutcome.result, task.onBlocked) };
  task.currentStepIndex += 1;
  task.status = 'running';
  task.restartArmed = false;
  task.resumeNoticePending = false;
  task.updatedAt = nowIso();
  await updateTask(task);
  if (task.onResumed) await sendMessage(task, renderTemplate(task.onResumed, buildMessageContext(task, task.steps[task.currentStepIndex] || step, verifyOutcome.result)));
  return { ok: true };
}

async function runTask(task, { isResume = false } = {}) {
  if (task.status === 'completed') return { code: 0 };
  if (task.status === 'failed' || task.status === 'blocked' || task.status === 'expired') return { code: 1 };
  if (isTaskExpired(task)) return expireTask(task, { notify: true });

  if (isResume && task.status === 'waiting_restart') {
    const step = task.steps[task.currentStepIndex];
    if (!step || step.type !== 'restart') return failTask(task, 'failed', step || null, { code: 1, stdout: '', stderr: 'resume requested but current step is not restart', signal: '' }, task.onResumeFailure || task.onFailure);
    const resumed = await continueAfterRestart(task, step);
    if (!resumed.ok) return resumed.failed;
  }

  while (task.currentStepIndex < task.steps.length) {
    const step = task.steps[task.currentStepIndex];
    task.status = 'running';
    task.updatedAt = nowIso();
    await updateTask(task);

    if (step.type === 'command') {
      const result = await runCommand(step.run, { timeoutMs: step.timeoutMs });
      pushHistory(task, { stepId: step.id, stepTitle: step.title, type: step.type, code: result.code, stdout: trim(result.stdout), stderr: trim(result.stderr) });
      if (result.code !== 0) return failTask(task, 'failed', step, result, task.onFailure);
      if (step.successMessage) await sendMessage(task, renderTemplate(step.successMessage, buildMessageContext(task, step, result)));
      task.currentStepIndex += 1;
      task.updatedAt = nowIso();
      await updateTask(task);
      continue;
    }

    pushHistory(task, { stepId: step.id, stepTitle: step.title, type: step.type, armed: true, verify: step.verify });
    task.status = 'waiting_restart';
    task.restartArmed = true;
    task.resumeNoticePending = true;
    task.restartTriggeredAt = nowIso();
    task.updatedAt = nowIso();
    await updateTask(task);

    const restartResult = await runCommand(step.run, { timeoutMs: step.timeoutMs });
    pushHistory(task, { stepId: step.id, stepTitle: step.title, type: 'restart-trigger', code: restartResult.code, stdout: trim(restartResult.stdout), stderr: trim(restartResult.stderr) });
    if (restartResult.code !== 0) return failTask(task, 'failed', step, restartResult, task.onFailure);
    return { code: 0 };
  }

  task.status = 'completed';
  task.restartArmed = false;
  task.resumeNoticePending = false;
  task.finishedAt = nowIso();
  task.updatedAt = nowIso();
  await updateTask(task);
  if (task.onComplete) await sendMessage(task, renderTemplate(task.onComplete, buildMessageContext(task, task.steps[task.steps.length - 1] || null, null)));
  return { code: 0 };
}

async function createTaskFromSpec(spec, args, shouldStart) {
  const task = normalizeTaskSpec(spec, args);
  await updateTask(task);
  if (!shouldStart) { console.log(task.id); return; }
  const result = await runTask(task, { isResume: false });
  process.exitCode = result.code;
  console.log(task.id);
}

async function enqueueTask(args) { if (!args.spec) throw new Error('enqueue requires --spec <json>'); return createTaskFromSpec(await loadSpec(args.spec), args, false); }
async function startTask(args) { if (!args.spec) throw new Error('start requires --spec <json>'); return createTaskFromSpec(await loadSpec(args.spec), args, true); }
async function startGatewayRestartTask(args) { if (!trim(args.channel) || !trim(args.target)) throw new Error('start-gateway-restart requires --channel and --target'); return createTaskFromSpec(buildGatewayRestartSpec(args), args, true); }
async function resumeTask(args) {
  const id = trim(args.id);
  if (!id) throw new Error('resume requires --id');
  const task = await getTask(id);
  if (!task) throw new Error(`task not found: ${id}`);
  const result = await runTask(task, { isResume: true });
  process.exitCode = result.code;
}
async function runExistingTask(args) {
  const id = trim(args.id);
  if (!id) throw new Error('run requires --id');
  const task = await getTask(id);
  if (!task) throw new Error(`task not found: ${id}`);
  const result = await runTask(task, { isResume: task.status === 'waiting_restart' });
  process.exitCode = result.code;
}
async function showState(args) {
  await cleanupState();
  if (args.id) { console.log(JSON.stringify(await getTask(trim(args.id)), null, 2)); return; }
  console.log(JSON.stringify(await loadState(), null, 2));
}
async function cleanupCommand() {
  const result = await cleanupState();
  console.log(JSON.stringify({ expired: result.expired, removed: result.removed }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'show';
  if (command === 'enqueue') return enqueueTask(args);
  if (command === 'start') return startTask(args);
  if (command === 'start-gateway-restart') return startGatewayRestartTask(args);
  if (command === 'run') return runExistingTask(args);
  if (command === 'resume') return resumeTask(args);
  if (command === 'show') return showState(args);
  if (command === 'cleanup') return cleanupCommand(args);
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
