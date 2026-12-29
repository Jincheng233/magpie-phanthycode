/**
 * 测试出站守卫：阻断任何真实外部网络调用（fetch / node:http(s) / node:net）。
 * 回环地址（127.0.0.1 / localhost / [::1]）与本机 Unix socket 放行，方便测试自建
 * loopback server。通过 --import ./tests/helpers/network-guard.mjs 在测试进程启动前注入。
 */
import http from "node:http"
import https from "node:https"
import net from "node:net"
import { syncBuiltinESMExports } from "node:module"

const realFetch = globalThis.fetch
let blocked = 0
let enabled = true

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"])
const HTTP_URL = /^https?:\/\//i
const LOCAL_SOCKET = /^(?:\/|\\\\|\.\/|\.\\)|[\\/]|\.sock(?:\d+)?$/i

function isLoopbackHost(host) {
  const raw = String(host ?? "").trim().replace(/^\[|\]$/g, "")
  if (!raw) return true // 未指定 host 时 Node 默认连 localhost
  if (LOOPBACK_HOSTS.has(raw.toLowerCase())) return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(raw)
}

function isLoopbackUrl(url) {
  if (url instanceof URL) return HTTP_URL.test(url.protocol) && isLoopbackHost(url.hostname)
  const text = typeof url === "string" ? url : url?.url ?? String(url ?? "")
  if (!HTTP_URL.test(text)) return false
  try {
    return isLoopbackHost(new URL(text).hostname)
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(text)
  }
}

function isLocalSocketPath(value) {
  const path = String(value ?? "")
  return Boolean(path) && LOCAL_SOCKET.test(path)
}

function deny(detail) {
  blocked += 1
  return new Error(`测试禁止真实网络：${String(detail).slice(0, 120)}（请注入 _options.fetch）`)
}

function requestDetail(first, second) {
  if (typeof first === "string" || first instanceof URL) return String(first)
  if (first && typeof first === "object") {
    return `${first.protocol ?? "http:"}//${first.hostname ?? first.host ?? "localhost"}${first.path ?? ""}`
  }
  return String(second ?? first ?? "")
}

function targetsLoopback(first, second) {
  const candidates = []
  if (typeof first === "string" || first instanceof URL) candidates.push(first)
  if (second && typeof second === "object" && !(second instanceof URL)) candidates.push(second)
  if (first && typeof first === "object" && !(first instanceof URL)) candidates.push(first)

  for (const candidate of candidates) {
    if (candidate instanceof URL || typeof candidate === "string") {
      if (candidate instanceof URL || HTTP_URL.test(candidate)) {
        if (!isLoopbackUrl(candidate)) return false
        continue
      }
      if (typeof candidate === "string" && !/^[^/:]+:\/\//.test(candidate)) {
        // 裸 host 形式（例如 "http.request({ path })" 之外的 host 参数）
        if (!isLoopbackHost(candidate)) return false
        continue
      }
    }
    if (candidate && typeof candidate === "object") {
      if (candidate.socketPath) {
        if (!isLocalSocketPath(candidate.socketPath)) return false
        continue
      }
      const host = candidate.hostname ?? candidate.host
      if (host !== undefined && !isLoopbackHost(host)) return false
    }
  }
  return true
}

function connectDetail(first, second) {
  if (typeof first === "number") return `net.connect(${first}, ${String(second ?? "localhost")})`
  if (typeof first === "string") return `net.connect(${first})`
  if (first && typeof first === "object") {
    return `net.connect(${first.host ?? first.hostname ?? first.path ?? "localhost"}:${first.port ?? ""})`
  }
  return `net.connect(${String(first ?? "")})`
}

function targetsLoopbackConnect(first, second) {
  if (typeof first === "number") return isLoopbackHost(second)
  if (typeof first === "string") {
    return isLocalSocketPath(first) || isLoopbackHost(first.split(":")[0])
  }
  if (first && typeof first === "object") {
    if (first.path) return isLocalSocketPath(first.path)
    return isLoopbackHost(first.host ?? first.hostname)
  }
  return true
}

function wrapRequest(mod, original) {
  return function guardedRequest(first, ...rest) {
    if (!enabled || targetsLoopback(first, rest[0])) return original.call(this, first, ...rest)
    throw deny(requestDetail(first, rest[0]))
  }
}

function wrapConnect(mod, original) {
  return function guardedConnect(first, ...rest) {
    if (!enabled || targetsLoopbackConnect(first, rest[0])) return original.call(this, first, ...rest)
    throw deny(connectDetail(first, rest[0]))
  }
}

const originals = {
  http: { request: http.request, get: http.get },
  https: { request: https.request, get: https.get },
  net: { connect: net.connect, createConnection: net.createConnection },
}

http.request = wrapRequest(http, originals.http.request)
http.get = wrapRequest(http, originals.http.get)
https.request = wrapRequest(https, originals.https.request)
https.get = wrapRequest(https, originals.https.get)
net.connect = wrapConnect(net, originals.net.connect)
net.createConnection = wrapConnect(net, originals.net.createConnection)
// 把内置 CJS 导出对象的补丁同步到已存在的 ESM 具名导入绑定（import { request } from "node:http"）
syncBuiltinESMExports()

globalThis.fetch = (input, init) => {
  if (!enabled || isLoopbackUrl(input)) return realFetch(input, init)
  const url = typeof input === "string" ? input : input?.url ?? String(input ?? "")
  throw deny(url)
}

export const guarded = { http, https, net }

export function allowNetwork() {
  enabled = false
  globalThis.fetch = realFetch
  http.request = originals.http.request
  http.get = originals.http.get
  https.request = originals.https.request
  https.get = originals.https.get
  net.connect = originals.net.connect
  net.createConnection = originals.net.createConnection
  syncBuiltinESMExports()
}

export function blockedCount() {
  return blocked
}

export function resetBlocked() {
  blocked = 0
}

process.on("exit", () => {
  if (blocked > 0) process.stderr.write(`[network-guard] 拦截了 ${blocked} 次真实网络调用\n`)
})
