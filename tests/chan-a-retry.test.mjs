import assert from "node:assert/strict"
import test from "node:test"

import { ApiError, get, retryDelayOf } from "../src/api.mjs"
import { retryAfter } from "../src/http.mjs"

const PATH = "/api/oauth/usage"

function reply(status, body = {}, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** 按顺序回放响应，并记下每次调用的 URL 与 method */
function scriptedFetch(steps) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method ?? "GET").toUpperCase() })
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]
    if (typeof step === "function") return step(url, init)
    if (step instanceof Error) throw step
    return step
  }
  return { impl, calls }
}

test("GET 命中 429 且 Retry-After 在预算内 → 按退避重试一次后成功", async () => {
  const { impl, calls } = scriptedFetch([
    reply(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "0" }),
    reply(200, { windows: [] }),
  ])
  const body = await get(PATH, { access: "token-429" }, { fetchImpl: impl })
  assert.deepEqual(body, { windows: [] })
  assert.equal(calls.length, 2, "只重试一次，绝不放大请求量")
  assert.equal(calls[0].method, "GET")
  assert.match(calls[0].url, /^https:\/\/code\.phanthy\.com\/api\/oauth\/usage$/)
})

test("GET 503 默认只重试一次，之后把错误交给宿主冷却", async () => {
  const { impl, calls } = scriptedFetch([
    reply(503, { error: { code: "upstream_unavailable", message: "busy" } }, { "retry-after": "0" }),
    reply(503, { error: { code: "upstream_unavailable", message: "busy" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(get(PATH, { access: "token-503" }, { fetchImpl: impl }), (error) => {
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
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: many.impl, retries: 99 }))
  assert.equal(many.calls.length, 3, "retries=99 也只允许再试 2 次")

  const none = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: none.impl, retries: 0 }))
  assert.equal(none.calls.length, 1, "retries=0 就一次都不重试")
})

test("计费生成（POST）绝不自动重试，哪怕上游回 429", async () => {
  const { impl, calls } = scriptedFetch([
    reply(429, { error: { code: "rate_limited" } }, { "retry-after": "0" }),
    reply(200, { ok: true }),
  ])
  await assert.rejects(
    get("/v1/messages", { access: "t" }, { fetchImpl: impl, method: "POST", body: { messages: [] } }),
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
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl }).then(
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
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl }).then(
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
  const error = await get(PATH, { access: "t" }, { fetchImpl: impl }).then(
    () => assert.fail("应该抛错"),
    (e) => e,
  )
  assert.equal(calls.length, 1)
  assert.equal(error.status, 502)
  assert.equal(error.code, "upstream_unavailable")
})

test("超时 / 取消不重试（换票与流式不能因为超时被再放一次）", async () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" })
  const { impl, calls } = scriptedFetch([timeout, reply(200, { ok: true })])
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: impl }), (error) => error.name === "TimeoutError")
  assert.equal(calls.length, 1)

  const controller = new AbortController()
  controller.abort()
  const aborted = scriptedFetch([
    () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" })
    },
  ])
  await assert.rejects(get(PATH, { access: "t" }, { fetchImpl: aborted.impl, signal: controller.signal }))
  assert.equal(aborted.calls.length, 1)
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
