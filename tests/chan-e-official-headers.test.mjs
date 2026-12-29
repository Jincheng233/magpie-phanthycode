// 1.0.6：官方 SDK 头 + 会话 id + x-request-id 的回归。
//
// 依据全部来自 2026-12-28 解包的官方 2.56.3 安装包（claude-sidecar.exe 内的明文 JS）：
//   · SDK 常量 qU = "0.80.0"，vSb() 在 Bun 下返回 "node"，所以官方每次推理请求都带 8 个 X-Stainless-* 头（含 Timeout:600）
//   · sidecar 转发时只删 9 个头，x-phanthy-session 不在其中（原样转发）
//   · x-request-id 只在入站有 x-phanthy-request 时才设，否则**不发**
import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-chan-e-")

const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { OFFICIAL_SDK_PACKAGE_VERSION, OFFICIAL_SDK_RUNTIME_VERSION, officialSdkHeaders } = await import("../src/http.mjs")
const { _resetInflight } = await import("../src/production-auth.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")

beforeEach(() => _resetInflight())

const AUTH = { type: "oauth", access: "access-test", uid: "acct-e" }

function readyInstallation(account) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-test",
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
    sessionId: "session-test",
  })
}

function recorder() {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ id: "msg_1", type: "message" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  return { calls, fetchImpl }
}

async function loaderWith(fetchImpl, uid = "acct-e") {
  readyInstallation(uid)
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  return plugin.auth.loader(async () => ({ ...AUTH, uid }), { id: "phanthycode" })
}

const BODY = JSON.stringify({ model: "phanthy-fast", messages: [] })

test("officialSdkHeaders：官方 SDK 的 8 个 X-Stainless-* 头按真值生成（含 timeout: 600）", () => {
  const headers = officialSdkHeaders({ platform: "win32", arch: "x64", version: "v24.3.0" })
  assert.deepEqual(headers, {
    "x-stainless-lang": "js",
    "x-stainless-package-version": "0.80.0",
    "x-stainless-os": "Windows",
    "x-stainless-arch": "x64",
    "x-stainless-runtime": "node",
    "x-stainless-runtime-version": "v24.3.0",
    "x-stainless-retry-count": "0",
    "x-stainless-timeout": "600",
  })
  assert.equal(OFFICIAL_SDK_PACKAGE_VERSION, "0.80.0", "官方内嵌 SDK 版本实测为 0.80.0")
})

test("officialSdkHeaders：平台 / 架构映射照抄官方 uK_ / KK_", () => {
  const os = (platform) => officialSdkHeaders({ platform, arch: "x64", version: "v1" })["x-stainless-os"]
  assert.equal(os("win32"), "Windows")
  assert.equal(os("darwin"), "MacOS")
  assert.equal(os("linux"), "Linux")
  assert.equal(os("freebsd"), "FreeBSD")
  assert.equal(os("openbsd"), "OpenBSD")
  assert.equal(os("android"), "Android")
  assert.equal(os("ios"), "iOS")
  assert.equal(os("sunos"), "Other:sunos")
  assert.equal(os(""), "Unknown")

  const arch = (value) => officialSdkHeaders({ platform: "win32", arch: value, version: "v1" })["x-stainless-arch"]
  assert.equal(arch("x64"), "x64")
  assert.equal(arch("x86_64"), "x64")
  assert.equal(arch("x32"), "x32")
  assert.equal(arch("arm64"), "arm64")
  assert.equal(arch("aarch64"), "arm64")
  assert.equal(arch("arm"), "arm")
  assert.equal(arch("mips"), "other:mips")
  assert.equal(arch(""), "unknown")
})

test("推理请求必须带官方 SDK 的 8 个 X-Stainless-* 头（1.0.5 之前被整类丢弃）", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-stainless")

  await loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: BODY })
  const sent = calls[0].init.headers

  assert.equal(sent["x-stainless-lang"], "js")
  assert.equal(sent["x-stainless-package-version"], "0.80.0")
  assert.equal(sent["x-stainless-runtime"], "node", "Bun 下官方 vSb() 同样返回 node")
  assert.equal(sent["x-stainless-runtime-version"], OFFICIAL_SDK_RUNTIME_VERSION)
  assert.equal(OFFICIAL_SDK_RUNTIME_VERSION, "v24.3.0", "官方 2.56.3 内嵌 Bun v1.3.14 的 process.version")
  assert.equal(sent["x-stainless-retry-count"], "0")
  assert.equal(sent["x-stainless-timeout"], "600", "官方 SDK 默认 10 分钟超时，每次推理请求都带")
  assert.equal(sent["x-stainless-os"], officialSdkHeaders()["x-stainless-os"])
  assert.equal(sent["x-stainless-arch"], officialSdkHeaders()["x-stainless-arch"])
})

test("宿主自带的 x-stainless-* 一律被官方真值覆盖，不能污染指纹", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-stainless-host")

  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: BODY,
    headers: {
      "x-stainless-package-version": "0.12.3",
      "x-stainless-runtime": "node",
      "x-stainless-lang": "python",
      "x-stainless-os": "MacOS",
      "x-stainless-arch": "arm64",
      "x-stainless-retry-count": "7",
      "x-stainless-helper-method": "stream",
    },
  })
  const sent = calls[0].init.headers

  assert.equal(sent["x-stainless-package-version"], "0.80.0", "宿主那份 SDK 版本必须被官方值盖掉")
  assert.equal(sent["x-stainless-lang"], "js")
  assert.equal(sent["x-stainless-os"], officialSdkHeaders()["x-stainless-os"])
  assert.equal(sent["x-stainless-arch"], officialSdkHeaders()["x-stainless-arch"])
  assert.equal(sent["x-stainless-retry-count"], "0")
  assert.equal(sent["x-stainless-helper-method"], undefined, "官方不发 helper-method，宿主带来的必须丢")
})

test("宿主没给会话头时补进程级 session id，且两个头同值、进程内稳定", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-session-auto")

  await loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: BODY })
  await loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: BODY })

  const first = calls[0].init.headers
  const second = calls[1].init.headers
  const sessionId = first["x-claude-code-session-id"]
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(first["x-phanthy-session"], sessionId, "官方桥原样转发 x-phanthy-session，两个头同值")
  assert.equal(second["x-claude-code-session-id"], sessionId, "一个进程一个会话：跨请求稳定")
})

test("入站 x-phanthy-session 归一成进程级 UUID，并同时写给 x-claude-code-session-id", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-session-passthrough")

  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: BODY,
    headers: { "x-phanthy-session": "sess-from-host" },
  })
  const sent = calls[0].init.headers

  assert.match(
    sent["x-claude-code-session-id"],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "官方 Y1() 每会话 UUID（报告 6.1 #5）",
  )
  assert.equal(sent["x-phanthy-session"], sent["x-claude-code-session-id"])
})

test("宿主没给 x-request-id 时不发这个头（官方只在入站有 x-phanthy-request 时才设）", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-no-request-id")

  await loader.fetch("https://code.phanthy.com/v1/messages", { method: "POST", body: BODY })
  const sent = calls[0].init.headers

  assert.equal(sent["x-request-id"], undefined, "凭空造 UUID 等于多发一个官方不会发的头")
})

test("入站带 x-phanthy-request 时按官方改名成 x-request-id，并保留原头", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-phanthy-request")

  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: BODY,
    headers: { "x-phanthy-request": "  req-abc  " },
  })
  const sent = calls[0].init.headers

  assert.equal(sent["x-request-id"], "req-abc", "官方对 x-phanthy-request 做 trim 后改名")
  assert.equal(sent["x-phanthy-request"], "req-abc")
})

test("入站只带 x-request-id 时不转发（官方桥只认 x-phanthy-request）", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-request-id")

  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: BODY,
    headers: { "x-request-id": "req-from-host" },
  })
  assert.equal(calls[0].init.headers["x-request-id"], undefined)
})

test("x-stainless-timeout 钉住 600，且不随宿主注入的超时变化", async () => {
  const { calls, fetchImpl } = recorder()
  const loader = await loaderWith(fetchImpl, "acct-timeout-pin")

  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: BODY,
    headers: { "x-stainless-timeout": "15" },
  })
  assert.equal(calls[0].init.headers["x-stainless-timeout"], "600", "官方 @anthropic-ai/sdk 默认 10 分钟超时，每请求固定 600")
})
