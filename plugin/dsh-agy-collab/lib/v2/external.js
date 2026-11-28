/**
 * dsh-agy-collab v2 — 进程外角色的唤醒通道（规格 §7.2 第 3 步、§10.1）
 *
 * 进程内三角色完全不经过 broker（§10.1）。只有 `carrier: 'external'` 的角色才走这里：
 * 把角色提示词与工作台路径打包成一次 `POST /relay`，broker 挂起等待 A 侧回执。
 *
 * 契约（§9.3 + §7.2）：
 *  - A 侧的产物一律落进 Workspace 的六个目录，回执 `content` 不承载结论；
 *    Host 读文件校验，不读回执散文。
 *  - `verdict` 只做透传，broker 不替 A 编。
 *  - dual 模式必须带 `cold: true`，回执必须带 `handledIn: 'subagent'`；
 *    回 `main` 或干脆不填，都判冷启违规。
 *
 * 本文件不 import 任何宿主包，fetch 与日志全部注入，便于单测。
 */

/** broker /relay 的默认超时（与 broker 侧 480_000 对齐）。 */
export const EXTERNAL_TIMEOUT_MS = 480_000;
export const EXTERNAL_TIMEOUT_MIN_MS = 10_000;
export const EXTERNAL_TIMEOUT_MAX_MS = 600_000;

/** 冷调用回执里唯一合法的 handledIn 值。 */
export const COLD_HANDLED_IN = 'subagent';

/** 客户端等 broker 的宽放：broker 自己会先超时，这里只防它连超时都没回。 */
const CLIENT_GRACE_MS = 5_000;

/**
 * 把调用方给的值夹到 broker 接受的范围里。
 * @param {unknown} value
 * @returns {number}
 */
export function clampExternalTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return EXTERNAL_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(n), EXTERNAL_TIMEOUT_MIN_MS), EXTERNAL_TIMEOUT_MAX_MS);
}

/**
 * @param {number} port
 * @returns {string}
 */
export function brokerRelayUrl(port = 18765) {
  const n = Number(port);
  const safe = Number.isInteger(n) && n > 0 && n <= 65535 ? n : 18765;
  return `http://127.0.0.1:${safe}/relay`;
}

/**
 * 唤醒一个进程外角色，等它把文件写完并回执。
 *
 * 返回值只有两种形状，调用方不需要猜：
 *  - `{ ok: true, requestId, role, verdict, handledIn, content, repliedAt }`
 *  - `{ ok: false, code, error }`，code ∈
 *    `unreachable | disabled | timeout | superseded | aborted | bad_response | cold_violation`
 *
 * @param {object} input
 * @param {object} input.payload externalWakePayload(...) 的结果（字段名对 broker）
 * @param {number} [input.port] broker 端口
 * @param {number} [input.timeoutMs]
 * @param {function} [input.fetchImpl]
 * @param {function} [input.log]
 * @returns {Promise<object>}
 */
export async function wakeExternalRole({
  payload,
  port = 18765,
  timeoutMs = undefined,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'bad_response', error: 'wakeExternalRole 需要 payload' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, code: 'unreachable', error: '运行环境没有 fetch，无法唤醒进程外角色' };
  }

  const wait = clampExternalTimeout(timeoutMs ?? payload?.timeoutMs);
  const url = brokerRelayUrl(port);
  // force: true 是必须的：v2 的开关真相在 state.json（§4.1），broker 自己那份 v1
  // 会话开关只是兼容残留，不能让它二次否决已经在 v2 里放行的任务。
  const body = { ...payload, force: true, timeoutMs: wait };

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), wait + CLIENT_GRACE_MS) : null;

  let raw;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await response.text();
    try {
      raw = JSON.parse(text);
    } catch {
      return {
        ok: false,
        code: 'bad_response',
        error: `总线返回的不是 JSON（HTTP ${response.status}）：${String(text).slice(0, 200)}`,
      };
    }
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'timeout' : 'unreachable',
      error: aborted
        ? `等待 ${payload?.role ?? '角色'} 回执超时（${Math.round(wait / 1000)}s）`
        : `连不上本地协作总线 ${url}：${String(error?.message ?? error)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (raw?.ok !== true) {
    if (raw?.disabled === true) return { ok: false, code: 'disabled', error: String(raw?.error ?? '协作开关处于关闭状态') };
    if (raw?.timeout === true) return { ok: false, code: 'timeout', error: String(raw?.error ?? '等待回执超时') };
    if (raw?.superseded === true) return { ok: false, code: 'superseded', error: String(raw?.error ?? '请求被同会话新请求顶掉') };
    if (raw?.aborted === true) return { ok: false, code: 'aborted', error: String(raw?.error ?? '请求连接断开') };
    return { ok: false, code: 'bad_response', error: String(raw?.error ?? '总线拒绝本次唤醒') };
  }

  const handledIn = raw.handledIn ?? raw.handled_in ?? null;
  if (payload.cold === true && handledIn !== COLD_HANDLED_IN) {
    // §7.2 第 3 步：冷调用靠 A 自述，自述 `main` 或不自述都是协议违规。
    // 这里不重试 —— 重试拿到的还是同一份上下文，只会把违规洗成"通过"。
    return {
      ok: false,
      code: 'cold_violation',
      error: `冷调用违规：回执的 handledIn 是 ${handledIn === null ? '（未填）' : `"${handledIn}"`}，dual 模式下必须是 "${COLD_HANDLED_IN}"`,
    };
  }

  log(`[v2] external wake ok role=${payload.role ?? '?'} requestId=${raw.requestId ?? '?'} handledIn=${handledIn ?? '(未填)'}`);
  return {
    ok: true,
    requestId: raw.requestId ?? null,
    role: raw.role ?? payload.role ?? null,
    verdict: raw.verdict ?? null,
    handledIn,
    content: String(raw.content ?? ''),
    repliedAt: raw.repliedAt ?? null,
  };
}
