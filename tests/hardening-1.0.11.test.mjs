import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-1-0-11-")
process.env.PHANTHY_ALLOW_DEVICE_REGISTER = "1"

const { createGlobalRateLimiter } = await import("../src/outbound-budget.mjs")
const {
  ensureInstallationReady,
  REGISTRATION_BACKOFF_BASE_MS,
  isRegistrationBackoff,
  registrationBackoffRemainingMs,
  _resetInflight,
} = await import("../src/production-auth.mjs")
const { clearInstallation } = await import("../src/device-key.mjs")
const { PROFILE_PATH, ACTIVITY_SUMMARY_PATH } = await import("../src/phanthy-api.mjs")
const { REGISTER_PATH } = await import("../src/registration.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function recorder(routes = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.push({ path, init })
    const route = routes[path]
    const out = typeof route === "function" ? route(init, calls.length) : route
    return out ? json(out.body ?? {}, out.status ?? 200, out.headers) : json({}, 404)
  }
  return { calls, fetchImpl }
}

function authOf(account) {
  return { type: "oauth", access: `access-${account}`, refresh: `refresh-${account}`, uid: account }
}

function readyInstallation(account) {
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
    inferenceTokenAt: Date.now(),
  })
}

beforeEach(() => {
  _resetInflight()
})

test("1.0.11：全局限速器在额度耗尽时可被 AbortSignal 取消", async () => {
  const limiter = createGlobalRateLimiter({ windowMs: 60_000, maxCalls: 1 })
  await limiter.wait()
  assert.equal(limiter.remaining(), 0)
  const controller = new AbortController()
  const pending = limiter.wait(controller.signal)
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === "AbortError")
})

test("1.0.11：设备注册失败写入负缓存，退避窗口内不重复打注册端点", async () => {
  const account = "hardening-registration-backoff"
  clearInstallation(account)
  const now = 1_800_000_000_000
  const first = recorder({
    [PROFILE_PATH]: { status: 200, body: { account: { uuid: `scope-${account}` } } },
    [REGISTER_PATH]: { status: 503, body: { error: { code: "upstream_unavailable", message: "busy" } } },
  })
  await assert.rejects(() => ensureInstallationReady({ account, auth: authOf(account), fetchImpl: first.fetchImpl, now: () => now }))
  assert.equal(first.calls.filter((call) => call.path === REGISTER_PATH).length, 1)

  const second = recorder({
    [PROFILE_PATH]: { status: 200, body: { account: { uuid: `scope-${account}` } } },
    [REGISTER_PATH]: { status: 200, body: { ok: true } },
  })
  await assert.rejects(
    () => ensureInstallationReady({ account, auth: authOf(account), fetchImpl: second.fetchImpl, now: () => now }),
    (error) => error?.status === 429 && /退避/.test(error.message),
  )
  assert.equal(second.calls.length, 0)
  const record = (await import("../src/device-key.mjs")).readInstallation(account)
  assert.equal(isRegistrationBackoff(record, () => now), true)
  assert.ok(registrationBackoffRemainingMs(record, () => now) >= REGISTRATION_BACKOFF_BASE_MS)
})

test("1.0.11：推理面 429/5xx 在桥内有界退避后成功", async () => {
  const account = "hardening-inference-transient"
  readyInstallation(account)
  let attempt = 0
  const server = recorder({
    "/v1/messages": () => {
      attempt += 1
      if (attempt === 1) return { status: 429, headers: { "retry-after": "0.001" }, body: { error: { code: "rate_limited" } } }
      if (attempt === 2) return { status: 503, headers: { "retry-after": "0.001" }, body: { error: { code: "busy" } } }
      return { status: 200, body: { id: "ok", type: "message", content: [] } }
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: server.fetchImpl })
  const loader = await plugin.auth.loader(async () => authOf(account))
  const response = await loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: "{}" })
  assert.equal(response.status, 200)
  assert.equal(server.calls.filter((call) => call.path === "/v1/messages").length, 3)
})
