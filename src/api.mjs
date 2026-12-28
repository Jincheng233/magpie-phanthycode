import { CODE_VALUES, CODES, baseHeaders, isLoginBroken, retryAfter } from "./http.mjs"
import { trustedUrlOf } from "./origin.mjs"
import { isAccountDisabled } from "./status.mjs"

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", url = "", body } = {}) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.url = url
    this.body = body
  }
}

export const TIMEOUT = { short: 10_000, long: 120_000, stream: 300_000 }

/**
 * 可重试的状态：限流与上游暂不可用。
 * **只对幂等方法重试**——`/v1/messages` 这类计费生成绝不自动重试（可能已经扣费）。
 */
const RETRYABLE_STATUS = new Set([429, 503])

/** 单次等待超过这个预算就不重试了，直接把 429/503 交给宿主自己去冷却 */
const RETRY_BUDGET_MS = 8_000

export function headersFor(auth = {}, extra = {}) {
  const headers = baseHeaders({ "content-type": "application/json" })
  const token = auth?.access || auth?.token || auth?.key
  if (token) headers.authorization = `Bearer ${token}`
  return Object.assign(headers, extra)
}

export async function read(res, url = "") {
  const text = await res.text()
  if (res.status >= 300 && res.status < 400) {
    const message = `上游返回 HTTP ${res.status} 重定向，已拒绝自动跟随`
    const body = { error: { code: CODES.upstreamUnavailable, message } }
    throw new ApiError(message, { status: 502, code: CODES.upstreamUnavailable, url, body })
  }
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(`返回的不是 JSON：${text.slice(0, 200)}`, { status: res.status, url })
  }
  if (!res.ok) {
    const rawCode = body?.error?.code ?? body?.code
    const upstreamCode = typeof rawCode === "string" ? rawCode.trim() : ""
    const code = KNOWN_CODES.has(upstreamCode) ? upstreamCode : errorCodeFor(res.status, body)
    const message =
      String(body?.error?.message ?? body?.message ?? body?.detail ?? "").trim() || `HTTP ${res.status}`
    const status = code === CODES.accountDisabled ? 403 : res.status
    throw Object.assign(new ApiError(message, { status, code, url, body }), {
      upstreamCode,
      vendorStatus: res.status,
      // 带上原始 Retry-After，交给调用方决定退避；read 本身不睡
      retryAfterRaw: res.headers?.get?.("retry-after") ?? null,
    })
  }
  return body
}

/**
 * 从错误上还原 Retry-After 并算出等待毫秒数。
 * 复用 http.mjs 的 retryAfter（已单测覆盖秒数 / HTTP-date / 1–60 秒钳制 / 5s→20s→20s 缺省退避）。
 */
export function retryDelayOf(error, attempt = 0) {
  const raw = error?.retryAfterRaw
  const response = raw == null
    ? null
    : { headers: { get: (key) => (String(key).toLowerCase() === "retry-after" ? raw : null) } }
  return retryAfter(response, attempt)
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    if (timer && typeof timer.unref === "function") timer.unref()
  })
}

const KNOWN_CODES = new Set(CODE_VALUES)

export function errorCodeFor(status, body) {
  const text = `${body?.error?.code ?? ""} ${body?.error?.message ?? ""} ${body?.message ?? ""}`.toLowerCase()
  if (isAccountDisabled(text)) return CODES.accountDisabled
  switch (Number(status)) {
    case 400:
      return /audit|risk|content.?policy|违规|风控/.test(text) ? CODES.auditBlocked : CODES.invalidRequest
    case 401:
      return CODES.sessionExpired
    case 402:
      return CODES.quotaExhausted
    case 403:
      if (/missing_or_expired_plan|no active plan|not subscribed|subscription required|plan_required/.test(text)) {
        return CODES.planRequired
      }
      return CODES.upstreamError
    case 404:
      return CODES.modelNotFound
    case 409:
      return CODES.concurrencyConflict
    case 429:
      return CODES.rateLimited
    case 501:
      return CODES.notImplemented
    case 504:
      return CODES.upstreamTimeout
    default:
      if (Number(status) >= 500) return CODES.upstreamUnavailable
      return CODES.invalidRequest
  }
}

export async function get(
  path,
  auth,
  { timeout = TIMEOUT.short, method = "GET", body, headers, fetchImpl = globalThis.fetch, signal, retries } = {},
) {
  const url = trustedUrlOf(path).href
  const verb = String(method).toUpperCase()
  // 幂等读（模型目录 / 额度 / profile / rewards）遇到 429、503 可以按 Retry-After 重试一次；
  // 计费生成与非幂等写（POST）永远只发一次。
  const maxRetries = verb === "GET" ? Math.max(0, Math.min(2, retries ?? 1)) : 0
  const send = async () => {
    const timeoutSignal = AbortSignal.timeout(timeout)
    const res = await fetchImpl(url, {
      method: verb,
      headers: headersFor(auth, headers),
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    })
    return read(res, url)
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send()
    } catch (error) {
      const aborted = signal?.aborted === true || error?.name === "AbortError" || error?.name === "TimeoutError"
      if (aborted || attempt >= maxRetries) throw error
      const status = Number(error?.vendorStatus ?? error?.status ?? 0)
      if (!RETRYABLE_STATUS.has(status)) throw error
      const wait = retryDelayOf(error, attempt)
      // 上游要求等太久就别耗着了：直接把 429/503 交给宿主，由它的冷却机制处理
      if (wait > RETRY_BUDGET_MS) throw error
      await sleep(wait)
    }
  }
}

export function asModelError(e, modelId = "") {
  if (!(e instanceof ApiError)) return e
  const looksLikeModel = /model|模型|not found|不存在|no access|未开通/i.test(String(e.message))
  if (looksLikeModel) {
    return Object.assign(
      new ApiError(e.message, { status: 404, code: CODES.modelNotFound, url: e.url, body: e.body }),
      { modelId },
    )
  }
  return e
}

export function asSignInExpired(message = "登录已失效") {
  return Object.assign(new Error(message), { signIn: "expired" })
}

export function isAuthFailure(e) {
  return e instanceof ApiError && isLoginBroken(e.status, e.body ?? e.message)
}

export function isQuotaRefusal(e) {
  if (!(e instanceof ApiError)) return false
  if (e.status === 402) return true
  return e.code === CODES.planRequired || e.code === CODES.quotaExhausted
}
