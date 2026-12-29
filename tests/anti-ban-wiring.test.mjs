import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-antiban-", {
  env: {
    PHANTHY_ALLOW_DEVICE_REGISTER: "0",
    PHANTHY_INFERENCE_COOLDOWN_MS: "1",
    PHANTHY_TELEMETRY_TEST: "1",
  },
  unset: ["PHANTHY_PERSONA", "PHANTHY_DISABLE_PRODUCT_EVENTS"],
})

const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { clearHalt } = await import("../src/account-halt.mjs")
const { _resetInflight } = await import("../src/production-auth.mjs")
const { readInstallation, saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair, importPublicKey, inferenceCanonical, verifyCanonical } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { PRODUCT_EVENTS_PATH } = await import("../src/product-events.mjs")

beforeEach(() => {
  _resetInflight()
  delete process.env.PHANTHY_PERSONA
})

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function server(routes) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url))
    calls.push({ url: u.href, path: u.pathname, init })
    const handler = routes[u.pathname]
    if (typeof handler === "function") return handler(init, calls.length)
    if (handler) return handler
    return json({}, 404)
  }
  return { calls, fetchImpl, hits: (path) => calls.filter((c) => c.path === path).length }
}

function readyInstallation(account, extra = {}) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-antiban",
    registeredAt: 1,
    registrationStatus: 200,
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    inferenceToken: fakeInferenceToken({ inferencePublicKey: inference.publicKeyB64Url }),
    inferenceTokenAt: 1,
    ...extra,
  })
}

function authOf(account) {
  return {
    type: "oauth",
    access: `access-${account}`,
    refresh: `refresh-${account}`,
    uid: account,
  }
}

const MSG_URL = "https://code.phanthy.com/v1/messages"
const TOKEN_PATH = "/oauth/token"
const SUMMARY_PATH = "/api/oauth/activities/summary"

test("封禁文案触发 24h 终局熔断：后续 loader / usage / checkin / refresh 零出站", async () => {
  const account = "acct-ban-halt"
  readyInstallation(account)
  const { calls, fetchImpl } = server({
    "/v1/messages": () =>
      json({ error: { code: "account_banned", message: "当前账户已被封禁，请加微信群联系客服处理" } }, 403),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => authOf(account)

  try {
    const loader = await plugin.auth.loader(getAuth)
    const first = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
    assert.equal(first.status, 403)
    assert.equal(first.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(calls.filter((c) => c.path === "/v1/messages").length, 1)
    const afterBan = calls.length

    await assert.rejects(() => loader.fetch(MSG_URL, { method: "POST", body: "{}" }), /终局/)
    await assert.rejects(() => plugin.auth.usage(getAuth), /终局/)
    await assert.rejects(() => plugin.auth.checkin(getAuth, { id: "phanthycode" }), /终局/)
    await assert.rejects(() => plugin.auth.refresh(authOf(account)), /终局/)
    assert.equal(calls.length, afterBan, "熔断期内一条出站都不许发")
  } finally {
    clearHalt(account)
  }
})

test("403 request_not_authorized：严格 error.code、4 次换票上限、Retry-After 与 lease-reason 透传", async () => {
  const account = "acct-403-budget"
  readyInstallation(account)
  const inferencePublicKey = readInstallation(account).inferencePublicKey
  let seq = 0
  const { calls, fetchImpl, hits } = server({
    "/v1/messages": () =>
      json(
        { error: { code: "request_not_authorized", message: "lease expired" } },
        403,
        { "x-phanthy-lease-reason": "lease_expired", "retry-after": "1" },
      ),
    [SUMMARY_PATH]: () => {
      seq += 1
      return json({ desktop_inference_token: fakeInferenceToken({ inferencePublicKey, scope: `lease-${seq}` }) })
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-phanthy-lease-reason"), "lease_expired")
  assert.equal(hits("/v1/messages"), 5, "1 次原请求 + 官方 mnr=4 次换票重试")
  assert.ok(hits(SUMMARY_PATH) >= 4, "每次换票重试都要重新签发推理票")
  assert.ok(calls.length > 0)
})

test("403 正文只是提到 request_not_authorized 但 error.code 不同 → 不换票", async () => {
  const account = "acct-403-strict"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/v1/messages": () =>
      json({ error: { code: "other_error", message: "not request_not_authorized" } }, 403),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 403)
  assert.equal(hits(SUMMARY_PATH), 0, "不能靠正文子串模糊匹配触发换票")
  assert.equal(hits("/v1/messages"), 1)
})

test("401 桥内刷新 OAuth 并重签 canonical 原请求，只重试一次", async () => {
  const account = "acct-401-bridge"
  readyInstallation(account)
  const body = JSON.stringify({ model: "phanthy-fast", messages: [] })
  const { calls, fetchImpl, hits } = server({
    "/v1/messages": (init, n) => {
      if (n === 1) return json({ error: { code: "invalid_token", message: "access token expired" } }, 401)
      return json({ id: "msg_ok", type: "message" })
    },
    [TOKEN_PATH]: () =>
      json({ access_token: "access-renewed", refresh_token: "refresh-renewed-2", expires_in: 1800 }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body })
  assert.equal(res.status, 200)
  assert.equal(hits("/v1/messages"), 2)
  assert.equal(hits(TOKEN_PATH), 1, "并发/单次 401 只刷一次 OAuth")
  const second = calls.filter((c) => c.path === "/v1/messages")[1]
  assert.equal(second.init.headers.authorization, "Bearer access-renewed")
  const record = readInstallation(account)
  const canonical = inferenceCanonical({
    method: "POST",
    pathname: "/v1/messages",
    timestamp: second.init.headers["x-phanthy-proof-timestamp"],
    nonce: second.init.headers["x-phanthy-proof-nonce"],
    body,
    authorization: second.init.headers.authorization,
    inferenceToken: record.inferenceToken,
    requestId: "",
    sessionId: second.init.headers["x-claude-code-session-id"],
  })
  assert.equal(
    verifyCanonical(importPublicKey(record.inferencePublicKey), canonical, second.init.headers["x-phanthy-proof-signature"]),
    true,
    "重签必须覆盖刷新后的 authorization",
  )
})

test("clockSkewMs 持久化后参与证明时间戳（now - clockSkewMs）", async () => {
  const account = "acct-skew"
  readyInstallation(account, { clockSkewMs: 5_000 })
  const body = JSON.stringify({ model: "phanthy-fast", messages: [] })
  const { calls, fetchImpl } = server({ "/v1/messages": () => json({ ok: true }) })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  await loader.fetch(MSG_URL, { method: "POST", body })
  const sent = calls[0].init.headers
  const ts = Number(sent["x-phanthy-proof-timestamp"])
  assert.ok(ts <= Date.now() - 4_500, `时间戳必须减去 5s 偏移：${ts}`)
  const record = readInstallation(account)
  const canonical = inferenceCanonical({
    method: "POST",
    pathname: "/v1/messages",
    timestamp: sent["x-phanthy-proof-timestamp"],
    nonce: sent["x-phanthy-proof-nonce"],
    body,
    authorization: sent.authorization,
    inferenceToken: record.inferenceToken,
    requestId: "",
    sessionId: sent["x-claude-code-session-id"],
  })
  assert.equal(
    verifyCanonical(importPublicKey(record.inferencePublicKey), canonical, sent["x-phanthy-proof-signature"]),
    true,
  )
})

test("后台出站预算：连续 usage 不会无限打活动状态接口", async () => {
  const account = "acct-budget"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/api/oauth/wallet": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/usage/summary": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/rewards": () => json({ wallet: { availablePoints: 100 }, daily: { server_date: "2026-12-29" } }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => authOf(account)

  for (let i = 0; i < 12; i += 1) await plugin.auth.usage(getAuth, { id: "phanthycode" }, { asked: true })
  assert.ok(hits("/api/oauth/rewards") <= 6, `活动行预算应收敛请求数，实际 ${hits("/api/oauth/rewards")}`)
})

test("产品事件四类接线：daily_active / message_sent / api_request_failed 都上报", async () => {
  const account = "acct-telemetry"
  readyInstallation(account)
  let msgCount = 0
  const { calls, fetchImpl } = server({
    "/api/oauth/wallet": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/usage/summary": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/v1/messages": (init, n) => {
      msgCount += 1
      if (msgCount === 1) return json({ id: "msg_ok", type: "message" })
      return json({ error: { code: "bad_request", message: "invalid request" } }, 400)
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => authOf(account)
  await plugin.auth.usage(getAuth, { id: "phanthycode" }, { asked: true })
  const loader = await plugin.auth.loader(getAuth)
  await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  await loader.fetch(MSG_URL, { method: "POST", body: "{}" })

  const events = calls
    .filter((c) => c.path === PRODUCT_EVENTS_PATH)
    .map((c) => JSON.parse(String(c.init.body)).events[0].event)
  assert.ok(events.includes("app_daily_active"), "必须有每日活跃事件")
  assert.ok(events.includes("message_sent"), "必须有消息发送事件")
  assert.ok(events.includes("api_request_failed"), "必须有请求失败事件")
})

test("路线 B（PHANTHY_PERSONA=codeo）：UA/产品头/12 字段设备头自洽且零 proof 头", async () => {
  process.env.PHANTHY_PERSONA = "codeo"
  const account = "acct-codeo"
  const { calls, fetchImpl } = server({ "/v1/messages": () => json({ ok: true }) })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  const sent = calls[0].init.headers
  assert.equal(sent["user-agent"], "phanthy-codeo/0.2.23")
  assert.equal(sent["x-phanthy-product"], "phanthy_code")
  assert.equal(sent["x-phanthy-client-source"], "cli")
  assert.equal(sent["x-phanthy-client"], "cli")
  assert.match(sent["x-phanthy-request"], /^[0-9a-f-]{36}$/i)
  assert.equal(sent["x-phanthy-proof-signature"], undefined)
  assert.equal(sent["x-stainless-runtime-version"], undefined)
  const device = JSON.parse(Buffer.from(sent["x-phanthy-cli-device"], "base64url").toString("utf8"))
  assert.equal(Object.keys(device).length, 12, "B 路设备头是 12 字段 TZo()")
  assert.equal(device.cliVersion, "0.2.23")
})

test("chat.headers 只写进程内 UUID，不把宿主非 UUID sessionID 截断透传", async () => {
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: server({}).fetchImpl })
  const output = { headers: {} }
  await plugin["chat.headers"](
    { model: { providerID: "phanthycode" }, sessionID: "host-session-not-uuid" },
    output,
  )
  assert.match(
    output.headers["x-phanthycode-session"],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
})
