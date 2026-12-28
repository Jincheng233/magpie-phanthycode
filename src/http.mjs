import os from "node:os"

import { isAccountDisabled, isModelUnserved } from "./status.mjs"
import { BASE_CLIENT_VERSION, dataUserAgent, resolveClientVersion } from "./client-version.mjs"

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  auditBlocked: "audit_blocked",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  concurrencyConflict: "concurrency_conflict",
  deviceBindingConflict: "device_binding_conflict",
  quotaExhausted: "quota_exhausted",
  planRequired: "plan_required",
  accountDisabled: "account_disabled",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
})

export const CODE_VALUES = Object.freeze(Object.values(CODES))

/**
 * 客户端版本：环境变量 → 本机官方客户端 PE 资源 → 内置基线（实测值，见 client-version.mjs）。
 * 模块加载时解析一次；进程内不变（改环境变量需重载插件）。
 */
const RESOLVED_CLIENT_VERSION = resolveClientVersion()

/** 当前生效的官方客户端版本，例："2.56.3" */
export const OFFICIAL_APP_VERSION = RESOLVED_CLIENT_VERSION.version

/** 版本来源："env" | "local" | "base"，出错时用来判断是不是被人为钉住了 */
export const OFFICIAL_APP_VERSION_SOURCE = RESOLVED_CLIENT_VERSION.source

/** 内置基线（离线可用值），与 OFFICIAL_APP_VERSION 分开导出，日志里能一眼看出是不是回落到基线 */
export const OFFICIAL_BASE_VERSION = BASE_CLIENT_VERSION

export const OFFICIAL_DATA_UA = dataUserAgent(OFFICIAL_APP_VERSION)

export const OFFICIAL_INFERENCE_UA = "claude-cli/2.1.92 (external, cli)"

export const OFFICIAL_UA = OFFICIAL_DATA_UA

export const OFFICIAL_CLIENT_SOURCE = "desktop"

/** 数据面 / 注册 / 换票要发的客户端版本（供 registration 等模块调用，避免各自硬编码） */
export function currentClientVersion() {
  return OFFICIAL_APP_VERSION
}

const MAX_IP_CANDIDATES = 4

function isUsableIpv4(address) {
  const text = String(address ?? "").trim()
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return false
  if (text.startsWith("127.")) return false
  if (text.startsWith("169.254.")) return false
  if (text.startsWith("0.")) return false
  return text !== "255.255.255.255"
}

/**
 * x-phanthy-cli-device 里的 ipCandidates。
 *
 * 官方客户端报的是本机 IPv4 列表；插件曾经把回环 / APIPA(169.254) 也带上，
 * 服务端看到「桌面端 + 只有 127.0.0.1」等于自报「这是个没联网的脚本」。
 * 这里只保留真实网卡的 IPv4，去重后按网卡顺序取前 4 个（不用 Set 排序，保持稳定）。
 */
export function deviceIpCandidates(interfaces = os.networkInterfaces()) {
  const out = []
  try {
    for (const rows of Object.values(interfaces ?? {})) {
      for (const row of rows ?? []) {
        // Node 18+ 是字符串 "IPv4"，更早是数字 4，两种都认
        const family = row?.family
        if (family !== "IPv4" && family !== 4 && family !== "4") continue
        if (row?.internal === true) continue
        const address = String(row?.address ?? "").trim()
        if (!isUsableIpv4(address)) continue
        if (out.includes(address)) continue
        out.push(address)
        if (out.length >= MAX_IP_CANDIDATES) return out
      }
    }
  } catch {
  }
  return out
}

export function officialDeviceHeader({
  platform = process.platform,
  arch = process.arch,
  release = os.release(),
  interfaces = os.networkInterfaces(),
  clientVersion = OFFICIAL_APP_VERSION,
} = {}) {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      platform: String(platform ?? ""),
      arch: String(arch ?? ""),
      osRelease: String(release ?? ""),
      cliVersion: String(clientVersion ?? ""),
      ipCandidates: deviceIpCandidates(interfaces),
    }),
    "utf8",
  ).toString("base64url")
}

// 设备头带的是「这台机器的网卡与版本」，官方客户端也是启动时生成一次。
// 但换成 VPN / 改出口后 IP 会变，长期不刷新就会出现「报的 IP 与实际出口不符」这种
// 最容易被风控记账的矛盾，所以这里做短 TTL 缓存（60s）而不是进程级永久缓存。
const DEVICE_HEADER_TTL_MS = 60_000
let deviceHeaderCache = { at: 0, header: "" }

export function defaultDeviceHeader({ now = Date.now } = {}) {
  const current = Number(now())
  if (deviceHeaderCache.header && current - deviceHeaderCache.at < DEVICE_HEADER_TTL_MS) {
    return deviceHeaderCache.header
  }
  deviceHeaderCache = { at: current, header: officialDeviceHeader() }
  return deviceHeaderCache.header
}

/** 测试用：清掉设备头缓存 */
export function resetDeviceHeaderCache() {
  deviceHeaderCache = { at: 0, header: "" }
}

export function baseHeaders(extra = {}) {
  return {
    "user-agent": OFFICIAL_UA,
    "x-app": "cli",
    "x-phanthy-client-source": OFFICIAL_CLIENT_SOURCE,
    "x-phanthy-client-version": OFFICIAL_APP_VERSION,
    "x-phanthy-cli-device": defaultDeviceHeader(),
    accept: "application/json",
    ...extra,
  }
}

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

export function errorResponse(message, status, code, extra = {}) {
  const text = String(message ?? "").trim() || "上游没有返回内容"
  const { signIn, ...headers } = extra
  return jsonResponse(
    { error: { message: text, type: code, code, status } },
    status,
    signIn ? { "x-magpie-sign-in": signIn, ...headers } : headers,
  )
}

export function upstreamError(message, status = 0) {
  const error = new Error(String(message ?? ""))
  if (status) error.status = status
  return error
}

export async function readBody(response) {
  try {
    const text = await response.text()
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      return { _text: text }
    }
  } catch {
    return {}
  }
}

export function errorText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body.slice(0, 400)
  const parts = []
  for (const key of ["errmsg", "message", "msg", "error_description", "error", "detail", "code"]) {
    const v = body[key]
    if (v == null || v === "") continue
    parts.push(typeof v === "object" ? JSON.stringify(v) : String(v))
  }
  if (!parts.length && body._text) {
    parts.push(String(body._text).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300))
  }
  return parts.join(" · ").slice(0, 400)
}

export async function readPrefix(res, limit = 65_536, { idleMs = 2000 } = {}) {
  const max = Number(limit)
  if (!res?.body || !Number.isFinite(max) || max <= 0) return ""
  let reader
  try {
    reader = res.body.getReader()
  } catch {
    return ""
  }
  const chunks = []
  let total = 0
  let timer = null
  const wait = Math.max(1, Number(idleMs) || 2000)
  // 空闲看门狗：每轮 read 与一个 idle Promise 竞争，只有真实 chunk 到达才进入下一轮（=续期）。
  // 首字节后 idle 不能让 403 换票探测（或整个推理请求）永久挂死。
  const idle = () => new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), wait)
    if (timer && typeof timer.unref === "function") timer.unref()
  })
  try {
    while (total < max) {
      const raced = await Promise.race([
        reader.read().then((r) => ({ r })),
        idle().then(() => ({ idle: true })),
      ])
      if (timer) { clearTimeout(timer); timer = null }
      if (raced.idle) break
      const { done, value } = raced.r
      if (done) break
      const buf = Buffer.from(value)
      const take = Math.min(buf.length, max - total)
      if (take > 0) chunks.push(buf.subarray(0, take))
      total += take
      if (take < buf.length) break
    }
  } catch {
  } finally {
    if (timer) clearTimeout(timer)
    try {
      void reader.cancel().catch(() => {})
    } catch {}
  }
  return Buffer.concat(chunks).toString("utf8")
}

export function abortSignal(signal, timeoutMs) {
  if (signal) return signal
  return Number(timeoutMs) > 0 ? AbortSignal.timeout(timeoutMs) : undefined
}

export function retryAfter(response, attempt = 0, { now = Date.now } = {}) {
  const header = response?.headers?.get?.("retry-after")
  const seconds = header == null
    ? NaN
    : /^\d+$/.test(header.trim())
      ? Number(header)
      : (Date.parse(header) - now()) / 1000
  const fallback = [5000, 20_000][attempt] ?? 20_000
  return Math.min(60_000, Math.max(1000, Number.isFinite(seconds) ? seconds * 1000 : fallback))
}

export function isLoginBroken(status, body) {
  const text = errorText(body).toLowerCase()
  if (isAccountDisabled(text)) return false
  if (Number(status) === 401) {
    const authish = /token|key|session|login|登录/.test(text)
    if (authish) return true
    return !isModelUnserved(text)
  }
  if (Number(status) === 403) return /not_logged_in|login|session|csrf|登录|未登录/.test(text)
  return false
}
