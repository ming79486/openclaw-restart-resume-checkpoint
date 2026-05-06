import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "restart-resume-handler-"));
  process.env.OPENCLAW_WORKSPACE_DIR = temp;
  const { __testing } = await import(`./handler.ts?test=${Date.now()}`);
  const { STATE_PATH, TASK_RUNNER_STATE_PATH, POST_VERIFY_STATE_PATH, RESUME_BOOT_LOCK_PATH, BOOT_LOCK_TTL_MS, emptyState, readState, writeState, buildResumeTextHint, classifyOutboundText, migrateState, routeFromInbound, routeFromOutbound, routeMatches, stateRoute, readTaskRunnerState, acquireBootResumeLock, bootResumePendingTasks, maybeSendGenericResumeNotice, isPendingRestartTask, hasPendingRestartTask } = __testing;

  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fs.writeFile(STATE_PATH, `${JSON.stringify(emptyState(), null, 2)}\n`, "utf8");
  await fs.mkdir(path.dirname(TASK_RUNNER_STATE_PATH), { recursive: true });
  await fs.writeFile(TASK_RUNNER_STATE_PATH, `${JSON.stringify({ tasks: [] }, null, 2)}\n`, "utf8");
  await fs.mkdir(path.dirname(POST_VERIFY_STATE_PATH), { recursive: true });
  await fs.writeFile(POST_VERIFY_STATE_PATH, `${JSON.stringify({ tickets: [] }, null, 2)}\n`, "utf8");
  await fs.rm(RESUME_BOOT_LOCK_PATH, { force: true });

  assert.equal(classifyOutboundText("✅ New session started · model: subapi/gpt-5.4"), "system");
  assert.equal(classifyOutboundText("我回来了，继续刚才的任务。上次进度：已重连，会接着处理。"), "resume");
  assert.equal(classifyOutboundText("我直接改成 v2，顺手把测试也补上；做完我会自己重启验证。"), "progress");
  assert.equal(classifyOutboundText("改好了。"), "final");

  const hint1 = buildResumeTextHint(null, { messageId: null, text: "我直接改成 v2，顺手把测试也补上；做完我会自己重启验证。", at: new Date().toISOString(), kind: "progress" });
  assert.match(hint1, /^我回来了，继续刚才的任务。上次进度：/);
  assert.ok(hint1.length <= 80);

  const inboundRoute = routeFromInbound({ channelId: "telegram", accountId: "default", from: "telegram:123456789", conversationId: "telegram:123456789", messageId: "2001", bodyForAgent: "继续", metadata: { threadId: "7" } });
  assert.deepEqual(inboundRoute, { channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: "7", groupId: null });
  const outboundRoute = routeFromOutbound({ channelId: "telegram", accountId: "default", to: "telegram:123456789", conversationId: "telegram:123456789", metadata: { threadId: "7" } });
  assert.equal(routeMatches(inboundRoute, outboundRoute), true);
  assert.equal(routeMatches(inboundRoute, { ...outboundRoute, threadId: "8" }), false);

  const v1 = migrateState({ version: 1, pending: true, updatedAt: "2026-03-22T07:15:22.787Z", sessionKey: "agent:main:telegram:direct:123456789", channel: "telegram", target: "telegram:123456789", conversationId: "telegram:123456789", lastUserText: "不错 你看看怎么完善 新加的hook 吧", lastAssistantText: "✅ New session started · model: subapi/gpt-5.4", lastResumeNoticeAt: "2026-03-22T07:14:35.000Z" });
  assert.equal(v1?.version, 2);
  assert.equal(v1?.lastOutbound?.kind, "system");
  assert.match(v1?.resumeTextHint || "", /^我回来了，继续刚才这件事：/);

  const { default: handler } = await import(`./handler.ts?handler=${Date.now()}`);
  await handler({ type: "message", action: "preprocessed", sessionKey: "agent:main:telegram:direct:123456789", context: { channelId: "telegram", accountId: "default", from: "telegram:123456789", conversationId: "telegram:123456789", messageId: "2001", bodyForAgent: "好都 做完再测试 再回复 一次 做完", metadata: { threadId: "9" } } });
  let state = await readState();
  assert.equal(state?.pending, true);
  assert.equal(state?.lastInbound?.messageId, "2001");
  assert.equal(state?.threadId, "9");
  assert.match(state?.resumeTextHint || "", /^我回来了，继续刚才这件事：/);
  assert.ok(state?.expiresAt);

  await handler({ type: "message", action: "sent", sessionKey: "agent:main:telegram:direct:123456789", context: { success: true, channelId: "telegram", accountId: "default", to: "telegram:123456789", conversationId: "telegram:123456789", content: "我直接改成 v2，顺手把测试也补上；做完我会自己重启验证，再一次性回你结果。", metadata: { threadId: "9" } } });
  state = await readState();
  assert.equal(state?.pending, true);
  assert.equal(state?.lastOutbound?.kind, "progress");
  assert.match(state?.resumeTextHint || "", /^我回来了，继续刚才的任务。上次进度：/);

  await handler({ type: "message", action: "sent", sessionKey: "agent:main:telegram:direct:123456789", context: { success: true, channelId: "telegram", accountId: "default", to: "telegram:123456789", conversationId: "telegram:123456789", content: "改好了。", metadata: { threadId: "8" } } });
  state = await readState();
  assert.equal(state?.pending, true, "mismatched route must not clear pending");

  await handler({ type: "message", action: "sent", sessionKey: "agent:main:telegram:direct:123456789", context: { success: true, channelId: "telegram", accountId: "default", to: "telegram:123456789", conversationId: "telegram:123456789", content: "改好了。", metadata: { threadId: "9" } } });
  state = await readState();
  assert.equal(state?.pending, false);
  assert.equal(state?.expiresAt, null);
  assert.equal(state?.lastOutbound?.kind, "final");

  await handler({ type: "message", action: "preprocessed", sessionKey: "agent:main:telegram:direct:123456789", context: { channelId: "telegram", accountId: "default", from: "telegram:123456789", conversationId: "telegram:123456789", messageId: "2002", bodyForAgent: "重启 网关" } });
  await handler({ type: "message", action: "sent", sessionKey: "agent:main:telegram:direct:123456789", context: { success: true, channelId: "telegram", accountId: "default", to: "telegram:123456789", conversationId: "telegram:123456789", content: "我回来了，继续刚才的任务。上次进度：已重连，会接着处理。" } });
  state = await readState();
  assert.equal(state?.pending, false);
  assert.equal(state?.lastResumeCheckpointId, state?.checkpointId);
  assert.ok((state?.resumeAttemptCount || 0) >= 1);
  assert.deepEqual(stateRoute(state), { channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: null, groupId: null });

  await writeState({ ...emptyState(), version: 2, pending: true, checkpointId: "stale", updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString(), sessionKey: "agent:main:telegram:direct:123456789", channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: null, groupId: null, lastInbound: { messageId: "1", text: "old", at: new Date().toISOString(), kind: null }, lastOutbound: null, resumeTextHint: "我回来了，继续刚才这件事：old", lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 });
  state = await readState();
  assert.ok(state?.expiresAt && new Date(state.expiresAt).getTime() < Date.now());

  await writeState({ ...emptyState(), version: 2, pending: true, checkpointId: "generic-1", updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), sessionKey: "agent:main:telegram:direct:123456789", channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: null, groupId: null, lastInbound: { messageId: "2", text: "resume me", at: new Date().toISOString(), kind: null }, lastOutbound: null, resumeTextHint: "我回来了，继续刚才这件事：resume me", lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 });
  const logPath = path.join(path.dirname(STATE_PATH), "restart-resume-test.log");
  process.env.OPENCLAW_RESUME_TEST_MODE = "1";
  process.env.OPENCLAW_RESUME_LOG_PATH = logPath;
  await maybeSendGenericResumeNotice({ tasks: [] });
  state = await readState();
  assert.equal(state?.pending, false);
  assert.equal(state?.lastResumeCheckpointId, "generic-1");
  assert.match(await fs.readFile(logPath, "utf8"), /test resume notice/);

  await writeState({ ...emptyState(), version: 2, pending: true, checkpointId: "generic-2", updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), sessionKey: "agent:main:telegram:direct:123456789", channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: null, groupId: null, lastInbound: { messageId: "3", text: "post verify", at: new Date().toISOString(), kind: null }, lastOutbound: null, resumeTextHint: "我回来了，继续刚才这件事：post verify", lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 });
  await fs.writeFile(POST_VERIFY_STATE_PATH, `${JSON.stringify({ tickets: [{ id: "v1", done: false }] }, null, 2)}\n`, "utf8");
  await maybeSendGenericResumeNotice({ tasks: [] });
  state = await readState();
  assert.equal(state?.pending, true, "pending post-verify ticket must suppress generic resume notice");
  assert.match(await fs.readFile(logPath, "utf8"), /post-restart verification ticket is pending/);
  delete process.env.OPENCLAW_RESUME_TEST_MODE;
  delete process.env.OPENCLAW_RESUME_LOG_PATH;
  await fs.writeFile(POST_VERIFY_STATE_PATH, `${JSON.stringify({ tickets: [] }, null, 2)}\n`, "utf8");

  const expiredTask = { id: "expired-1", status: "waiting_restart", restartArmed: true, expiresAt: new Date(Date.now() - 1000).toISOString() };
  const liveTask = { id: "pending-1", status: "waiting_restart", restartArmed: true, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  assert.equal(isPendingRestartTask(expiredTask), false);
  assert.equal(isPendingRestartTask(liveTask), true);
  assert.equal(hasPendingRestartTask({ tasks: [expiredTask] }), false);

  await writeState({ ...emptyState(), version: 2, pending: true, checkpointId: "generic-expired-task", updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), sessionKey: "agent:main:telegram:direct:123456789", channel: "telegram", accountId: "default", target: "telegram:123456789", conversationId: "telegram:123456789", threadId: null, groupId: null, lastInbound: { messageId: "4", text: "resume despite expired task", at: new Date().toISOString(), kind: null }, lastOutbound: null, resumeTextHint: "我回来了，继续刚才这件事：resume despite expired task", lastResumeNoticeAt: null, lastResumeCheckpointId: null, resumeAttemptCount: 0 });
  process.env.OPENCLAW_RESUME_TEST_MODE = "1";
  process.env.OPENCLAW_RESUME_LOG_PATH = logPath;
  await maybeSendGenericResumeNotice({ tasks: [expiredTask] });
  state = await readState();
  assert.equal(state?.pending, false, "expired restart task must not suppress generic resume notice");
  delete process.env.OPENCLAW_RESUME_TEST_MODE;
  delete process.env.OPENCLAW_RESUME_LOG_PATH;

  await fs.writeFile(TASK_RUNNER_STATE_PATH, `${JSON.stringify({ tasks: [liveTask] }, null, 2)}\n`, "utf8");
  await handler({ type: "gateway", action: "startup", context: {} });
  const taskRunnerState = await readTaskRunnerState();
  assert.equal(taskRunnerState.tasks[0]?.id, "pending-1");

  await fs.writeFile(RESUME_BOOT_LOCK_PATH, "stale\n", "utf8");
  const staleMs = Date.now() - BOOT_LOCK_TTL_MS - 5_000;
  await fs.utimes(RESUME_BOOT_LOCK_PATH, staleMs / 1000, staleMs / 1000);
  assert.equal(await acquireBootResumeLock(), true);
  await fs.rm(RESUME_BOOT_LOCK_PATH, { force: true });
  await fs.writeFile(RESUME_BOOT_LOCK_PATH, "fresh\n", "utf8");
  assert.equal(await acquireBootResumeLock(), false);
  await fs.rm(RESUME_BOOT_LOCK_PATH, { force: true });
  await bootResumePendingTasks();

  console.log("restart-resume-checkpoint tests: ok");
}

run().catch((error) => { console.error(error); process.exit(1); });
