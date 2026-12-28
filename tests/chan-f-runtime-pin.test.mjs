// 1.0.7：官方 Bun 运行时版本钉死 + 账号面 18 字节 nonce 的回归。
//
// 依据（2026-12-28 解包 2.56.3 安装包）：
//   · claude-sidecar.exe / phanthy-codeo.exe 内嵌 Bun v1.3.14，process.version = "v24.3.0"（二进制 6 处）
//   · magpie 插件宿主是 Bun 1.5.0（process.version = "v26.12.1"），1.0.6 直接透传宿主版本等于自报非官方
//   · activityStore bundle 的 `_()` = base64url(18 随机字节) → 24 字符；推理面 nonce 仍是 24 字节 → 32 字符
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "pw-chan-f-"))
process.env.USERPROFILE = home
process.env.HOME = home

const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { OFFICIAL_SDK_RUNTIME_VERSION, officialSdkHeaders } = await import("../src/http.mjs")
const { DESKTOP_NONCE_BYTES, generateEd25519KeyPair } = await import("../src/proof.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { buildRegistrationRequest } = await import("../src/registration.mjs")
const { IDENTITY_POLICY } = await import("../src/production-auth.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { _resetInflight } = await import("../src/production-auth.mjs")

test("officialSdkHeaders：忽略宿主 process.version，始终钉住官方 Bun v1.3.14 的 v24.3.0", () => {
  const headers = officialSdkHeaders({ platform: "win32", arch: "x64", version: "v26.12.1" })
  assert.equal(headers["x-stainless-runtime-version"], "v24.3.0")
  assert.equal(OFFICIAL_SDK_RUNTIME_VERSION, "v24.3.0")
  assert.notEqual(headers["x-stainless-runtime-version"], "v26.12.1")
})

test("推理请求发出的 x-stainless-runtime-version 不是宿主 process.version", async () => {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  const account = "acct-runtime-pin"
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
  _resetInflight()
  const calls = []
  const plugin = await PhanthyCodeAuthPlugin({}, {
    fetch: async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ id: "msg_1", type: "message" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  })
  const loader = await plugin.auth.loader(
    async () => ({ type: "oauth", access: "access-test", uid: account }),
    { id: "phanthycode" },
  )
  await loader.fetch("https://code.phanthy.com/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "phanthy-fast", messages: [] }),
  })
  assert.equal(calls[0].init.headers["x-stainless-runtime-version"], "v24.3.0")
  assert.notEqual(calls[0].init.headers["x-stainless-runtime-version"], process.version)
  rmSync(home, { recursive: true, force: true })
})

test("账号面注册 nonce 为 18 字节（24 字符 base64url），与官方桌面端一致", () => {
  assert.equal(DESKTOP_NONCE_BYTES, 18)
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  const built = buildRegistrationRequest({
    record: {
      installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
      publicKey: identity.publicKeyB64Url,
      privateKey: identity.privateKeyB64Url,
      devicePublicKey: device.publicKeyB64Url,
      devicePrivateKey: device.privateKeyB64Url,
    },
    policy: IDENTITY_POLICY,
    sessionKeyPublicKey: inference.publicKeyB64Url,
    accountScope: "scope-test",
    accessToken: "access-test",
  })
  assert.equal(built.nonce.length, 24)
  assert.match(built.nonce, /^[A-Za-z0-9_-]{24}$/)
})
