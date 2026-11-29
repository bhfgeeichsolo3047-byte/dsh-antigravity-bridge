import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  shouldInjectCollabPrompt,
  shouldInjectV2CollabPrompt,
  buildV2CollabPrompt,
  collabPromptForContext,
} from '../../plugin/dsh-agy-collab/lib/index.js';
import { registerActorSession, resetActorSessions } from '../../plugin/dsh-agy-collab/lib/actor-sessions.js';

function ctxOf(sessionId, origin) {
  return { agent: { session: { header: { id: sessionId, ...(origin ? { origin } : {}) } } } };
}

// v2 默认开启，v1 提示词只在显式关掉 v2 时才注入。测 v1 语义的用例必须显式带上这个 env。
const V1_MODE = { env: { DSH_AGY_COLLAB_V2: '0' } };

test('插件自建角色不注入协作提示词（origin 不是 subagent，只能靠白名单）', () => {
  resetActorSessions();
  const enabled = () => true;
  const actor = 'agy-collab-planner-t-1-abcd1234';
  // 没有白名单时，它会被当成普通会话注入 —— 这正是规格 §6.9 要修的 bug
  assert.equal(shouldInjectCollabPrompt(ctxOf(actor), { enabledCheck: enabled, ...V1_MODE }), true);
  registerActorSession(actor);
  assert.equal(shouldInjectCollabPrompt(ctxOf(actor), { enabledCheck: enabled, ...V1_MODE }), false, '登记后必须跳过');
  // 普通用户会话照旧注入
  assert.equal(shouldInjectCollabPrompt(ctxOf('sess-1'), { enabledCheck: enabled, ...V1_MODE }), true);
  resetActorSessions();
});

test('v2 默认启用时 v1 协作提示词一律不注入；显式关掉才恢复 v1', () => {
  resetActorSessions();
  const enabled = () => true;
  // 默认（env 里没有该变量）：v2 是默认路径，v1 三铁律不注入
  assert.equal(shouldInjectCollabPrompt(ctxOf('sess-1'), { enabledCheck: enabled, env: {} }), false);
  // 显式写 1 也是 v2
  assert.equal(shouldInjectCollabPrompt(ctxOf('sess-1'), { enabledCheck: enabled, env: { DSH_AGY_COLLAB_V2: '1' } }), false);
  // 显式关掉（0/false/off/no）：v1 行为 100% 不变
  for (const value of ['0', 'false', 'off', 'no']) {
    assert.equal(
      shouldInjectCollabPrompt(ctxOf('sess-1'), { enabledCheck: enabled, env: { DSH_AGY_COLLAB_V2: value } }),
      true,
      `DSH_AGY_COLLAB_V2=${value} 应退回 v1`,
    );
  }
  resetActorSessions();
});

test('宿主子代理与关着的会话都不注入', () => {
  resetActorSessions();
  const enabled = () => true;
  assert.equal(shouldInjectCollabPrompt(ctxOf('sess-sub', 'subagent'), { enabledCheck: enabled, ...V1_MODE }), false);
  assert.equal(shouldInjectCollabPrompt(ctxOf('sess-1'), { enabledCheck: () => false, ...V1_MODE }), false);
  // 没有上下文时沿用 v1 语义：取不到 sessionId 就按全局开关决定（不改 v1 行为）。
  assert.equal(shouldInjectCollabPrompt(undefined, { enabledCheck: enabled, ...V1_MODE }), true);
  assert.equal(shouldInjectCollabPrompt(undefined, { enabledCheck: () => false, ...V1_MODE }), false);
  resetActorSessions();
});


// ===== v2 动态协作提示词（方案一）=====
const V2_MODE = { env: { DSH_AGY_COLLAB_V2: '1' } };

test('v2 会话开关开着时注入 v2 三角色提示词，关着时返空', () => {
  resetActorSessions();
  const on = { enabledCheck: () => true, ...V2_MODE };
  const off = { enabledCheck: () => false, ...V2_MODE };
  assert.equal(shouldInjectV2CollabPrompt(ctxOf('sess-1'), on), true);
  assert.equal(shouldInjectV2CollabPrompt(ctxOf('sess-1'), off), false);
  const text = collabPromptForContext(ctxOf('sess-1'), on);
  assert.match(text, /三角色协作模式已开启/);
  assert.match(text, /collab_start/);
  assert.match(text, /collab_submit_for_review/);
  assert.equal(collabPromptForContext(ctxOf('sess-1'), off), '');
  resetActorSessions();
});

test('v2 提示词也排除宿主子代理与插件自建 actor', () => {
  resetActorSessions();
  const on = { enabledCheck: () => true, ...V2_MODE };
  assert.equal(shouldInjectV2CollabPrompt(ctxOf('sess-sub', 'subagent'), on), false);
  const actor = 'agy-collab-planner-t-1-abcd1234';
  assert.equal(shouldInjectV2CollabPrompt(ctxOf(actor), on), true);
  registerActorSession(actor);
  assert.equal(shouldInjectV2CollabPrompt(ctxOf(actor), on), false);
  resetActorSessions();
});

test('开关后开：同一会话 collabPromptForContext 随开关变化（动态性）', () => {
  resetActorSessions();
  let enabled = false;
  const deps = { enabledCheck: () => enabled, ...V2_MODE };
  assert.equal(collabPromptForContext(ctxOf('sess-late'), deps), '');
  enabled = true; // 用户在看板里后开开关
  assert.match(collabPromptForContext(ctxOf('sess-late'), deps), /三角色协作模式已开启/);
  resetActorSessions();
});

test('v2 分流不复用 v1 三铁律文本（不出现 agy_collab_relay / 三铁律）', () => {
  resetActorSessions();
  const text = buildV2CollabPrompt();
  assert.doesNotMatch(text, /agy_collab_relay/);
  assert.doesNotMatch(text, /铁律/);
  resetActorSessions();
});
