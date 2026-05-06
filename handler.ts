import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

type HookEvent = {
  type?: string;
  action?: string;
  sessionKey?: string;
  context?: Record<string, any>;
};

type ResumeKind = "progress" | "final" | "system" | "resume";

type ResumeMessage = {
  messageId: string | null;
  text: string | null;
  at: string | null;
  kind: ResumeKind | null;
};

type ResumeState = {
  version: 2;
  pending: boolean;
  checkpointId: string | null;
  updatedAt: string;
  expiresAt: string | null;
  sessionKey: string | null;
  channel: string | null;
  accountId: string | null;
  target: string | null;
  conversationId: string | null;
  threadId: string | null;
  groupId: string | null;
  lastInbound: ResumeMessage | null;
  lastOutbound: ResumeMessage | null;
  resumeTextHint: string | null;
  lastResumeNoticeAt: string | null;
  lastResumeCheckpointId: string | null;
  resumeAttemptCount: number;
};

type ResumeRoute = {
  channel: string | null;
  accountId: string | null;
  target: string | null;
  conversationId: string | null;
  threadId: string | null;
  groupId: string | null;
};

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const DERIVED_WORKSPACE_DIR = path.resolve(HOOK_DIR, "..", "..");
const WORKSPACE_DIR = process.env.OPENCLAW_WORKSPACE_DIR?.trim() || process.env.OPENCLAW_WORKSPACE?.trim() || DERIVED_WORKSPACE_DIR;
const STATE_PATH = path.join(WORKSPACE_DIR, "state", "restart-resume.json");
const TASK_RUNNER_STATE_PATH = path.join(WORKSPACE_DIR, "state", "restart-task-runner.json");
const POST_VERIFY_STATE_PATH = path.join(WORKSPACE_DIR, "state", "restart-post-verify.json");
const TASK_RUNNER_PATH = path.join(WORKSPACE_DIR, "hooks", "restart-resume-checkpoint", "task-runner.mjs");
const RESUME_BOOT_LOCK_PATH = path.join(WORKSPACE_DIR, "state", "restart-task-runner.boot.lock");
const MAX_TEXT = 220;
const MAX_HINT = 80;
const RESUME_TTL_MS = 20 * 60 * 1000;
const BOOT_LOCK_TTL_MS = 60 * 1000;
const AUTO_RESUME_PREFIXES = [
  "我回来了，继续刚才的任务",
  "已重启成功，继续刚才的任务",
  "重启完成，继续刚才的任务",
  "我回来了，接着处理刚才的问题",
  "我回来了，继续刚才这件事"
];
const STARTUP_BANNER_PATTERNS = [
  /^✅\s*new session started\b/i,
  /^我是 Evening Breeze[。．.!！?？]?/,
  /今天想先推进哪件事[。．.!！?？]?$/
];
const PROGRESS_PATTERNS = [
  /^(收到|继续|我来|我先|我直接|我会|我这边先|先|正在|马上|这就|我先去|我先看|我先查|我先处理|我先改|我先重启|我先把|我去)/,
  /(做完再|做完后再|回你|汇报|处理中|继续推进|顺手|再回复|再汇报|等我做完|我继续)/
];

const isMessagePreprocessedEvent = (event: HookEvent) => event.type === "message" && event.action === "preprocessed";
const isMessageSentEvent = (event: HookEvent) => event.type === "message" && event.action === "sent";
const isGatewayStartupEvent = (event: HookEvent) => event.type === "gateway" && event.action === "startup";
const isRecord = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const trim = (value: unknown) => typeof value === "string" ? value.trim() : "";

function normalizeText(value: unknown): string {
  const text = trim(value).replace(/\s+/g, " ");
  if (!text) return "";
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}
function truncate(text: string, max: number): string { return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`; }
function buildHint(prefix: string, text: string): string {
  const cleaned = normalizeText(text).replace(/^上次进度[:：]\s*/u, "");
  if (!cleaned) return truncate(prefix, MAX_HINT);
  const budget = Math.max(0, MAX_HINT - prefix.length);
  return truncate(`${prefix}${truncate(cleaned, budget)}`, MAX_HINT);
}
function buildResumeTextHint(lastInbound: ResumeMessage | null, lastOutbound: ResumeMessage | null): string {
  if (lastOutbound?.kind === "progress" && lastOutbound.text) return buildHint("我回来了，继续刚才的任务。上次进度：", lastOutbound.text);
  if (lastInbound?.text) return buildHint("我回来了，继续刚才这件事：", lastInbound.text);
  return "我回来了，继续刚才的任务。";
}
function isStartupBanner(text: string): boolean { return STARTUP_BANNER_PATTERNS.some((pattern) => pattern.test(text)); }
function isAutoResume(text: string): boolean { return AUTO_RESUME_PREFIXES.some((prefix) => text.startsWith(prefix)); }
function classifyOutboundText(text: string): ResumeKind {
  if (!text) return "system";
  if (isAutoResume(text)) return "resume";
  if (text === "NO_REPLY" || text === "HEARTBEAT_OK") return "system";
  if (isStartupBanner(text)) return "system";
  if (PROGRESS_PATTERNS.some((pattern) => pattern.test(text))) return "progress";
  return "final";
}
function isoAfter(ms: number): string { return new Date(Date.now() + ms).toISOString(); }
function emptyState(): ResumeState {
  return { version: 2, pending: false, checkpointId: null, updatedAt: new Date(0).toISOString(), expiresAt: null, sessionKey: null, channel: null, accountId: null, target: null, conversationId: null, threadId: null, groupId: null, lastInbound: null, lastOutbound: null, resumeTextHint: null, lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 };
}
function normalizeRoute(route: Partial<ResumeRoute>): ResumeRoute {
  return { channel: trim(route.channel) || null, accountId: trim(route.accountId) || null, target: trim(route.target) || null, conversationId: trim(route.conversationId) || null, threadId: trim(route.threadId) || null, groupId: trim(route.groupId) || null };
}
function stateRoute(state: ResumeState): ResumeRoute { return normalizeRoute({ channel: state.channel, accountId: state.accountId, target: state.target, conversationId: state.conversationId, threadId: state.threadId, groupId: state.groupId }); }
function pickThreadId(context: Record<string, any>): string | null { const direct = trim(context.threadId); if (direct) return direct; const metadata = isRecord(context.metadata) ? context.metadata : {}; return trim(metadata.threadId || metadata.topicId) || null; }
function pickGroupId(context: Record<string, any>): string | null { const direct = trim(context.groupId); if (direct) return direct; const metadata = isRecord(context.metadata) ? context.metadata : {}; return trim(metadata.groupId) || null; }
function pickInboundTarget(context: Record<string, any>): string | null { const conversationId = trim(context.conversationId); if (conversationId) return conversationId; const from = trim(context.from); if (from) return from; const groupId = pickGroupId(context); if (groupId) return groupId; const metadata = isRecord(context.metadata) ? context.metadata : {}; return trim(metadata.to) || null; }
function pickOutboundTarget(context: Record<string, any>): string | null { const to = trim(context.to); if (to) return to; const conversationId = trim(context.conversationId); if (conversationId) return conversationId; const groupId = pickGroupId(context); if (groupId) return groupId; const metadata = isRecord(context.metadata) ? context.metadata : {}; return trim(metadata.to) || null; }
function routeFromInbound(context: Record<string, any>): ResumeRoute { return normalizeRoute({ channel: context.channelId, accountId: context.accountId, target: pickInboundTarget(context), conversationId: context.conversationId, threadId: pickThreadId(context), groupId: pickGroupId(context) }); }
function routeFromOutbound(context: Record<string, any>): ResumeRoute { return normalizeRoute({ channel: context.channelId, accountId: context.accountId, target: pickOutboundTarget(context), conversationId: context.conversationId, threadId: pickThreadId(context), groupId: pickGroupId(context) }); }
function routeMatches(expected: ResumeRoute, actual: ResumeRoute): boolean {
  if (!expected.channel || expected.channel !== actual.channel) return false;
  if (expected.accountId && actual.accountId && expected.accountId !== actual.accountId) return false;
  if (expected.target && actual.target && expected.target !== actual.target) return false;
  if (expected.conversationId && actual.conversationId && expected.conversationId !== actual.conversationId) return false;
  if (expected.threadId && actual.threadId && expected.threadId !== actual.threadId) return false;
  if (expected.groupId && actual.groupId && expected.groupId !== actual.groupId) return false;
  return true;
}
function migrateState(parsed: Record<string, any>): ResumeState | null {
  if (parsed.version === 2) {
    const inbound = isRecord(parsed.lastInbound) ? parsed.lastInbound : null;
    const outbound = isRecord(parsed.lastOutbound) ? parsed.lastOutbound : null;
    return { version: 2, pending: parsed.pending === true, checkpointId: trim(parsed.checkpointId) || null, updatedAt: trim(parsed.updatedAt) || new Date(0).toISOString(), expiresAt: trim(parsed.expiresAt) || null, sessionKey: trim(parsed.sessionKey) || null, channel: trim(parsed.channel) || null, accountId: trim(parsed.accountId) || null, target: trim(parsed.target) || null, conversationId: trim(parsed.conversationId) || null, threadId: trim(parsed.threadId) || null, groupId: trim(parsed.groupId) || null, lastInbound: inbound ? { messageId: trim(inbound.messageId) || null, text: trim(inbound.text) || null, at: trim(inbound.at) || null, kind: null } : null, lastOutbound: outbound ? { messageId: trim(outbound.messageId) || null, text: trim(outbound.text) || null, at: trim(outbound.at) || null, kind: ["progress", "final", "system", "resume"].includes(trim(outbound.kind)) ? outbound.kind : classifyOutboundText(trim(outbound.text)) } : null, resumeTextHint: trim(parsed.resumeTextHint) || null, lastResumeNoticeAt: trim(parsed.lastResumeNoticeAt) || null, lastResumeCheckpointId: trim(parsed.lastResumeCheckpointId) || null, resumeAttemptCount: Number.isFinite(parsed.resumeAttemptCount) ? Math.max(0, Number(parsed.resumeAttemptCount)) : 0 };
  }
  if (parsed.version === 1) {
    const updatedAt = trim(parsed.updatedAt) || new Date(0).toISOString();
    const lastInbound = trim(parsed.lastUserText) ? { messageId: null, text: trim(parsed.lastUserText), at: updatedAt, kind: null } : null;
    const outboundText = trim(parsed.lastAssistantText);
    const lastOutbound = outboundText ? { messageId: null, text: outboundText, at: updatedAt, kind: classifyOutboundText(outboundText) } : null;
    return { version: 2, pending: parsed.pending === true, checkpointId: null, updatedAt, expiresAt: null, sessionKey: trim(parsed.sessionKey) || null, channel: trim(parsed.channel) || null, accountId: null, target: trim(parsed.target) || null, conversationId: trim(parsed.conversationId) || null, threadId: null, groupId: null, lastInbound, lastOutbound, resumeTextHint: buildResumeTextHint(lastInbound, lastOutbound), lastResumeNoticeAt: trim(parsed.lastResumeNoticeAt) || null, lastResumeCheckpointId: null, resumeAttemptCount: 0 };
  }
  return null;
}
async function readState(): Promise<ResumeState | null> {
  try { const raw = await fs.readFile(STATE_PATH, "utf8"); const parsed = JSON.parse(raw); if (!isRecord(parsed)) return null; return migrateState(parsed); } catch { return null; }
}
async function writeState(state: ResumeState): Promise<void> { await fs.mkdir(path.dirname(STATE_PATH), { recursive: true }); const tempPath = `${STATE_PATH}.${process.pid}.${Date.now()}.tmp`; await fs.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8"); await fs.rename(tempPath, STATE_PATH); }
async function appendLog(message: string): Promise<void> { const logPath = trim(process.env.OPENCLAW_RESUME_LOG_PATH); if (!logPath) return; await fs.mkdir(path.dirname(logPath), { recursive: true }); await fs.appendFile(logPath, `[${new Date().toISOString()}] ${message}\n`, "utf8"); }
function isSkippableInbound(text: string): boolean { if (!text) return true; if (text === "HEARTBEAT_OK") return true; if (text.startsWith("/")) return true; return false; }
async function handleInbound(event: HookEvent): Promise<void> {
  const sessionKey = trim(event.sessionKey);
  const context = isRecord(event.context) ? event.context : {};
  const route = routeFromInbound(context);
  const text = normalizeText(context.bodyForAgent || context.body || context.transcript || "");
  const messageId = trim(context.messageId) || null;
  if (!sessionKey || !route.channel || !route.target || isSkippableInbound(text)) return;
  const now = new Date().toISOString();
  await writeState({ version: 2, pending: true, checkpointId: randomUUID(), updatedAt: now, expiresAt: isoAfter(RESUME_TTL_MS), sessionKey, channel: route.channel, accountId: route.accountId, target: route.target, conversationId: route.conversationId, threadId: route.threadId, groupId: route.groupId, lastInbound: { messageId, text, at: now, kind: null }, lastOutbound: null, resumeTextHint: buildResumeTextHint({ messageId, text, at: now, kind: null }, null), lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 });
}
async function handleSent(event: HookEvent): Promise<void> {
  const sessionKey = trim(event.sessionKey);
  const context = isRecord(event.context) ? event.context : {};
  if (!sessionKey || context.success !== true) return;
  const previous = await readState();
  if (!previous || previous.sessionKey !== sessionKey) return;
  if (!routeMatches(stateRoute(previous), routeFromOutbound(context))) return;
  const text = normalizeText(context.content || "");
  if (!text) return;
  const kind = classifyOutboundText(text);
  if (kind === "system") return;
  const now = new Date().toISOString();
  const lastOutbound: ResumeMessage = { messageId: trim(context.messageId) || null, text, at: now, kind };
  const next: ResumeState = { ...previous, updatedAt: now, lastOutbound };
  if (kind === "resume") {
    next.pending = false;
    next.expiresAt = null;
    next.lastResumeNoticeAt = now;
    next.lastResumeCheckpointId = previous.checkpointId;
    next.resumeAttemptCount = (previous.resumeAttemptCount || 0) + 1;
    next.resumeTextHint = buildResumeTextHint(previous.lastInbound, previous.lastOutbound);
    await writeState(next);
    return;
  }
  next.resumeTextHint = buildResumeTextHint(previous.lastInbound, lastOutbound);
  if (kind === "final") { next.pending = false; next.expiresAt = null; } else { next.pending = true; next.expiresAt = isoAfter(RESUME_TTL_MS); }
  await writeState(next);
}
async function readTaskRunnerState(): Promise<{ tasks: Record<string, any>[] }> {
  try { const raw = await fs.readFile(TASK_RUNNER_STATE_PATH, "utf8"); const parsed = JSON.parse(raw); if (Array.isArray(parsed?.tasks)) return parsed; } catch {}
  return { tasks: [] };
}
async function readPostVerifyState(): Promise<{ tickets: Record<string, any>[] }> {
  try { const raw = await fs.readFile(POST_VERIFY_STATE_PATH, "utf8"); const parsed = JSON.parse(raw); if (Array.isArray(parsed?.tickets)) return parsed; } catch {}
  return { tickets: [] };
}
function taskExpiresAtMs(task: Record<string, any>): number | null {
  const time = Date.parse(trim(task?.expiresAt));
  return Number.isFinite(time) ? time : null;
}
function isExpiredTask(task: Record<string, any>): boolean {
  const expiresAt = taskExpiresAtMs(task);
  return expiresAt !== null && expiresAt <= Date.now();
}
function isPendingRestartTask(task: Record<string, any>): boolean {
  return task?.status === "waiting_restart" && task?.restartArmed === true && typeof task?.id === "string" && Boolean(task.id) && !isExpiredTask(task);
}
function hasPendingRestartTask(state: { tasks: Record<string, any>[] }): boolean { return state.tasks.some((task) => isPendingRestartTask(task)); }
function hasPendingPostVerifyTicket(state: { tickets: Record<string, any>[] }): boolean { return state.tickets.some((ticket) => ticket && ticket.done !== true); }
function isExpired(state: ResumeState): boolean { return Boolean(state.expiresAt && Date.parse(state.expiresAt) <= Date.now()); }
function runProcess(command: string, args: string[], timeoutMs = 30_000): Promise<{ code: number; signal: string; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code: code ?? 1, signal: signal ?? "", stdout, stderr }); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: 1, signal: "", stdout, stderr: error.message }); });
  });
}
async function sendResumeNotice(state: ResumeState): Promise<boolean> {
  const message = trim(state.resumeTextHint) || buildResumeTextHint(state.lastInbound, state.lastOutbound);
  if (!state.channel || !state.target || !message) return false;
  if (process.env.OPENCLAW_RESUME_TEST_MODE === "1") { await appendLog(`test resume notice: ${state.channel} ${state.target} ${message}`); return true; }
  const bin = trim(process.env.OPENCLAW_RESUME_SEND_BIN) || "openclaw";
  const args = ["message", "send", "--channel", state.channel, "--target", state.target, "--message", message];
  if (state.accountId) args.push("--account", state.accountId);
  if (state.threadId) args.push("--thread-id", state.threadId);
  if (state.groupId) args.push("--group-id", state.groupId);
  const result = await runProcess(bin, args);
  if (result.code !== 0) { await appendLog(`resume notice send failed: ${trim(result.stderr || result.stdout || result.signal || String(result.code))}`); return false; }
  return true;
}
async function maybeSendGenericResumeNotice(taskState: { tasks: Record<string, any>[] }): Promise<void> {
  if (hasPendingRestartTask(taskState)) { await appendLog("skip generic resume notice because a restart task is pending"); return; }
  if (hasPendingPostVerifyTicket(await readPostVerifyState())) { await appendLog("skip generic resume notice because a post-restart verification ticket is pending"); return; }
  const state = await readState();
  if (!state?.pending || !state.checkpointId) return;
  if (isExpired(state)) { await writeState({ ...state, pending: false, expiresAt: null, updatedAt: new Date().toISOString() }); await appendLog("cleared expired resume checkpoint"); return; }
  if (state.lastResumeCheckpointId === state.checkpointId) return;
  const ok = await sendResumeNotice(state);
  if (!ok) return;
  const now = new Date().toISOString();
  await writeState({ ...state, pending: false, expiresAt: null, updatedAt: now, lastResumeNoticeAt: now, lastResumeCheckpointId: state.checkpointId, resumeAttemptCount: (state.resumeAttemptCount || 0) + 1 });
}
async function acquireBootResumeLock(): Promise<boolean> {
  try {
    await fs.writeFile(RESUME_BOOT_LOCK_PATH, `${process.pid}:${new Date().toISOString()}
`, { flag: "wx" });
    return true;
  } catch {
    try {
      const stat = await fs.stat(RESUME_BOOT_LOCK_PATH);
      if (Date.now() - stat.mtimeMs <= BOOT_LOCK_TTL_MS) return false;
      await fs.unlink(RESUME_BOOT_LOCK_PATH);
      await fs.writeFile(RESUME_BOOT_LOCK_PATH, `${process.pid}:${new Date().toISOString()}
`, { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }
}
async function bootResumePendingTasks(taskState?: { tasks: Record<string, any>[] }): Promise<void> {
  const state = taskState ?? await readTaskRunnerState();
  const pending = state.tasks.filter((task) => isPendingRestartTask(task));
  if (!pending.length) return;
  const locked = await acquireBootResumeLock();
  if (!locked) return;
  try {
    for (const task of pending) {
      const child = spawn("node", [TASK_RUNNER_PATH, "resume", "--id", String(task.id)], { detached: true, stdio: "ignore", env: process.env });
      child.unref();
    }
  } finally {
    setTimeout(() => { fs.unlink(RESUME_BOOT_LOCK_PATH).catch(() => {}); }, 30_000).unref?.();
  }
}

async function handleGatewayStartup(): Promise<void> {
  const taskState = await readTaskRunnerState();
  await bootResumePendingTasks(taskState);
  await maybeSendGenericResumeNotice(taskState);
}

const handler = async (event: HookEvent) => {
  try {
    if (isMessagePreprocessedEvent(event)) { await handleInbound(event); return; }
    if (isMessageSentEvent(event)) { await handleSent(event); return; }
    if (isGatewayStartupEvent(event)) await handleGatewayStartup();
  } catch (error) {
    console.error("[restart-resume-checkpoint] failed:", error instanceof Error ? error.message : String(error));
  }
};

export const __testing = { buildResumeTextHint, classifyOutboundText, emptyState, migrateState, readState, routeFromInbound, routeFromOutbound, routeMatches, stateRoute, writeState, readTaskRunnerState, readPostVerifyState, taskExpiresAtMs, isExpiredTask, isPendingRestartTask, hasPendingRestartTask, hasPendingPostVerifyTicket, isExpired, acquireBootResumeLock, bootResumePendingTasks, maybeSendGenericResumeNotice, handleGatewayStartup, STATE_PATH, TASK_RUNNER_STATE_PATH, POST_VERIFY_STATE_PATH, TASK_RUNNER_PATH, RESUME_BOOT_LOCK_PATH, RESUME_TTL_MS, BOOT_LOCK_TTL_MS, WORKSPACE_DIR };
export default handler;
