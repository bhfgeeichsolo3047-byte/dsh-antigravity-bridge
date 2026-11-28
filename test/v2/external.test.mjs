import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COLD_HANDLED_IN,
  EXTERNAL_TIMEOUT_MAX_MS,
  EXTERNAL_TIMEOUT_MS,
  EXTERNAL_TIMEOUT_MIN_MS,
  brokerRelayUrl,
  clampExternalTimeout,
  wakeExternalRole,
} from '../../plugin/dsh-agy-collab/lib/v2/external.js';

/** 造一个只回一次的 fetch：记录请求，按剧本返回。 */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const out = await handler({ url, init, body: JSON.parse(init.body) });
    if (out instanceof Error) throw out;
    return {
      status: out.status ?? 200,
      text: async () => (typeof out.text === 'string' ? out.text : JSON.stringify(out.json ?? {})),
    };
  };
  impl.calls = calls;
  return impl;
}

const basePayload = { role: 'planner', taskId: 't-1', workspace: '/w', sessionId: 's-1' };

test('clampExternalTimeout 夹到 broker 接受的范围', () => {
  assert.equal(clampExternalTimeout(undefined), EXTERNAL_TIMEOUT_MS);
  assert.equal(clampExternalTimeout('abc'), EXTERNAL_TIMEOUT_MS);
  assert.equal(clampExternalTimeout(-1), EXTERNAL_TIMEOUT_MS);
  assert.equal(clampExternalTimeout(1), EXTERNAL_TIMEOUT_MIN_MS);
  assert.equal(clampExternalTimeout(9_999_999), EXTERNAL_TIMEOUT_MAX_MS);
  assert.equal(clampExternalTimeout(60_000), 60_000);
});

test('brokerRelayUrl 对非法端口回落到 18765', () => {
  assert.equal(brokerRelayUrl(18765), 'http://127.0.0.1:18765/relay');
  assert.equal(brokerRelayUrl(0), 'http://127.0.0.1:18765/relay');
  assert.equal(brokerRelayUrl('nope'), 'http://127.0.0.1:18765/relay');
  assert.equal(brokerRelayUrl(70000), 'http://127.0.0.1:18765/relay');
  assert.equal(brokerRelayUrl(19000), 'http://127.0.0.1:19000/relay');
});

test('唤醒成功后按字段透传，并强制 force/timeoutMs', async () => {
  const fetchImpl = fakeFetch(() => ({
    json: { ok: true, requestId: 'req_1', role: 'planner', verdict: 'pass', handledIn: 'subagent', content: 'done', repliedAt: 123 },
  }));
  const res = await wakeExternalRole({ payload: basePayload, timeoutMs: 30_000, fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.requestId, 'req_1');
  assert.equal(res.verdict, 'pass');
  assert.equal(res.handledIn, 'subagent');
  assert.equal(res.content, 'done');
  // v2 的开关真相在 state.json，broker 那份 v1 会话开关不能二次否决
  assert.equal(fetchImpl.calls[0].body.force, true);
  assert.equal(fetchImpl.calls[0].body.timeoutMs, 30_000);
  assert.equal(fetchImpl.calls[0].body.sessionId, 's-1');
  assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:18765/relay');
});

test('未显式给 timeoutMs 时用 payload.timeoutMs', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: true, requestId: 'r' } }));
  await wakeExternalRole({ payload: { ...basePayload, timeoutMs: 20_000 }, fetchImpl });
  assert.equal(fetchImpl.calls[0].body.timeoutMs, 20_000);
});

test('协作开关关闭时回 disabled，不伪装成成功', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: false, disabled: true, error: '开关关着' } }));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'disabled');
  assert.match(res.error, /开关关着/);
});

test('总线超时回 timeout 并带上角色名', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: false, timeout: true, error: '等太久了' } }));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'timeout');
  assert.match(res.error, /等太久了/);
});

test('被同会话新请求顶掉时回 superseded', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: false, superseded: true } }));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'superseded');
});

test('连接断开回 aborted', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: false, aborted: true } }));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'aborted');
});

test('非 JSON 响应回 bad_response 并保留 HTTP 状态', async () => {
  const fetchImpl = fakeFetch(() => ({ status: 502, text: '<html>bad gateway</html>' }));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'bad_response');
  assert.match(res.error, /502/);
});

test('fetch 抛错回 unreachable', async () => {
  const fetchImpl = fakeFetch(() => new Error('ECONNREFUSED'));
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'unreachable');
  assert.match(res.error, /ECONNREFUSED/);
});

test('AbortError 判 timeout 而不是 unreachable', async () => {
  const fetchImpl = fakeFetch(() => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
  });
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl });
  assert.equal(res.code, 'timeout');
});

test('没有 fetch 时明确失败，不静默跳过', async () => {
  const res = await wakeExternalRole({ payload: basePayload, fetchImpl: null });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'unreachable');
  assert.match(res.error, /fetch/);
});

test('payload 缺失直接拒', async () => {
  const res = await wakeExternalRole({ payload: null, fetchImpl: async () => {} });
  assert.equal(res.code, 'bad_response');
});

test('cold 回执 handledIn=subagent 才算通过', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: true, requestId: 'r', handledIn: 'subagent' } }));
  const res = await wakeExternalRole({ payload: { ...basePayload, role: 'reviewer', cold: true }, fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.handledIn, COLD_HANDLED_IN);
});

test('cold 回执 handledIn=main 判冷启违规', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: true, requestId: 'r', handledIn: 'main' } }));
  const res = await wakeExternalRole({ payload: { ...basePayload, role: 'reviewer', cold: true }, fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'cold_violation');
  assert.match(res.error, /subagent/);
});

test('cold 回执没填 handledIn 同样判违规', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: true, requestId: 'r' } }));
  const res = await wakeExternalRole({ payload: { ...basePayload, role: 'reviewer', cold: true }, fetchImpl });
  assert.equal(res.code, 'cold_violation');
  assert.match(res.error, /未填/);
});

test('非 cold 时 handledIn=main 不判违规', async () => {
  const fetchImpl = fakeFetch(() => ({ json: { ok: true, requestId: 'r', handledIn: 'main' } }));
  const res = await wakeExternalRole({ payload: { ...basePayload, role: 'planner' }, fetchImpl });
  assert.equal(res.ok, true);
});
