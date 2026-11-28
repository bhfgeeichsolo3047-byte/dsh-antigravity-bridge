import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultConfig, setCollabEnabled, setGlobalEnabled } from '../../plugin/dsh-agy-collab/lib/v2/config.js';
import { createOrchestrator } from '../../plugin/dsh-agy-collab/lib/v2/orchestrator.js';
import { filePath } from '../../plugin/dsh-agy-collab/lib/v2/workspace.js';

const NOW = 1700000000000;

function tmpDir(prefix = 'agy-v2-ext-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function planDoc() {
  return [
    '---',
    'task_id: t-1',
    'stage: plan',
    'author: planner',
    'round: 0',
    'written_at: 2026-11-25T19:52:04+08:00',
    'steps:',
    '  - id: S1',
    '    purpose: 读现有设置页代码',
    '    tools: [read, grep]',
    '---',
    '',
    '先读，再改。',
  ].join('\n');
}

function tasksDoc() {
  return [
    '---',
    'task_id: t-1',
    'stage: tasks',
    'author: planner',
    'round: 0',
    'written_at: 2026-11-25T19:52:04+08:00',
    'requirements:',
    '  - id: R1',
    '    text: 设置页能改驳回上限',
    '---',
    '',
    '## R1',
    '要能在设置页改，范围 1-5。',
  ].join('\n');
}

function enabledConfig(root, patch = {}) {
  let config = defaultConfig(NOW);
  config = setGlobalEnabled(config, true);
  config = setCollabEnabled(config, 'sess-1', true);
  config.workspaceRoot = root;
  if (patch.carrier) {
    config.roles = {
      ...config.roles,
      planner: { ...config.roles.planner, carrier: patch.carrier },
      reviewer: { ...config.roles.reviewer, carrier: patch.carrier },
    };
  }
  if (patch.roleBindingMode) config.role_binding_mode = patch.roleBindingMode;
  return config;
}

/** 进程外通道的假实现：像 A 一样直接把产物写进 Workspace。 */
function makeRelay({ write = true, result = { ok: true, requestId: 'req_ext_1' } } = {}) {
  const calls = [];
  const relay = async (payload) => {
    calls.push(payload);
    if (!result.ok || !write) return result;
    const dir = payload.workspace;
    fs.writeFileSync(path.join(dir, '02-执行方案', 'plan.md'), planDoc(), 'utf8');
    fs.writeFileSync(path.join(dir, '03-任务清单', 'tasks.md'), tasksDoc(), 'utf8');
    return result;
  };
  relay.calls = calls;
  return relay;
}

test('planner 绑进程外时 runDrafting 走 relayExternal，不建进程内实例', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay();
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external' }),
    // 故意不给 agents：进程外路径必须在没有 agents 服务时也能跑
    agents: null,
    defineTool: null,
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  const started = orch.startTask({ sessionId: 'sess-1', requestText: '给设置页加驳回上限', purpose: '可调' });
  const res = await orch.runDrafting();
  assert.equal(res.ok, true, res.error);
  assert.equal(relay.calls.length, 1);

  const payload = relay.calls[0];
  assert.equal(payload.role, 'planner');
  assert.equal(payload.workspace, started.paths.taskRoot);
  assert.equal(payload.taskId, started.taskId);
  assert.equal(payload.stage, 'drafting');
  assert.equal(payload.sessionId, 'sess-1');
  assert.equal(payload.force, undefined, 'payload 由 external.js 补 force，编排层不该自己塞');
  // 角色契约 + 本轮指令都要给到 A
  assert.match(payload.task, /本轮指令/);
  assert.equal(orch.getTask().state, 'ready');
});

test('relay 成功但没写 02 时明确失败，不当成通过', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay({ write: false });
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external' }),
    agents: null,
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  const res = await orch.runDrafting();
  assert.equal(res.ok, false);
  assert.match(res.error, /02-执行方案\/plan\.md/);
});

test('装配层没注入通道时绑进程外的角色明确失败，不静默回落进程内', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external' }),
    agents: null,
    now: () => NOW,
    log: () => {},
  });
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  const res = await orch.runDrafting();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'no_channel');
  assert.match(res.error, /不会回落到进程内/);
});

test('relay 返回失败时把 code 与原因原样带回', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay({ result: { ok: false, code: 'timeout', error: '等待 480s 没回执' } });
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external' }),
    agents: null,
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  const res = await orch.runDrafting();
  assert.equal(res.ok, false);
  assert.equal(res.code, 'timeout');
  assert.match(res.error, /没回执/);
});

test('dual 模式下审核是进程外时 payload 必须带 cold: true', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay();
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external', roleBindingMode: 'dual' }),
    agents: null,
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  // 直接把任务推到 reviewing，只为观察 Reviewer 那一轮的 payload
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  await orch.runDrafting();
  orch.startRound();
  orch.applyEvent({ type: 'submit' });
  await orch.runReview();
  const reviewCall = relay.calls.find((c) => c.role === 'reviewer');
  assert.ok(reviewCall, '没有发出 reviewer 的唤醒');
  assert.equal(reviewCall.cold, true);
  assert.equal(reviewCall.roleBinding, 'dual');
});

test('triple 模式下审核不做 cold（进程内不必冷启契约）', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay();
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root, { carrier: 'external', roleBindingMode: 'triple' }),
    agents: null,
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  await orch.runDrafting();
  orch.startRound();
  orch.applyEvent({ type: 'submit' });
  await orch.runReview();
  const reviewCall = relay.calls.find((c) => c.role === 'reviewer');
  assert.ok(reviewCall);
  assert.equal(reviewCall.cold, false);
});

test('载体没绑进程外时绝不调用 relayExternal', async () => {
  const dataDir = tmpDir();
  const root = tmpDir();
  const relay = makeRelay();
  const orch = createOrchestrator({
    dataDir,
    config: enabledConfig(root),
    agents: null, // 进程内路径需要 agents，这里应当因缺 agents 明确失败
    now: () => NOW,
    relayExternal: relay,
    log: () => {},
  });
  orch.startTask({ sessionId: 'sess-1', requestText: 'x' });
  const res = await orch.runDrafting();
  assert.equal(res.ok, false);
  assert.match(res.error, /agents 服务不可用/);
  assert.equal(relay.calls.length, 0);
});
