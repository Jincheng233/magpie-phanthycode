// 回归：成功响应上限 / 非 JSON 分支登录判定与 Retry-After / 显式 authorization / 重试 sleep 不 unref。
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import {
  ApiError,
  MAX_SUCCESS_BODY_BYTES,
  get,
  headersFor,
  isAuthFailure,
  qrbDataHeaders,
  read,
  retryDelayOf,
} from "../src/api.mjs"
import { MAX_BODY_PREFIX_BYTES, readPrefixResult } from "../src/body-read.mjs"

const ROOT = fileURLToPath(new URL("../", import.meta.url))

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function htmlResponse(text, status, headers = {}) {
  return new Response(text, {
    status,
    headers: { "content-type": "text/html", ...headers },
  })
}

// ---------- 缺陷 1：成功响应 64KiB 截断 ----------

test("read()：89,921 字节合法 JSON（HTTP 200）完整解析，不再被 64KiB 截断", async () => {
  const fill = 89_921 - JSON.stringify({ data: "" }).length
  const body = JSON.stringify({ data: "x".repeat(fill) })
  assert.equal(Buffer.byteLength(body), 89_921, "构造正好 89,921 字节的合法 JSON")

  const parsed = await read(jsonResponse({ data: "x".repeat(fill) }), 200)
  assert.equal(parsed.data.length, fill, "成功路径按 4MiB 上限读取，正文完整")
})

test("read()：成功响应超过 4MiB 上限 → 明确报错，绝不伪装成 invalid_request", async () => {
  const payload = { data: "x".repeat(MAX_SUCCESS_BODY_BYTES + 1024) }
  const res = jsonResponse(payload, 200)
  await assert.rejects(
    () => read(res, "https://code.phanthy.com/api/phanthy_code/models"),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, "upstream_error", "超限是明确错误码，不是 invalid_request")
      assert.notEqual(error.code, "invalid_request")
      assert.equal(error.status, 502)
      assert.match(error.message, /超过 .* 字节上限/, "文案明确说明超限")
      return true
    },
  )
})

test("readPrefixResult：超限截断标记准确，恰好等于上限不算截断", async () => {
  const over = await readPrefixResult(new Response("x".repeat(2000)), 1024)
  assert.equal(over.bytes, 1024)
  assert.equal(over.truncated, true)

  const under = await readPrefixResult(new Response("x".repeat(500)), 1024)
  assert.equal(under.bytes, 500)
  assert.equal(under.truncated, false)

  const exact = await readPrefixResult(new Response("x".repeat(1024)), 1024)
  assert.equal(exact.bytes, 1024)
  assert.equal(exact.truncated, false, "恰好等于上限且流已结束，不算截断")
})

// ---------- 缺陷 2：非 JSON 分支丢弃 body 导致会话失效漏判 ----------

test("read()：HTML 登录页 401 → session_expired 且 isAuthFailure 为 true（不回显原文）", async () => {
  const secret = "UPSTREAM_SECRET_SHOULD_NOT_LEAK_9f8e7d"
  const res = htmlResponse(`<html><body>登录已失效，请重新登录 token=${secret}</body></html>`, 401)
  await assert.rejects(
    () => read(res, "https://code.phanthy.com/api/oauth/usage"),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.status, 401)
      assert.equal(error.code, "session_expired")
      assert.equal(isAuthFailure(error), true, "非 JSON 分支的登录失效判定生效")
      assert.equal(error.message.includes(secret), false, "不回显上游原文")
      assert.equal(JSON.stringify(error).includes(secret), false, "序列化也不泄露原文")
      return true
    },
  )
})

test("read()：非登录类 HTML 403 → 仍为 upstream_error，isAuthFailure 保持 false", async () => {
  const res = htmlResponse("<html><body>Cloudflare bot blocked</body></html>", 403)
  await assert.rejects(
    () => read(res, "https://code.phanthy.com/api/oauth/usage"),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, "upstream_error")
      assert.equal(isAuthFailure(error), false)
      return true
    },
  )
})

// ---------- 缺陷 3：非 JSON 分支丢 Retry-After ----------

test("read()：非 JSON 429 也带 retryAfterRaw，retryDelayOf 按 Retry-After 计算", async () => {
  const res = htmlResponse("<html>rate limited</html>", 429, { "retry-after": "60" })
  await assert.rejects(
    () => read(res, "https://code.phanthy.com/api/oauth/usage"),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, "rate_limited")
      assert.equal(error.retryAfterRaw, "60", "非 JSON 分支也保留原始 Retry-After")
      assert.equal(retryDelayOf(error), 60_000)
      return true
    },
  )
})

test("get()：429 Retry-After:60 超过重试预算 → 不重试，直接抛出（不再被缺省退避重试）", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return htmlResponse("<html>rate limited</html>", 429, { "retry-after": "60" })
  }
  await assert.rejects(
    () => get("/api/oauth/usage", { access: "t" }, { fetchImpl, retries: 1 }),
    (error) => error instanceof ApiError && error.code === "rate_limited",
  )
  assert.equal(calls, 1, "Retry-After:60 超过 8s 预算，不应重试")
})

test("get()：429 Retry-After:2 在预算内 → 重试一次后成功", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return calls === 1
      ? htmlResponse("<html>rate limited</html>", 429, { "retry-after": "2" })
      : jsonResponse({ ok: true })
  }
  const body = await get("/api/oauth/usage", { access: "t" }, { fetchImpl, retries: 1 })
  assert.deepEqual(body, { ok: true })
  assert.equal(calls, 2, "预算内的 Retry-After 正常触发重试")
})

// ---------- 缺陷 4：显式 authorization 被覆盖 / 空 Bearer 被删 ----------

test("headersFor：显式非空 authorization 一律原样保留，绝不被 token 覆盖", () => {
  const auth = { access: "AAA" }
  assert.equal(headersFor(auth, { authorization: "Basic xyz" }).authorization, "Basic xyz")
  assert.equal(headersFor(auth, { authorization: "Bearer custom-token" }).authorization, "Bearer custom-token")
  assert.equal(headersFor({}, { authorization: "Basic xyz" }).authorization, "Basic xyz")
  assert.equal(
    qrbDataHeaders(auth, { authorization: "Basic xyz" }).authorization,
    "Basic xyz",
    "granular 家族（attachBearer）同样保留显式头",
  )
})

test("headersFor：显式空 / 裸 Bearer 按既有不变式不外发，删后视同缺头再注入 token", () => {
  const auth = { access: "AAA" }
  assert.equal(headersFor(auth, { authorization: "Bearer " }).authorization, "Bearer AAA")
  assert.equal(headersFor(auth, { authorization: "" }).authorization, "Bearer AAA")
  assert.equal(headersFor({}, { authorization: "Bearer " }).authorization, undefined, "无 token 时不发空 Bearer")
  assert.equal(headersFor({}, { authorization: "" }).authorization, undefined)
})

test("headersFor：无显式头时才注入 token（catalog 2 / data 5 契约不变）", () => {
  assert.equal(headersFor({ access: "AAA" }, {}).authorization, "Bearer AAA")
  assert.equal(headersFor({ access: "AAA" }, {}, { family: "catalog" }).authorization, "Bearer AAA")
  assert.deepEqual(Object.keys(headersFor({ access: "AAA" }, {}, { family: "catalog" })).sort(), [
    "accept",
    "authorization",
  ])
  assert.deepEqual(Object.keys(headersFor({ access: "AAA" }, {})).sort(), [
    "accept",
    "authorization",
    "content-type",
    "user-agent",
    "x-app",
    "x-phanthy-client-source",
  ])
})

// ---------- 缺陷 5：重试 sleep 的 unref 导致进程静默退出 ----------

test("重试等待不 unref：无其它句柄时子进程仍完成重试（回归 unref 静默退出）", () => {
  const script = [
    'import { pathToFileURL } from "node:url"',
    'const { get } = await import(pathToFileURL(process.cwd() + "/src/api.mjs").href)',
    "let n = 0",
    "const fetchImpl = async () => {",
    "  n += 1",
    "  return n === 1",
    '    ? new Response("<html>rate limited</html>", { status: 429, headers: { "retry-after": "1" } })',
    '    : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })',
    "}",
    "try {",
    "  await get(\"/api/oauth/usage\", { access: \"t\" }, { fetchImpl, retries: 1 })",
    '  console.log("RETRIED:" + n)',
    "} catch (e) {",
    '  console.log("ERR:" + e.message + ":" + n)',
    "}",
  ].join("\n")
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15_000,
  })
  assert.equal(out.status, 0, `子进程应正常退出：${out.stderr}`)
  assert.match(out.stdout, /RETRIED:2/, "被 await 的重试等待必须保持进程存活并完成重试")
})

// ---------- 附带：错误路径前缀上限口径不变 ----------

test("readPrefix 默认上限仍为 64KiB（错误路径口径不变）", () => {
  assert.equal(MAX_BODY_PREFIX_BYTES, 64 * 1024)
  assert.equal(MAX_SUCCESS_BODY_BYTES, 4 * 1024 * 1024)
})
