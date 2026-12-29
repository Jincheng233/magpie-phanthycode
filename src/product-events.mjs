import { TIMEOUT } from "./api.mjs"
import { BASE } from "./context.mjs"
import { OFFICIAL_UA } from "./http.mjs"
import { trustedUrlOf } from "./origin.mjs"

/**
 * 产品事件子集（2026-12-29 新增）。
 *
 * 官方桌面端经 `POST /api/phanthy_code/product_events` 上报 tengu_* 事件（1133 处埋点），
 * 失败时由 Rust IPC `upload_product_events` 代发，单条上限 65536 B，429 带 Retry-After。
 * 插件无法复刻全部埋点，但至少上报 4 个关键生命周期事件，避免服务端看到
 * 「有推理流量、零客户端事件」的额外画像矛盾。
 *
 * 设计约束：fail-silent、不重试、不阻塞主流程，可用 PHANTHY_DISABLE_PRODUCT_EVENTS=1 关闭。
 */

export const PRODUCT_EVENTS_PATH = "/api/phanthy_code/product_events"

export const MAX_EVENT_BYTES = 65_536

export const PRODUCT_EVENTS = Object.freeze({
  loginSucceeded: "login_succeeded",
  appDailyActive: "app_daily_active",
  messageSent: "message_sent",
  apiRequestFailed: "api_request_failed",
})

export function productEventsEnabled(env = process.env) {
  return String(env.PHANTHY_DISABLE_PRODUCT_EVENTS ?? "") !== "1"
}

export function buildProductEventPayload(name, { auth = {}, detail = {}, now = Date.now } = {}) {
  const token = String(auth?.access || auth?.token || auth?.key || "").trim()
  const payload = {
    event: String(name ?? ""),
    timestamp: Number(now()),
    ...(detail && typeof detail === "object" ? detail : {}),
  }
  return { token, payload }
}

export async function sendProductEvent(
  name,
  { auth = {}, detail = {}, fetchImpl = globalThis.fetch, timeout = TIMEOUT.telemetry, signal, now = Date.now } = {},
) {
  if (!productEventsEnabled()) return { sent: false, reason: "disabled" }
  if (typeof fetchImpl !== "function") return { sent: false, reason: "no_fetch" }
  const { token, payload } = buildProductEventPayload(name, { auth, detail, now })
  const body = JSON.stringify({ events: [payload] })
  if (Buffer.byteLength(body, "utf8") > MAX_EVENT_BYTES) return { sent: false, reason: "too_large" }

  const url = trustedUrlOf(PRODUCT_EVENTS_PATH, { base: BASE }).toString()
  const headers = {
    "content-type": "application/json",
    "user-agent": OFFICIAL_UA,
    accept: "application/json",
  }
  if (token) headers.authorization = `Bearer ${token}`
  else headers["x-product-anonymous"] = "1"

  const timeoutSignal = AbortSignal.timeout(timeout)
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    })
    if (res.status === 429) {
      const retryAfter = res.headers?.get?.("retry-after") ?? null
      await res.body?.cancel().catch(() => {})
      return { sent: false, reason: "rate_limited", retryAfter }
    }
    const status = res.status
    await res.body?.cancel().catch(() => {})
    if (!res.ok) return { sent: false, reason: `http_${status}` }
    return { sent: true, status }
  } catch (error) {
    return { sent: false, reason: String(error?.name ?? "network") }
  }
}

/** 不等待主流程：任何异常都吞掉，绝不影响登录 / 推理 / 额度 */
export function fireProductEvent(name, options) {
  try {
    return Promise.resolve(sendProductEvent(name, options)).catch(() => ({ sent: false, reason: "error" }))
  } catch {
    return Promise.resolve({ sent: false, reason: "error" })
  }
}
