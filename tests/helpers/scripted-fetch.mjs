/**
 * 测试夹具：脚本化 fetch、真实 AbortSignal 保真、上游异常响应样本与假时钟工具。
 *
 * 脚本化响应必须监听 init.signal：api.get / fetchWithTimeout 会传入
 * AbortSignal.any([callerSignal, AbortSignal.timeout(...)])，
 * 如果夹具忽略 signal，TimeoutError / 取消路径就只能靠手工伪造错误来测。
 */
export const INSTANT_SLEEP = async () => {}

export function abortErrorOf(signal) {
  const reason = signal?.reason
  if (reason instanceof Error && (reason.name === "AbortError" || reason.name === "TimeoutError")) return reason
  return new DOMException("The operation was aborted.", "AbortError")
}

/** 让脚本化 fetch 在 init.signal 取消时自动 reject（兼容 AbortSignal.any） */
export function signalAware(step, { onAbort } = {}) {
  return async (url, init = {}, call = {}) => {
    const signal = init?.signal
    if (signal?.aborted) throw abortErrorOf(signal)
    let listener = null
    const aborted = signal
      ? new Promise((_, reject) => {
        listener = () => {
          onAbort?.()
          reject(abortErrorOf(signal))
        }
        signal.addEventListener("abort", listener, { once: true })
      })
      : null
    try {
      const value = typeof step === "function" ? step(url, init, call) : step
      const result = aborted ? await Promise.race([Promise.resolve(value), aborted]) : await value
      if (signal?.aborted) throw abortErrorOf(signal)
      if (result instanceof Error) throw result
      return result
    } finally {
      if (signal && listener) signal.removeEventListener("abort", listener)
    }
  }
}

/**
 * 按顺序回放响应，并记下每次调用的 url / method / init / signal。
 * steps 用尽后复用最后一步；step 可为 Response、Error、或 (url, init, call) => Response|Promise|Error。
 */
export function scriptedFetch(steps = []) {
  const calls = []
  let aborted = 0
  const impl = (url, init = {}) => {
    const call = {
      url: String(url),
      method: String(init.method ?? "GET").toUpperCase(),
      init,
      signal: init?.signal,
    }
    calls.push(call)
    const index = Math.min(calls.length - 1, Math.max(0, steps.length - 1))
    return signalAware(steps[index], { onAbort: () => { aborted += 1 } })(call.url, call.init, call)
  }
  return { impl, calls, get aborted() { return aborted } }
}

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** SSE 错误帧（HTTP 200 + text/event-stream + event: error） */
export function sseErrorFrame({ event = "error", type = "rate_limit_error", message = "上游限流", status = 200 } = {}) {
  const payload = JSON.stringify({ type, error: { type, message } })
  return new Response(`event: ${event}\ndata: ${payload}\n\n`, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

/** HTML 错误页（非 JSON，用于覆盖 read() 的保守降级） */
export function htmlErrorPage(message = "Service Unavailable", status = 502) {
  const safe = String(message).replace(/[&<>"]/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]
  ))
  return new Response(`<!doctype html><html><body><h1>${safe}</h1></body></html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  })
}

/** HTTP 200 JSON 业务错误信封（HTTP 层成功、业务层失败） */
export function businessErrorEnvelope({
  code = "upstream_error",
  message = "业务处理失败",
  status = 200,
  data = null,
} = {}) {
  return jsonResponse({ success: false, code, message, data }, status)
}

/** 统一封装 node:test 的 mock.timers 启用与推进 */
export function useFakeTimers(t, apis = ["setTimeout"]) {
  t.mock.timers.enable({ apis })
  return {
    tick: (ms) => t.mock.timers.tick(ms),
    set: (now) => t.mock.timers.setTime(now),
    timers: t.mock.timers,
  }
}

/**
 * 在假时钟下运行一段异步代码：反复冲刷微任务并推进时钟，直到 promise 结束。
 * 用于覆盖插件内部 request() 的退避 sleep（调用方无法直接注入 sleep 的路径）。
 */
export async function withFakeTimers(t, run, { apis = ["setTimeout"], stepMs = 10_000, maxTicks = 20 } = {}) {
  const fake = useFakeTimers(t, apis)
  let settled = false
  const pending = Promise.resolve()
    .then(run)
    .finally(() => { settled = true })
  pending.catch(() => {})
  for (let i = 0; i < maxTicks && !settled; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    if (!settled) fake.tick(stepMs)
  }
  return pending
}
