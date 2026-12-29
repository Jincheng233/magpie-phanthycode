// 2026-12-29 优化项回归：保真语义、fail-closed、真滑动窗口与缓存互斥
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { useTempHome } from "./helpers/home.mjs"
import { jsonResponse, scriptedFetch, signalAware } from "./helpers/scripted-fetch.mjs"

const home = useTempHome("pw-opt-regress-")

const { get } = await import("../src/api.mjs")
const { isLoginBroken, CODES } = await import("../src/http.mjs")
const { readRewards, dailyEligibilityOf } = await import("../src/activity.mjs")
const { classifyReferralError } = await import("../src/referrals.mjs")
const { createOutboundBudget } = await import("../src/outbound-budget.mjs")
const {
  ACCOUNT_HALT_MS,
  HALT_CACHE_TTL_MS,
  assertNotHalted,
  clearHalt,
  haltFile,
  markHalt,
  readHalt,
} = await import("../src/account-halt.mjs")
const { parseAuthorizationCodeInput, parseAuthorizationCodeInputStrict } = await import("../src/oauth-pkce.mjs")
const {
  SDK_PROBE_NEGATIVE_TTL_MS,
  readLocalSdkConstants,
  resetSdkConstantsCache,
} = await import("../src/client-version.mjs")
const { ensureInstallationReady, refreshInferenceToken, _resetInflight } = await import("../src/production-auth.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { PROFILE_PATH, ACTIVITY_SUMMARY_PATH } = await import("../src/phanthy-api.mjs")
const { REGISTER_PATH } = await import("../src/registration.mjs")
const { readInstallation } = await import("../src/device-key.mjs")

const tempDirs = []
function tempDir(prefix) {
  const dir = join(home, prefix)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  resetSdkConstantsCache()
})

test("isLoginBroken：401 模型需要 premium token 不是登录失效", () => {
  assert.equal(isLoginBroken(401, "model requires premium token"), false)
  assert.equal(isLoginBroken(401, { error: { message: "model requires premium token" } }), false)
  assert.equal(isLoginBroken(401, { message: "quota exceeded: premium token" }), false)
  assert.equal(isLoginBroken(401, { message: "invalid token" }), true, "明确鉴权失效文案仍判登录失效")
  assert.equal(isLoginBroken(401, {}), true, "空 401 保持旧语义")
})

test("readRewards：availablePoints=null 不转 0，不参与额度判断", () => {
  assert.equal(readRewards({}).availablePoints, null)
  assert.equal(readRewards({ wallet: { availablePoints: null } }).availablePoints, null)
  assert.equal(readRewards({ wallet: { availablePoints: undefined } }).availablePoints, null)
  assert.equal(readRewards({ wallet: { availablePoints: "" } }).availablePoints, null)
  assert.equal(readRewards({ wallet: { availablePoints: true } }).availablePoints, null)
  assert.equal(readRewards({ wallet: { availablePoints: "0" } }).availablePoints, 0, "显式 0 仍按 0 读")
  assert.equal(readRewards({ wallet: { availablePoints: 370 } }).availablePoints, 370)
  assert.equal(readRewards({ wallet: { totalPoints: null, balancePoints: null } }).totalPoints, null)
})

test("dailyEligibilityOf：未知 daily.status fail-closed，绝不默认放行 claim", () => {
  const now = () => Date.parse("2026-12-07T02:00:00Z")
  const unknown = readRewards({ wallet: { availablePoints: 10 }, daily: { status: "brand_new_state", server_date: "2026-12-07" } })
  assert.deepEqual(dailyEligibilityOf(unknown, { now }), {
    eligible: false,
    reason: "brand_new_state",
    serverDate: "2026-12-07",
  })
  const allowed = readRewards({ daily: { status: "eligible", server_date: "2026-12-07" } })
  assert.deepEqual(dailyEligibilityOf(allowed, { now }), {
    eligible: true,
    reason: "",
    serverDate: "2026-12-07",
  })
})

test("classifyReferralError：识别顶层 body.code，且同时兼容 error.code", () => {
  assert.deepEqual(classifyReferralError({ status: 401, body: { code: "desktop_installation_required" } }), {
    failure: "device_required",
    status: 401,
  })
  assert.deepEqual(classifyReferralError({ status: 401, body: { code: "missing_login" } }), {
    failure: "missing_login",
    status: 401,
  })
  assert.deepEqual(classifyReferralError({ status: 401, body: { code: "invalid_desktop_signature" } }), {
    failure: "signature_invalid",
    status: 401,
  })
  assert.deepEqual(classifyReferralError({ status: 401, body: { code: "idempotency_key_required" } }), {
    failure: "idempotency_required",
    status: 401,
  })
  assert.deepEqual(classifyReferralError({ status: 503, body: { code: "dependency_unavailable" } }), {
    failure: "idempotency_required",
    status: 503,
  })
  assert.deepEqual(classifyReferralError({ status: 401, body: { error: { code: "desktop_installation_required" } } }), {
    failure: "device_required",
    status: 401,
  })
  assert.deepEqual(classifyReferralError({ status: 401, body: { code: "some_unknown_code" } }), {
    failure: "unauthorized",
    status: 401,
  })
  assert.equal(JSON.stringify(classifyReferralError({ status: 401, body: { code: "desktop_installation_required", secret: "LEAK" } })).includes("LEAK"), false)
})

test("createOutboundBudget：真滑动窗口，过期条目即使未触发全局 sweep 也不占位", () => {
  let clock = 0
  const budget = createOutboundBudget({ windowMs: 1000, maxCalls: 2, now: () => clock })
  clock = 0
  assert.equal(budget.allow("a"), true)
  assert.equal(budget.allow("a"), true)
  assert.equal(budget.allow("a"), false, "窗口内达到上限")
  assert.equal(budget.remaining("a"), 0)

  clock = 500
  assert.equal(budget.allow("b"), true, "另一路正常")
  assert.equal(budget.allow("a"), false, "另一路调用不能让 a 过期")

  // 让全局 sweep 停在 1500，然后在 2011 访问 a：current - lastSweep = 511 < 1000，
  // 不会触发 sweep，只能靠目标 key 的 prune 剔掉 1010 的两条过期记录。
  clock = 1000
  assert.equal(budget.allow("b"), true, "1000 时 b 的第一条已过期")
  clock = 1010
  assert.equal(budget.allow("a"), true, "a 在 1010 重新占满两条")
  assert.equal(budget.allow("a"), true, "b 占位未被误算到 a")
  assert.equal(budget.allow("a"), false)
  clock = 1500
  assert.equal(budget.allow("c"), true, "推进 lastSweep 到 1500")
  clock = 2011
  assert.equal(budget.remaining("a"), 2, "按 prune 归还过期条目")
  assert.equal(budget.allow("a"), true, "过期条目不占位，即使全局 sweep 尚未到期")
  budget.clear("a")
  assert.equal(budget.remaining("a"), 2)
})

test("markHalt：字符串 shorthand + 落盘失败仍内存熔断 + assertNotHalted 缓存", () => {
  const account = "halt-shorthand"
  try {
    const record = markHalt(account, "当前账户已被封禁")
    assert.equal(record.reason, "当前账户已被封禁")
    assert.equal(readHalt(account).reason, "当前账户已被封禁")
    assert.throws(() => assertNotHalted(account), (error) => {
      assert.equal(error.code, CODES.accountDisabled)
      assert.match(error.message, /当前账户已被封禁/)
      return true
    })
  } finally {
    clearHalt(account)
  }
  assert.equal(assertNotHalted(account), false)

  // 把落盘路径变成目录 ⇒ writeJson 的 rename 失败 ⇒ markHalt 抛错，但内存熔断仍立即生效。
  const blocked = "halt-disk-fail"
  const target = haltFile(blocked)
  mkdirSync(target, { recursive: true })
  try {
    assert.throws(() => markHalt(blocked, "disabled_account"), /内存级熔断/)
    assert.equal(readHalt(blocked), null, "确实没有落盘")
    assert.throws(() => assertNotHalted(blocked), (error) => {
      assert.equal(error.code, CODES.accountDisabled)
      assert.match(error.message, /disabled_account/)
      return true
    }, "落盘失败也必须 fail-closed")
  } finally {
    rmSync(target, { recursive: true, force: true })
    clearHalt(blocked)
  }

  const cached = "halt-cache"
  try {
    markHalt(cached, "account_frozen")
    assert.throws(() => assertNotHalted(cached), /终局/)
    rmSync(haltFile(cached), { force: true }, "删掉盘上记录，验证热路径缓存")
    assert.throws(() => assertNotHalted(cached), /终局/, "TTL 内应命中内存缓存")
    const now = Date.now()
    assert.equal(
      assertNotHalted(cached, { now: () => now + HALT_CACHE_TTL_MS + 1 }),
      false,
      "缓存过期后重新读盘，文件已不在则放行",
    )
    assert.equal(ACCOUNT_HALT_MS > HALT_CACHE_TTL_MS, true)
  } finally {
    clearHalt(cached)
  }
})

test("parseAuthorizationCodeInputStrict：传入 expectedState 时必须给出严格相等的 state", () => {
  assert.throws(() => parseAuthorizationCodeInputStrict("code-only", "state-1"), /缺少 state/)
  assert.throws(() => parseAuthorizationCodeInputStrict("code-only#state-2", "state-1"), /不属于本次登录/)
  assert.throws(
    () => parseAuthorizationCodeInputStrict("https://code.phanthy.com/oauth/callback?code=abc", "state-1"),
    /缺少 state/,
  )
  assert.deepEqual(parseAuthorizationCodeInputStrict("code-1#state-1", "state-1"), {
    code: "code-1",
    state: "state-1",
  })
  assert.deepEqual(
    parseAuthorizationCodeInputStrict("https://code.phanthy.com/oauth/callback?code=abc&state=state-1", "state-1"),
    { code: "abc", state: "state-1" },
  )
  assert.deepEqual(parseAuthorizationCodeInput("code-only", "state-1"), { code: "code-only", state: "state-1" }, "非严格入口保持兼容")
})

test("api.get：注入 sleep / now 后不真实等待，退避由注入时钟计算", async () => {
  const fixedNow = Date.parse("2026-12-29T12:00:00Z")
  const httpDate = new Date(fixedNow + 2000).toUTCString()
  const fixture = scriptedFetch([
    jsonResponse({ error: { code: "rate_limited" } }, 429, { "retry-after": httpDate }),
    jsonResponse({ ok: true }),
  ])
  const waits = []
  const started = Date.now()
  const body = await get("/api/oauth/usage", { access: "t" }, {
    fetchImpl: fixture.impl,
    now: () => fixedNow,
    sleep: async (ms) => { waits.push(ms) },
  })
  assert.deepEqual(body, { ok: true })
  assert.deepEqual(waits, [2000], "HTTP-date 按注入 now 换算，且只睡一次")
  assert.ok(Date.now() - started < 500, "注入 sleep 后不应真实等待 2s")
  assert.equal(fixture.calls.length, 2)
})

test("client-version：SDK 缓存键随 PHANTHY_SIDECAR_PATH 变化，空结果走短负缓存", () => {
  resetSdkConstantsCache()
  const dir = tempDir("sdk-")
  const fileA = join(dir, "a.exe")
  const fileB = join(dir, "b.exe")
  const constants = (version) => Buffer.from(`qU="${version}" KQ="2.1.92" "v24.3.0" claude-cli/2.1.92 (external, cli)`)
  writeFileSync(fileA, constants("0.80.0"))
  writeFileSync(fileB, constants("0.91.0"))

  const t0 = 1_000_000
  const fromA = readLocalSdkConstants({ env: { PHANTHY_SIDECAR_PATH: fileA }, now: () => t0 })
  assert.equal(fromA.sdkVersion, "0.80.0")
  const fromB = readLocalSdkConstants({ env: { PHANTHY_SIDECAR_PATH: fileB }, now: () => t0 })
  assert.equal(fromB.sdkVersion, "0.91.0", "同一时刻换 SIDECAR_PATH 必须重新扫描")

  const empty = join(dir, "empty.exe")
  writeFileSync(empty, "")
  assert.deepEqual(readLocalSdkConstants({ env: { PHANTHY_SIDECAR_PATH: empty }, now: () => t0 }), {})
  writeFileSync(empty, constants("0.99.9"))
  assert.deepEqual(
    readLocalSdkConstants({ env: { PHANTHY_SIDECAR_PATH: empty }, now: () => t0 + SDK_PROBE_NEGATIVE_TTL_MS - 1 }),
    {},
    "空结果在 30s 负缓存内不重新扫描",
  )
  assert.equal(
    readLocalSdkConstants({ env: { PHANTHY_SIDECAR_PATH: empty }, now: () => t0 + SDK_PROBE_NEGATIVE_TTL_MS }).sdkVersion,
    "0.99.9",
    "负缓存到期后重新扫描到新内容",
  )
  resetSdkConstantsCache()
})

function readyRecord(account, extra = {}) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  return saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-opt-regress",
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

test("production-auth：换票与注册共用按账号互斥，signal 取消透传到 fetch", async () => {
  _resetInflight()
  const account = "mutex-regress"
  const auth = { type: "oauth", access: "access-mutex", uid: account }
  readyRecord(account, { registeredAt: 0, inferenceToken: "" })

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const gatedFetch = signalAware(async (url, init) => {
    calls.push({ url: String(url), init })
    await gate
    const path = new URL(String(url)).pathname
    if (path === PROFILE_PATH) return jsonResponse({ account: { uuid: "uuid-mutex" } })
    if (path === REGISTER_PATH) return jsonResponse({ status: "registered" })
    return jsonResponse({
      desktop_inference_token: fakeInferenceToken({
        inferencePublicKey: readInstallation(account).inferencePublicKey,
      }),
    })
  })
  const ensure = ensureInstallationReady({ account, auth, fetchImpl: gatedFetch })
  await Promise.resolve()
  assert.equal(calls.length, 1, "注册入口已发出 profile 请求并持锁")

  let refreshStarted = false
  const refreshing = refreshInferenceToken({
    account,
    auth,
    fetchImpl: async () => { refreshStarted = true; return jsonResponse({ desktop_inference_token: "unused" }) },
  })
  await Promise.resolve()
  assert.equal(refreshStarted, false, "换票必须等待同一账号的注册互斥释放")
  release()
  await ensure
  await refreshing
  assert.equal(refreshStarted, false, "共用互斥下换票复用进行中的注册任务，而不是并发重入")

  // signal 取消透传：注册与换票两条路径都把调用方 signal 合并进 fetch init.signal
  const account2 = "signal-regress"
  readyRecord(account2)
  const controller = new AbortController()
  const fixture = scriptedFetch([() => new Promise(() => {})])
  const pending = refreshInferenceToken({
    account: account2,
    auth: { type: "oauth", access: "access-signal", uid: account2 },
    fetchImpl: fixture.impl,
    signal: controller.signal,
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.calls[0].url.endsWith(ACTIVITY_SUMMARY_PATH), true)
  controller.abort()
  await assert.rejects(pending, (error) => error.name === "AbortError")
  assert.equal(fixture.calls.length, 1, "取消不重试")
  assert.equal(fixture.aborted, 1)
  assert.equal(fixture.calls[0].signal.aborted, true)

  const account3 = "signal-register"
  readyRecord(account3, {
    registeredAt: 0,
    inferenceToken: "",
    accountScope: "",
  })
  const controller2 = new AbortController()
  const fixture2 = scriptedFetch([() => new Promise(() => {})])
  const pending2 = ensureInstallationReady({
    account: account3,
    auth: { type: "oauth", access: "access-signal-2", uid: account3 },
    fetchImpl: fixture2.impl,
    signal: controller2.signal,
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fixture2.calls.length, 1)
  assert.equal(fixture2.calls[0].url.endsWith(PROFILE_PATH), true)
  controller2.abort()
  await assert.rejects(pending2, (error) => error.name === "AbortError")
  assert.equal(fixture2.aborted, 1)
  assert.equal(fixture2.calls[0].signal.aborted, true)
  _resetInflight()
})
