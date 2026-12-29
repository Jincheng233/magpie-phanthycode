import assert from "node:assert/strict"
import test from "node:test"

import { ApiError, get, retryDelayOf } from "../src/api.mjs"
import { retryAfter } from "../src/http.mjs"
import {
  INSTANT_SLEEP,
  businessErrorEnvelope,
  htmlErrorPage,
  jsonResponse,
  scriptedFetch,
  sseErrorFrame,
} from "./helpers/scripted-fetch.mjs"

const PATH = "/api/oauth/usage"

const reply = (status, body = {}, headers = {}) => jsonResponse(body, status, headers)

test("GET 命中 429 且 Retry-After 在预算内 → 按退避重试一次后成功", async () => {
  const { impl, calls } = scriptedFetch([
    reply(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "0" }),
    reply(200, { windows: [] }),
  ])
  const waits = []
  const body = await get(PATH, { access: "token-429" }, { fetchImpl: impl, sleep: async (ms) => { waits.push(ms) } })
  assert.deepEqual(body, { windows: [] })
  assert.deepEqual(waits, [1000], "注入 sleep 后只记录退避，不真实等待")
  assert.equal(calls.length, 2, "只重试一次，绝不放大请求量")
  assert.equal(calls[0].method, "GET")
  assert.match(calls[0].url, /^https:\/\/code\.phanthy\.com\/api\/oauth\/usage$/)
  assert.equal(calls.every((c) => Boolean(c.signal)), true, "每次请求都带真实 AbortSignal")
})

test("GET 503 默认只重试一次，之后把错误交给宿主冷却", async () => {
  const { impl, calls } = scriptedFetch([
    reply(503, { error: { code: "upstream_unavailable", message: "busy" } }, { "retry-after": "0" }),
    reply(503, { error: { code: "upstream_unavailable", message: "busy" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(get(PATH, { access: "token-503" }, { fetchImpl: impl, sleep: INSTANT_SLEEP }), (error) => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 503)
    assert.equal(error.retryAfterRaw, "0")
    return true
  })
  assert.equal(calls.length, 2, "默认 retries=1 ⇒ 最多两次尝试")
})

test("retries 参数被钳在 0..2，不能无限重试", async () => {
  const many = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: many.impl, retries: 99, sleep: INSTANT_SLEEP }))
  assert.equal(many.calls.length, 3, "retries=99 也只允许再试 2 次")

  const none = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: none.impl, retries: 0, sleep: INSTANT_SLEEP }))
  assert.equal(none.calls.length, 1, "retries=0 就一次都不重试")
})

test("计费生成（POST）绝不自动重试，哪怕上游回 429", async () => {
  const { impl, calls } = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(
    get("/v1/messages", { access: "t" }, {
      fetchImpl: impl,
      method: "POST",
      body: { messages: [] },
      sleep: INSTANT_SLEEP,
    }),
    (error) => error.status === 429,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, "POST")
})

test("上游要求等太久（> 8 秒预算）就不自己耗，直接把 429 交出去", async () => {
  const { impl, calls } = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "30" }),
    reply(200, { ok: true }),
  ])
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl, sleep: INSTANT_SLEEP }).then(
    () => assert.fail("应该抛错"),
    (e) => e,
  )
  assert.equal(calls.length, 1)
  assert.equal(error.retryAfterRaw, "30")
  assert.equal(retryDelayOf(error), 30_000)
})

test("非 429/503 的错误不重试，且 retryAfterRaw 为 null", async () => {
  const { impl, calls } = scriptedFetch([
    reply(400, { error: { code: "invalid_request", message: "bad" } }),
    reply(200, { ok: true }),
  ])
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl, sleep: INSTANT_SLEEP }).then(
    () => assert.fail("应该抛错"),
    (e) => e,
  )
  assert.equal(calls.length, 1)
  assert.equal(error.status, 400)
  assert.equal(error.retryAfterRaw, null)
  // 没有 Retry-After 时按官方缺省退避 5s → 20s → 20s
  assert.equal(retryDelayOf(error, 0), 5_000)
  assert.equal(retryDelayOf(error, 1), 20_000)
  assert.equal(retryDelayOf(error, 2), 20_000)
})

test("3xx 一律转 502 upstream_unavailable，且不跟随、不重试", async () => {
  const { impl, calls } = scriptedFetch([reply(302, { error: { message: "go" } }, { location: "https://evil.example" })])
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl, sleep: INSTANT_SLEEP }).then(
    () => assert.fail("应该抛错"),
    (e) => e,
  )
  assert.equal(calls.length, 1)
  assert.equal(error.status, 502)
  assert.equal(error.code, "upstream_unavailable")
})

test("超时 / 取消不重试（脚本化响应监听真实 AbortSignal，而非手工伪造错误）", async () => {
  // 显式 ref'd 定时器 + 真实 AbortSignal（Node 22 的 AbortSignal.timeout 定时器不保活事件循环），
  // scriptedFetch 的 signalAware 自动 reject TimeoutError
  const timedOut = scriptedFetch([() => new Promise(() => {})])
  const timeoutController = new AbortController()
  const timeoutTimer = setTimeout(
    () => timeoutController.abort(new DOMException("The operation timed out.", "TimeoutError")),
    10,
  )
  await assert.rejects(
    get(PATH, { access: "t" }, {
      fetchImpl: timedOut.impl,
      signal: timeoutController.signal,
      sleep: INSTANT_SLEEP,
    }),
    (error) => error.name === "TimeoutError",
  ).finally(() => clearTimeout(timeoutTimer))
  assert.equal(timedOut.calls.length, 1)
  assert.equal(timedOut.aborted, 1)
  assert.equal(timedOut.calls[0].signal.aborted, true, "fetch 收到的是真实已取消的复合 signal")

  // 调用方主动取消：AbortController → AbortSignal.any → fetch signal
  const controller = new AbortController()
  const cancelled = scriptedFetch([() => new Promise(() => {})])
  const pending = get(PATH, { access: "t" }, {
    fetchImpl: cancelled.impl,
    signal: controller.signal,
    sleep: INSTANT_SLEEP,
  })
  assert.equal(cancelled.calls.length, 1, "首次请求已发出")
  controller.abort()
  await assert.rejects(pending, (error) => error.name === "AbortError")
  assert.equal(cancelled.calls.length, 1)
  assert.equal(cancelled.aborted, 1)
  assert.equal(cancelled.calls[0].signal.aborted, true)
})

test("上游异常响应夹具：SSE 错误帧 / HTML 错误页 / 200 JSON 业务错误信封保真", async () => {
  const sse = scriptedFetch([sseErrorFrame({ message: "SECRET_SSE_RATE_LIMIT" })])
  await assert.rejects(
    get(PATH, { access: "t" }, { fetchImpl: sse.impl, sleep: INSTANT_SLEEP }),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.status, 200)
      assert.equal(error.message.includes("SECRET_SSE_RATE_LIMIT"), false, "非 JSON 不回显上游原文")
      return true
    },
  )
  assert.equal(sse.calls.length, 1)

  const html = scriptedFetch([htmlErrorPage("SECRET_HTML_SERVICE_UNAVAILABLE", 502)])
  await assert.rejects(
    get(PATH, { access: "t" }, { fetchImpl: html.impl, sleep: INSTANT_SLEEP }),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.status, 502)
      assert.equal(error.message.includes("SECRET_HTML_SERVICE_UNAVAILABLE"), false)
      return true
    },
  )
  assert.equal(html.calls.length, 1)

  const envelope = businessErrorEnvelope({ code: "upstream_error", message: "业务处理失败" })
  const body = await get(PATH, { access: "t" }, {
    fetchImpl: scriptedFetch([envelope]).impl,
    sleep: INSTANT_SLEEP,
  })
  assert.equal(body.success, false, "HTTP 200 业务错误信封由业务层识别，api.get 不伪造 HTTP 错误")
  assert.equal(body.code, "upstream_error")
})

test("retryDelayOf 支持 HTTP-date 形式的 Retry-After，并钳在 1–60 秒", () => {
  const soon = new Date(Date.now() + 10_000).toUTCString()
  const dated = retryDelayOf({ retryAfterRaw: soon }, 0)
  assert.ok(dated > 8_000 && dated <= 10_000, `HTTP-date 应换算成剩余毫秒，实得 ${dated}`)
  assert.equal(retryDelayOf({ retryAfterRaw: "0" }), 1_000)
  assert.equal(retryDelayOf({ retryAfterRaw: "600" }), 60_000)
  assert.equal(retryDelayOf({ retryAfterRaw: "bogus" }, 0), 5_000)
  assert.equal(retryDelayOf(null, 0), 5_000)
  // 与 http.mjs 的 retryAfter 同源：同一个 header 两类入口算出同一个数
  const response = { headers: { get: (key) => (String(key).toLowerCase() === "retry-after" ? "12" : null) } }
  assert.equal(retryAfter(response, 0), 12_000)
  assert.equal(retryDelayOf({ retryAfterRaw: "12" }, 0), retryAfter(response, 0))
})
