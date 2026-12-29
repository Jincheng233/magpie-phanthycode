import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { generateEd25519KeyPair } from "../src/proof.mjs"
import { useTempHome } from "./helpers/home.mjs"
import { fakeInferenceToken } from "./helpers/inference-token.mjs"

const home = useTempHome("pw-clock-skew-iso-")

const { clockSkewMsOf } = await import("../src/clock-skew.mjs")
const {
  ACTIVITY_SUMMARY_PATH,
  PROFILE_PATH,
  request,
  requestInferenceToken,
} = await import("../src/phanthy-api.mjs")
const {
  _resetInflight,
  desktopSessionState,
  ensureInstallationReady,
  refreshInferenceToken,
} = await import("../src/production-auth.mjs")
const { readInstallation, clearInstallation, saveInstallation } = await import("../src/device-key.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { REGISTER_PATH } = await import("../src/registration.mjs")

const T = 1_800_000_000_000
const SKEW = 120_000
const SERVER_ISO = new Date(T - SKEW).toISOString()
const SCOPE = "8f14e45f-ceea-467a-9c1f-2b3d4e5f6a7b"
const AUTH = { type: "oauth", access: "access-test" }

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function readyRecord(account) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  return saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: SCOPE,
    registeredAt: 1,
    registrationStatus: 200,
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    inferenceToken: "",
  })
}

beforeEach(() => {
  process.env.PHANTHY_ALLOW_DEVICE_REGISTER = "1"
  _resetInflight()
  rmSync(join(home, ".cache", "magpie"), { recursive: true, force: true })
})

test("仅 ISO server_time：按 now - Date.parse(server_time) 算偏移，now 支持函数或数值", () => {
  assert.equal(clockSkewMsOf({ time: { server_time: SERVER_ISO }, now: () => T }), SKEW)
  assert.equal(clockSkewMsOf({ time: { server_time: SERVER_ISO }, now: T }), SKEW)
  assert.equal(clockSkewMsOf({ payload: { server_time: SERVER_ISO }, now: T }), SKEW)
  assert.equal(clockSkewMsOf({ time: SERVER_ISO, now: T }), SKEW, "兼容 index.mjs 直接传落盘 ISO 字符串")
  assert.equal(clockSkewMsOf({ time: { server_time: T - 30_000 }, now: T }), 30_000, "数值 epoch 毫秒")
  assert.equal(clockSkewMsOf({ time: { server_time: String(T - 30_000) }, now: T }), 30_000, "纯数字字符串")
  assert.equal(
    clockSkewMsOf({ payload: { server_time: SERVER_ISO, clock_skew_ms: -2_500 }, now: T }),
    -2_500,
    "显式数值字段优先",
  )
})

test("server_time 偏移钳制在 ±5 分钟", () => {
  assert.equal(clockSkewMsOf({ time: { server_time: new Date(T - 999_999).toISOString() }, now: T }), 300_000)
  assert.equal(clockSkewMsOf({ time: { server_time: new Date(T + 999_999).toISOString() }, now: T }), -300_000)
  assert.equal(clockSkewMsOf({ payload: { clock_skew_ms: 999_999 }, now: T }), 0)
  assert.equal(
    clockSkewMsOf({ payload: { clock_skew_ms: -999_999, server_time: SERVER_ISO }, now: T }),
    SKEW,
    "越界显式数值不遮挡合法 ISO",
  )
})

test("非法 server_time 回落 0", () => {
  for (const bad of ["not-a-date", "", null, undefined, {}, NaN, Infinity]) {
    assert.equal(clockSkewMsOf({ payload: { server_time: bad }, now: T }), 0)
  }
  assert.equal(clockSkewMsOf({}), 0)
  assert.equal(
    clockSkewMsOf({ time: { server_time: "not-a-date" }, payload: { server_time: SERVER_ISO }, now: T }),
    SKEW,
  )
})

test("仅 ISO server_time：requestInferenceToken 得到非零偏移且 proof 时间戳 = now - skew", async () => {
  const account = "iso-direct"
  const record = readyRecord(account)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return json({ desktop_inference_token: "token-iso", server_time: SERVER_ISO })
  }
  const out = await requestInferenceToken({
    account,
    auth: AUTH,
    fetchImpl,
    now: () => T,
    nonce: "NONCE_ISO_DIRECT",
    clockSkewMs: SKEW,
  })
  assert.equal(out.serverTime, SERVER_ISO)
  assert.equal(out.clockSkewMs, SKEW)
  assert.notEqual(out.clockSkewMs, 0)
  assert.equal(clockSkewMsOf({ time: out.body, now: T }), SKEW)
  assert.equal(calls[0].init.headers["x-desktop-timestamp"], String(T - SKEW))
  assert.equal(calls[0].init.headers["x-desktop-installation-id"], record.installationId)

  // 把首次响应得到的 ISO 偏移回灌下一次请求，proof 时间戳同样等于 now - skew
  const second = await requestInferenceToken({
    account,
    auth: AUTH,
    fetchImpl,
    now: () => T,
    nonce: "NONCE_ISO_FOLLOWUP",
    clockSkewMs: out.clockSkewMs,
  })
  assert.equal(second.clockSkewMs, SKEW)
  assert.equal(calls[1].init.headers["x-desktop-timestamp"], String(T - SKEW))
})

test("request() 重试沿用同一个 clockSkewMs，每次重签 timestamp = now - skew", async () => {
  const calls = []
  let attempt = 0
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    attempt += 1
    return attempt === 1 ? json({ error: { message: "busy" } }, 503) : json({ ok: true })
  }
  await request({
    path: ACTIVITY_SUMMARY_PATH,
    method: "GET",
    auth: AUTH,
    fetchImpl,
    clockSkewMs: 45_000,
    sleep: async () => {},
    sign: (n) => ({
      installationId: "di_iso_retry",
      timestamp: String(Date.now() - 45_000),
      nonce: `NONCE_ISO_RETRY_${n}`,
      sign: (canonical) => `SIG_${canonical.length}`,
    }),
  })
  assert.equal(calls.length, 2)
  const first = Number(calls[0].init.headers["x-desktop-timestamp"])
  const second = Number(calls[1].init.headers["x-desktop-timestamp"])
  assert.ok(Math.abs(first + 45_000 - Date.now()) < 5_000, "首次签名时间戳按 skew 校正")
  assert.ok(Math.abs(second + 45_000 - Date.now()) < 5_000, "重试重签时间戳沿用同一 skew")
  assert.ok(second > first, "重试时间戳严格递增")
  assert.notEqual(calls[0].init.headers["x-desktop-nonce"], calls[1].init.headers["x-desktop-nonce"])
})

test("desktopSessionState：skew 校正按 now - skew < exp*1000，不叠加 ±5min 宽限", () => {
  const record = {
    inferencePublicKey: "PUB_ISO",
    clockSkewMs: SKEW,
    inferenceTokenServerTime: SERVER_ISO,
    inferenceToken: fakeInferenceToken({ inferencePublicKey: "PUB_ISO", exp: Math.floor((T - 60_000) / 1000) }),
  }
  const rescued = desktopSessionState(record, { now: () => T })
  assert.equal(rescued.state, "active", "本地已过期但服务端时间未过期 -> 仍有效")
  assert.equal(rescued.reason, "clock_skew")
  assert.equal(rescued.clockSkewMs, SKEW)

  const genuinelyExpired = desktopSessionState({
    ...record,
    inferenceToken: fakeInferenceToken({
      inferencePublicKey: "PUB_ISO",
      exp: Math.floor((T - SKEW - 60_000) / 1000),
    }),
  }, { now: () => T })
  assert.equal(genuinelyExpired.state, "expired", "skew 校正后仍已过期 -> 不得因 ±5min 误判为有效")
  assert.equal(genuinelyExpired.reason, "expired")

  const viaServerTime = desktopSessionState({ ...record, clockSkewMs: 0 }, {
    now: () => T,
    serverTime: SERVER_ISO,
  })
  assert.equal(viaServerTime.state, "active")
  assert.equal(viaServerTime.clockSkewMs, SKEW)
})

test("ensureInstallationReady / refreshInferenceToken：仅 ISO server_time 落盘偏移与回读一致", async () => {
  const account = "iso-persist"
  clearInstallation(account)
  const skew = 60_000
  const serverIso = new Date(T - skew).toISOString()
  const exp = Math.floor((T - skew + 60_000) / 1000)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    const pathname = new URL(String(url)).pathname
    if (pathname === PROFILE_PATH) return json({ account: { uuid: SCOPE } })
    if (pathname === REGISTER_PATH) return json({ ok: true })
    const sent = JSON.parse(init.body ?? "{}")
    return json({
      desktop_inference_token: fakeInferenceToken({ inferencePublicKey: sent.inference_public_key ?? "", exp }),
      server_time: serverIso,
    })
  }

  const ready = await ensureInstallationReady({ account, auth: AUTH, fetchImpl, now: () => T })
  assert.equal(ready.inferenceTokenServerTime, serverIso)
  assert.equal(ready.clockSkewMs, skew)
  assert.equal(clockSkewMsOf({ time: ready.inferenceTokenServerTime, now: T }), skew)

  const onDisk = readInstallation(account)
  assert.equal(onDisk.inferenceTokenServerTime, serverIso)
  assert.equal(onDisk.clockSkewMs, skew)
  const state = desktopSessionState(onDisk, { now: () => T })
  assert.equal(state.state, "active")
  assert.equal(state.reason, "clock_skew")
  assert.equal(state.clockSkewMs, skew)

  const refreshed = await refreshInferenceToken({ account, auth: AUTH, fetchImpl, now: () => T })
  assert.equal(refreshed.clockSkewMs, skew)
  assert.equal(refreshed.inferenceTokenServerTime, serverIso)
  const activityCalls = calls.filter((c) => new URL(c.url).pathname === ACTIVITY_SUMMARY_PATH)
  assert.equal(activityCalls.length, 2)
  assert.equal(activityCalls[0].init.headers["x-desktop-timestamp"], String(T), "首次请求尚无落盘偏移")
  assert.equal(activityCalls[1].init.headers["x-desktop-timestamp"], String(T - skew), "回读落盘偏移后校正 proof 时间戳")
})
