/**
 * 运行时加固回归（审计缺陷 1–9 的黑盒探针，全部注入假 fetch、network-guard 下跑）。
 *
 * 覆盖：
 *   1. 401 桥内刷新失败 → 交回 401 + x-magpie-sign-in: kept（不裸 401）
 *   2. refresh_token 轮换 → 不桥内重试，交回 kept 401 交宿主落库
 *   3. 熔断后带 Bearer 出站路径（loader.send / refreshInferenceToken / identify）闸门
 *   4. activity.status() 如实上报 HTTP 错误；checkin 错误不误发 claim
 *   5. 签到只读一次状态（无重复 GET），资格门收敛到 claim 内部 before
 *   6. usage 超时真正中断上游 fetch（signal 透传到 usage 组装路径）
 *   7. activityCache 按账号清除；refreshCooldown 负缓存生效
 *   8. usage 鉴权失败带 signIn:"expired"；推理首字节超时与 x-stainless-timeout 对齐
 *   9. referralFetchedFor 抓成功后再置位（失败不残留）
 */
import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-runtime-", {
  env: {
    PHANTHY_ALLOW_DEVICE_REGISTER: "0",
    PHANTHY_INFERENCE_COOLDOWN_MS: "1",
    PHANTHY_TELEMETRY_TEST: "1",
  },
  unset: ["PHANTHY_PERSONA", "PHANTHY_DISABLE_PRODUCT_EVENTS"],
})

const { PhanthyCodeAuthPlugin, _internal } = await import("../index.mjs")
const { clearHalt, markHalt } = await import("../src/account-halt.mjs")
const { _resetInflight } = await import("../src/production-auth.mjs")
const { readInstallation, saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair, inferenceCanonical } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fingerprint } = await import("../src/credential.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { officialSdkHeaders } = await import("../src/http.mjs")
const { buildUsageReport } = await import("../src/usage-windows.mjs")
const { createDailyActivity } = await import("../src/activity.mjs")
const { createInviteSourceStore } = await import("../src/invite-source.mjs")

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
    accountScope: `scope-${account}`,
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
  return { type: "oauth", access: `access-${account}`, refresh: `refresh-${account}`, uid: account }
}

const MSG_URL = "https://code.phanthy.com/v1/messages"
const TOKEN_PATH = "/oauth/token"

// ── 缺陷 1 & 2：401 桥内刷新 ─────────────────────────────────────────────────

test("缺陷1：桥内刷新网络错误 → 交回 401 + x-magpie-sign-in: kept，不裸 401", async () => {
  const account = "rh-401-neterr"
  readyInstallation(account)
  const { calls, fetchImpl, hits } = server({
    "/v1/messages": () => json({ error: { code: "invalid_token", message: "access token expired" } }, 401),
    [TOKEN_PATH]: () => {
      throw new Error("network down")
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "刷新失败必须带 kept，不能把账号直接标失效")
  assert.equal(hits("/v1/messages"), 1, "刷新失败不再重发原请求")
  assert.equal(hits(TOKEN_PATH), 1, "只尝试一次 OAuth 刷新")
})

test("缺陷2：refresh_token 轮换 → 不桥内重试，交回 kept 401 交宿主落库", async () => {
  const account = "rh-401-rotate"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/v1/messages": () => json({ error: { code: "invalid_token", message: "access token expired" } }, 401),
    [TOKEN_PATH]: () =>
      json({ access_token: "access-new", refresh_token: "refresh-rotated", expires_in: 1800 }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(hits("/v1/messages"), 1, "refresh 轮换后不做桥内重试（新 refresh 无写回通道）")
  assert.equal(hits(TOKEN_PATH), 1)
})

test("401 桥内刷新成功（refresh 未轮换）→ 用新 access 重发一次", async () => {
  const account = "rh-401-ok"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/v1/messages": (init, n) => (n === 1 ? json({ error: { code: "invalid_token", message: "expired" } }, 401) : json({ id: "ok", type: "message" })),
    [TOKEN_PATH]: () =>
      json({ access_token: "access-new", refresh_token: "refresh-fixed", expires_in: 1800 }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "access-fixed", refresh: "refresh-fixed", uid: account }))

  const res = await loader.fetch(MSG_URL, { method: "POST", body: "{}" })
  assert.equal(res.status, 200)
  assert.equal(hits("/v1/messages"), 2)
  assert.equal(hits(TOKEN_PATH), 1)
})

// ── 缺陷 3：熔断后带 Bearer 出站闸门 ────────────────────────────────────────

test("缺陷3：预置终局熔断 → loader.fetch 零出站，refresh/send 闸门生效", async () => {
  const account = "rh-halt-loader"
  readyInstallation(account)
  markHalt(account, { reason: "当前账户已被封禁" })
  const { calls, fetchImpl } = server({
    "/v1/messages": () => json({ ok: true }),
    [TOKEN_PATH]: () => json({ access_token: "a", refresh_token: "r", expires_in: 1800 }),
  })
  try {
    const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
    const loader = await plugin.auth.loader(async () => authOf(account))
    await assert.rejects(() => loader.fetch(MSG_URL, { method: "POST", body: "{}" }), /终局/)
    assert.equal(calls.length, 0, "熔断期内连一次带 Bearer 的出站都不许发")
  } finally {
    clearHalt(account)
  }
})

test("缺陷3：粘贴令牌登录的 identify() 在熔断后不发 profile（登录三路闸门）", async () => {
  const access = "access-token-halt-identify-0123456789"
  markHalt(fingerprint(access), { reason: "当前账户已被封禁" })
  const { calls, fetchImpl } = server({
    "/api/oauth/profile": () => json({ account: { uuid: "scope-x", display_name: "U" } }),
  })
  try {
    const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
    const result = await plugin.auth.methods[2].authorize({ credential: access })
    assert.equal(result.type, "failed", "熔断后 identify 抛错，登录回调如实失败")
    assert.equal(calls.filter((c) => c.path === "/api/oauth/profile").length, 0, "identify 不再带 Bearer 出站")
  } finally {
    clearHalt(fingerprint(access))
  }
})

// ── 缺陷 4 & 5：活动状态与签到资格门 ───────────────────────────────────────

test("缺陷4：activity.status() 对 HTTP 401 如实返回 failed，不吞成 ok", async () => {
  const request = async () => ({ status: 401, body: { error: { code: "unauthorized", message: "no" } } })
  const daily = createDailyActivity({ request })
  const st = await daily.status({ access: "a" }, { installationId: "inst", sign: () => "s" })
  assert.equal(st.outcome, "failed")
  assert.equal(st.status, 401)
})

test("缺陷4/5：rewards 401 时 claim 不发 POST，走 failed 出口", async () => {
  const request = async (opts) => {
    if (opts.path === "/api/oauth/rewards?type=daily_login") return { status: 401, body: { error: { code: "unauthorized" } } }
    return { status: 200, body: {} }
  }
  const daily = createDailyActivity({ request })
  const result = await daily.claim({ access: "a" }, { installationId: "inst", sign: () => "s" })
  assert.equal(result.outcome, "failed")
  assert.equal(result.status, 401)
})

test("缺陷5：checkin 只读一次状态（无重复 GET），资格门收敛到 claim 内部", async () => {
  const account = "rh-checkin-once"
  readyInstallation(account)
  const { fetchImpl, hits } = server({
    "/api/oauth/rewards": () => json({ wallet: { availablePoints: 100 }, daily: { server_date: "2026-12-30" } }),
    "/api/oauth/activities/daily-login/claim": () =>
      json({ wallet: { availablePoints: 130 }, bills: [{ bill_id: "b1", points: 30, reasonCode: "daily_login", status: "granted", grantedAt: new Date().toISOString() }] }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => authOf(account)

  const result = await plugin.auth.checkin(getAuth, { id: "phanthycode" })
  assert.equal(result.outcome, "claimed")
  assert.equal(hits("/api/oauth/rewards"), 1, "状态只读一次，不再与 claim 内部 before 重复")
  assert.equal(hits("/api/oauth/activities/daily-login/claim"), 1)
})

// ── 缺陷 6：usage 超时真正中断上游 ──────────────────────────────────────────

test("缺陷6：buildUsageReport 把 signal 透传到 fetchWallet/fetchUsageSummary", async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    const path = new URL(String(url)).pathname
    seen.push({ path, aborted: Boolean(init?.signal?.aborted) })
    // 已取消的 signal 必须让上游请求立即失败，而不是继续挂起。
    if (init?.signal?.aborted) {
      const err = new Error("aborted")
      err.name = "AbortError"
      throw err
    }
    return new Promise(() => {})
  }
  const controller = new AbortController()
  controller.abort()
  const p = buildUsageReport({
    auth: { access: "a" },
    fetchImpl,
    signal: controller.signal,
  })
  await assert.rejects(() => p)
  assert.equal(seen.length, 2, "钱包与套餐两个上游请求都要收到 signal")
  assert.ok(seen.every((s) => s.aborted === true), "外层取消必须真正中断上游请求")
})

// ── 缺陷 7：缓存淘汰与按账号清除 ───────────────────────────────────────────

test("缺陷7：checkin 的 activityCache 按账号清除，不误清其它账号", async () => {
  const accountA = "rh-cache-a"
  const accountB = "rh-cache-b"
  readyInstallation(accountA)
  readyInstallation(accountB)
  let rewardsHits = 0
  const { fetchImpl } = server({
    "/api/work/rewards": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/usage/summary": () => json({ wallet: { availablePoints: 100, totalPoints: 200 } }),
    "/api/oauth/rewards": () => {
      rewardsHits += 1
      return json({ wallet: { availablePoints: 100 }, daily: { server_date: "2026-12-30" } })
    },
    "/api/oauth/activities/daily-login/claim": () => json({ wallet: { availablePoints: 130 } }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })

  await plugin.auth.usage(async () => authOf(accountA), { id: "phanthycode" }, { asked: true })
  await plugin.auth.checkin(async () => authOf(accountB), { id: "phanthycode" })
  const rewardsAfterCheckin = rewardsHits
  await plugin.auth.usage(async () => authOf(accountA), { id: "phanthycode" }, { asked: true })

  assert.equal(
    rewardsHits,
    rewardsAfterCheckin,
    "checkin(B) 的缓存清除只作用于 B，A 的活动缓存不能被整表清空",
  )
})

test("缺陷7：refreshCooldown 负缓存生效（429 后同 refresh 退避内不再打 /oauth/token）", async () => {
  const account = "rh-refresh-cooldown"
  readyInstallation(account)
  let tokenHits = 0
  const { fetchImpl } = server({
    [TOKEN_PATH]: () => {
      tokenHits += 1
      return json({ error: { code: "rate_limited", message: "slow down" } }, 429)
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  await assert.rejects(() => plugin.auth.refresh(authOf(account)))
  const tokenHitsAfterFirst = tokenHits
  await assert.rejects(() => plugin.auth.refresh(authOf(account)), /退避|限流/)
  assert.equal(tokenHits, tokenHitsAfterFirst, "退避窗口内第二次 refresh 不再打 /oauth/token")
})

// ── 缺陷 8：契约偏差 ───────────────────────────────────────────────────────

test("缺陷8：usage 鉴权失败返回 signIn:\"expired\"", async () => {
  const account = "rh-usage-auth"
  readyInstallation(account)
  const { fetchImpl } = server({
    "/api/work/rewards": () => json({ error: { code: "invalid_token", message: "token expired" } }, 401),
    "/api/oauth/usage/summary": () => json({ error: { code: "invalid_token", message: "token expired" } }, 401),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const report = await plugin.auth.usage(async () => authOf(account), { id: "phanthycode" })
  assert.equal(report.signIn, "expired")
  assert.equal(report.windows.length, 0)
})

test("缺陷8：推理首字节超时与 x-stainless-timeout（600s）口径对齐", async () => {
  // 头声明 600s（10 分钟）
  assert.equal(officialSdkHeaders()["x-stainless-timeout"], "600")
  // 插件侧首字节超时必须同口径：抛 TimeoutError 时错误文案报 600 秒
  const account = "rh-timeout-align"
  readyInstallation(account)
  const { fetchImpl } = server({
    "/v1/messages": () => {
      const err = new Error("The operation was aborted due to timeout")
      err.name = "TimeoutError"
      throw err
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))
  await assert.rejects(
    () => loader.fetch(MSG_URL, { method: "POST", body: "{}" }),
    (error) => {
      assert.equal(error.status, 504)
      assert.equal(error.code, "upstream_timeout")
      assert.match(error.message, /600\s*秒/)
      return true
    },
  )
})

// ── 缺陷 9：referralFetchedFor 置位时机 ─────────────────────────────────────

test("缺陷9：抓分享页失败不置位，下次 ask（自动源）仍会重试抓取", async () => {
  // 自动源（非显式 invite）才走 referralFetchedFor 去重：先落一个有码的账号。
  const uid = "rh-referral-uid"
  const code = "REF1234567890"
  const store = createInviteSourceStore(_internal.PROVIDER)
  store.noteAccount({ uid, accountScope: "scope-ref", accountId: "U" })
  assert.ok(store.saveCode({ uid, code, shareUrl: `https://code.phanthy.com/r/${code}` }))

  let shareHits = 0
  const { fetchImpl } = server({
    [`/r/${code}`]: () => {
      shareHits += 1
      throw new Error("share page network error")
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods[0]

  await method.ask({})
  await method.ask({})
  assert.equal(shareHits, 2, "抓失败后标记未残留，第二次 ask 仍会重试抓取")
})
