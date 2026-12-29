import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
const { clearHalt, markHalt } = await import("../src/account-halt.mjs")
const { _resetInflight } = await import("../src/production-auth.mjs")
const { readInstallation, saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair, importPublicKey, inferenceCanonical, verifyCanonical } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fingerprint } = await import("../src/credential.mjs")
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function verifyInferenceSignature(sent, body, authorization = sent.authorization,) {
  const token = String(sent["x-phanthy-desktop-session"] ?? "")
  const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
  const canonical = inferenceCanonical({
    method: "POST",
    pathname: "/v1/messages",
    timestamp: sent["x-phanthy-proof-timestamp"],
    nonce: sent["x-phanthy-proof-nonce"],
    body,
    authorization,
    inferenceToken: token,
    requestId: "",
    sessionId: sent["x-claude-code-session-id"],
  })
  return verifyCanonical(importPublicKey(payload.inference_public_key), canonical, sent["x-phanthy-proof-signature"])
}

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
      json({ access_token: "access-renewed", expires_in: 1800 }),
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
    .map((c) => JSON.parse(String(c.init.body)).events[0].event_name)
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

test("403→401 组合路径：403 换票轮换 inference 公钥后，401 重签仍由票内新公钥验过", async () => {
  const account = "acct-403-401-rotation"
  readyInstallation(account)
  const rotated = generateEd25519KeyPair()
  let messageCalls = 0
  const { calls, fetchImpl, hits } = server({
    "/v1/messages": () => {
      messageCalls += 1
      if (messageCalls === 1) {
        // 模拟 403 换票期间安装记录切换成新 inference 公私钥（闭包里的 installation 还是旧的）
        saveInstallation(account, {
          ...readInstallation(account),
          inferencePublicKey: rotated.publicKeyB64Url,
          inferencePrivateKey: rotated.privateKeyB64Url,
        })
        return json({ error: { code: "request_not_authorized", message: "lease expired" } }, 403)
      }
      if (messageCalls === 2) return json({ error: { code: "invalid_token", message: "access token expired" } }, 401)
      return json({ id: "msg_ok", type: "message" })
    },
    [SUMMARY_PATH]: () =>
      json({ desktop_inference_token: fakeInferenceToken({ inferencePublicKey: rotated.publicKeyB64Url, scope: "rotated" }) }),
    [TOKEN_PATH]: () =>
      json({ access_token: "access-renewed", expires_in: 1800 }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))
  const body = JSON.stringify({ model: "phanthy-fast", messages: [] })

  const res = await loader.fetch(MSG_URL, { method: "POST", body })
  assert.equal(res.status, 200)
  assert.equal(hits("/v1/messages"), 3)
  assert.equal(messageCalls, 3)
  assert.equal(hits(SUMMARY_PATH), 1)
  assert.equal(hits(TOKEN_PATH), 1)
  const resends = calls.filter((c) => c.path === "/v1/messages")
  const final = resends[2].init.headers
  assert.equal(final.authorization, "Bearer access-renewed")
  assert.equal(final["x-phanthy-desktop-session"], readInstallation(account).inferenceToken)
  assert.equal(
    verifyInferenceSignature(final, body, "Bearer access-renewed"),
    true,
    "401 重签必须用 403 换票轮换后的新公钥验过",
  )
})

test("403 换票票内公钥与安装记录失配时先换匹配票再重签", async () => {
  const account = "acct-403-key-mismatch"
  readyInstallation(account)
  const record = readInstallation(account)
  const foreign = generateEd25519KeyPair()
  let seq = 0
  let messageCalls = 0
  const { calls, fetchImpl } = server({
    "/v1/messages": () => {
      messageCalls += 1
      if (messageCalls === 1) {
        return json({ error: { code: "request_not_authorized", message: "lease expired" } }, 403)
      }
      return json({ ok: true })
    },
    [SUMMARY_PATH]: () => {
      seq += 1
      return json({
        desktop_inference_token: fakeInferenceToken({
          inferencePublicKey: seq === 1 ? foreign.publicKeyB64Url : record.inferencePublicKey,
          scope: `match-${seq}`,
        }),
      })
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))
  const body = JSON.stringify({ model: "phanthy-fast", messages: [] })

  const res = await loader.fetch(MSG_URL, { method: "POST", body })
  assert.equal(res.status, 200)
  assert.equal(seq, 2, "失配时必须先换一张与安装记录公钥匹配的票")
  assert.equal(messageCalls, 2, "匹配票换好后才重发推理请求")
  const sent = calls.filter((c) => c.path === "/v1/messages")[0].init.headers
  assert.equal(sent["x-phanthy-desktop-session"], readInstallation(account).inferenceToken)
  assert.equal(verifyInferenceSignature(sent, body), true)
})

test("默认 20s 冷却 / 45s 预算：换票次数与总时长收敛（不使用 PHANTHY_INFERENCE_COOLDOWN_MS=1）", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "pw-antiban-default-"))
  try {
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PHANTHY_ALLOW_DEVICE_REGISTER: "0",
      PHANTHY_DISABLE_PRODUCT_EVENTS: "1",
    }
    delete env.PHANTHY_INFERENCE_COOLDOWN_MS
    delete env.PHANTHY_INFERENCE_RETRY_BUDGET_MS
    const fileUrl = (rel) => new URL(rel, `file:///${join(process.cwd(), "index.mjs").replace(/\\/g, "/")}`).href
    const script = `
      import { mock } from "node:test"
      import assert from "node:assert/strict"
      mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 })
      const { PhanthyCodeAuthPlugin } = await import(${JSON.stringify(fileUrl("index.mjs"))})
      const { saveInstallation } = await import(${JSON.stringify(fileUrl("src/device-key.mjs"))})
      const { generateEd25519KeyPair } = await import(${JSON.stringify(fileUrl("src/proof.mjs"))})
      const { installationIdFromPublicKey } = await import(${JSON.stringify(fileUrl("src/installation-id.mjs"))})
      const { fakeInferenceToken } = await import(${JSON.stringify(fileUrl("tests/helpers/inference-token.mjs"))})
      const account = "acct-default-budget"
      const identity = generateEd25519KeyPair()
      const device = generateEd25519KeyPair()
      const inference = generateEd25519KeyPair()
      saveInstallation(account, {
        account,
        installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
        installationIdSource: "public_key",
        accountScope: "scope-default",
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
      })
      let summaryCalls = 0
      let messageCalls = 0
      const fetchImpl = async (url) => {
        const path = new URL(String(url)).pathname
        if (path === "/v1/messages") {
          messageCalls += 1
          return new Response(JSON.stringify({ error: { code: "request_not_authorized", message: "lease expired" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          })
        }
        if (path === "/api/oauth/activities/summary") {
          summaryCalls += 1
          return new Response(JSON.stringify({
            desktop_inference_token: fakeInferenceToken({ inferencePublicKey: inference.publicKeyB64Url, scope: "default-" + summaryCalls }),
          }), { status: 200, headers: { "content-type": "application/json" } })
        }
        return new Response("{}", { status: 404 })
      }
      const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
      const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "access-default", refresh: "refresh-default", uid: account }))
      const started = Date.now()
      const pending = loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: "{}" })
      let ticks = 0
      for (;;) {
        const settled = await Promise.race([
          pending.then(() => true, (error) => { throw error }),
          new Promise((resolve) => setImmediate(() => resolve(false))),
        ])
        if (settled) break
        mock.timers.tick(1_000)
        ticks += 1
        if (ticks > 60) throw new Error("重试循环没有收敛")
      }
      const res = await pending
      const elapsed = Date.now() - started
      assert.equal(res.status, 403)
      assert.equal(summaryCalls, 3, "默认 20s 冷却 / 45s 预算下应换 3 次票（旧的预留整段冷却只换 2 次）")
      assert.equal(messageCalls, 4)
      assert.ok(elapsed <= 45_000, "总时长不超过官方 lnr=45000")
      mock.timers.reset()
      console.log("default-budget-ok summary=" + summaryCalls + " elapsed=" + elapsed)
    `
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env,
      encoding: "utf8",
    })
    assert.match(output, /default-budget-ok summary=3/)
  } finally {
    rmSync(homeDir, { recursive: true, force: true })
  }
})

test("终局熔断覆盖产品事件 / models / authorize.callback / 后台出站；被动 usage 不触发设备注册", async () => {
  const account = "acct-halt-all"
  const callbackUid = fingerprint("scope-halt-all")
  readyInstallation(account)
  markHalt(account, { reason: "当前账户已被封禁" })
  markHalt(callbackUid, { reason: "当前账户已被封禁" })
  const { calls, fetchImpl, hits } = server({
    [TOKEN_PATH]: () => json({ access_token: "access-callback", refresh_token: "refresh-callback", expires_in: 1800 }),
    "/api/oauth/profile": () => json({ account: { uuid: "scope-halt-all", display_name: "Test User" } }),
  })
  try {
    const plugin = await PhanthyCodeAuthPlugin({}, {
      fetch: fetchImpl,
      isolatedLogin: async () => ({ ok: false }),
    })
    const getAuth = async () => authOf(account)
    await assert.rejects(() => plugin.auth.usage(getAuth), /终局/)
    await assert.rejects(() => plugin.auth.checkin(getAuth, { id: "phanthycode" }), /终局/)
    const models = await plugin.provider.models({ id: "phanthycode" }, { auth: authOf(account) })
    assert.ok(Object.keys(models).length > 0, "熔断后模型目录回落静态表，不阻塞 UI")
    assert.equal(hits(PRODUCT_EVENTS_PATH), 0, "熔断后产品事件零出站")
    assert.equal(calls.filter((c) => c.path === "/v1/messages").length, 0)

    const flow = await plugin.auth.methods[0].authorize({})
    const result = await flow.callback("code-from-halt-test")
    assert.equal(result.type, "success", "熔断不把登录回调伪装成失败")
    assert.equal(hits(PRODUCT_EVENTS_PATH), 0, "authorize.callback 熔断后不发 login_succeeded 事件")
  } finally {
    clearHalt(account)
    clearHalt(callbackUid)
  }
})

test("被动 usage 只读，打开额度卡片不再触发设备注册；主动刷新才补设备身份", async () => {
  const account = "acct-usage-passive"
  const { fetchImpl, hits, calls } = server({
    "/api/oauth/wallet": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/usage/summary": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/rewards": () => json({ wallet: { availablePoints: 100 }, daily: { server_date: "2026-12-29" } }),
    "/api/oauth/profile": () => json({ account: { uuid: "scope-usage-passive", display_name: "Test User" } }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => ({ type: "oauth", access: `access-${account}`, uid: account })

  await plugin.auth.usage(getAuth, { id: "phanthycode" })
  assert.equal(hits("/api/oauth/desktop-installations/register"), 0, "被动读额度不注册设备")
  assert.equal(hits(SUMMARY_PATH), 0, "被动读额度不签发推理票")

  const saved = process.env.PHANTHY_ALLOW_DEVICE_REGISTER
  try {
    process.env.PHANTHY_ALLOW_DEVICE_REGISTER = "1"
    await plugin.auth.usage(getAuth, { id: "phanthycode" }, { asked: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(hits("/api/oauth/desktop-installations/register") >= 1, `用户主动刷新时才补设备身份: ${calls.map((c) => c.path).join(",")}`)
  } finally {
    if (saved === undefined) delete process.env.PHANTHY_ALLOW_DEVICE_REGISTER
    else process.env.PHANTHY_ALLOW_DEVICE_REGISTER = saved
  }
})

test("A 路官方头：每请求 x-client-request-id + accept: application/json，流式带 X-Stainless-Helper-Method", async () => {
  const account = "acct-a-official-headers"
  readyInstallation(account)
  const { calls, fetchImpl } = server({ "/v1/messages": () => json({ ok: true }) })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  await loader.fetch(MSG_URL, {
    method: "POST",
    body: JSON.stringify({ model: "phanthy-fast", messages: [], stream: true }),
    headers: { accept: "text/event-stream", "x-phanthy-request": "req-official" },
  })
  await loader.fetch(MSG_URL, {
    method: "POST",
    body: JSON.stringify({ model: "phanthy-fast", messages: [] }),
    headers: { "x-client-request-id": "11111111-2222-4333-8444-555555555555" },
  })

  const messages = calls.filter((c) => c.path === "/v1/messages")
  const first = messages[0].init.headers
  const second = messages[1].init.headers
  assert.equal(first.accept, "application/json", "官方 OI6() 固定 accept，宿主 text/event-stream 不覆盖")
  assert.match(first["x-client-request-id"], UUID_RE)
  assert.notEqual(first["x-client-request-id"], first["x-phanthy-request"])
  assert.equal(first["x-request-id"], "req-official")
  assert.equal(first["x-stainless-helper-method"], "stream")
  assert.equal(first["x-phanthy-session"], first["x-claude-code-session-id"])
  assert.equal(second["x-stainless-helper-method"], undefined, "非流式请求不带 helper-method")
  assert.equal(second["x-client-request-id"], "11111111-2222-4333-8444-555555555555", "宿主带合法 UUID 时沿用")
  assert.notEqual(second["x-client-request-id"], second["x-phanthy-session"])
})

test("熔断后 403 循环零出站：终局封禁命中即停，不换票、不重发", async () => {
  const account = "acct-403-halt-loop"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/v1/messages": () =>
      json(
        { error: { code: "account_banned", message: "当前账户已被封禁，请加微信群联系客服处理" } },
        403,
      ),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 403)
  assert.equal(hits(SUMMARY_PATH), 0, "识别到终局封禁后不得再换票（refreshInferenceToken 零出站）")
  assert.equal(hits("/v1/messages"), 1, "终局封禁后不得重发原请求")
  const afterBan = hits("/v1/messages")
  await assert.rejects(() => loader.fetch(MSG_URL, { method: "POST", body: "{}" }), /终局/)
  assert.equal(hits("/v1/messages"), afterBan, "熔断期内 403 循环零出站")
  clearHalt(account)
})
