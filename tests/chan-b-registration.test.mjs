/**
 * 通道 B（身份 / 设备生命周期）测试：注册请求构造的三道硬闸 + 版本号来源。
 *
 * 防的是这几种封号信号：
 *  - 签不出签名仍然发请求（老代码塞常量 "SIGNATURE_PENDING"），服务端照样算一次注册尝试，
 *    幂等键/设备绑定/24h 熔断都可能被写；
 *  - device canonical 第 5 段（inference 会话公钥）填了一把非 ed25519、或干脆复用 identity /
 *    device 公钥 —— §十二 要求三把密钥互不相同，复用等于自曝画像不实；
 *  - 版本号与官方客户端不一致（详见 audit-v1.0.5/B-identity.md「版本一致性」）。
 */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import {
  buildRegistrationRequest,
  clientVersion,
  registrationBody,
} from "../src/registration.mjs"
import { currentClientVersion } from "../src/http.mjs"
import {
  generateEd25519KeyPair,
  importPublicKey,
  verifyCanonical,
} from "../src/proof.mjs"
import { installationIdFromPublicKey } from "../src/installation-id.mjs"

const TS = 1_767_225_600_000
const NONCE = "NONCE24_B64URL_TEST_0000000000"
const IDENTITY_POLICY = { bindingSigner: "device", headerSigner: "identity", deviceKeyDistinct: true }

function fakeRecord() {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  return {
    schemaVersion: 1,
    account: "acct_test",
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    accountScope: "acct_test",
    inferenceToken: "",
    registeredAt: 0,
  }
}

function request(overrides = {}) {
  const record = overrides.record ?? fakeRecord()
  return buildRegistrationRequest({
    record,
    policy: IDENTITY_POLICY,
    sessionKeyPublicKey: record.inferencePublicKey,
    accessToken: "access-test",
    now: () => TS,
    nonce: NONCE,
    ...overrides,
  })
}

test("autoSign:false 直接抛 TypeError —— 签不出签名就不发请求，绝不再发假签名", () => {
  const record = fakeRecord()
  assert.throws(
    () => request({ record, autoSign: false }),
    (error) => {
      assert.ok(error instanceof TypeError)
      assert.match(error.message, /autoSign/)
      assert.match(error.message, /签不出签名就不要发请求/)
      return true
    },
  )
})

test("inference 会话公钥必须是真 ed25519 SPKI：乱码、错头 44 字节都不行", () => {
  const record = fakeRecord()
  const wrongHeader = Buffer.alloc(44)
  wrongHeader[0] = 0x30
  wrongHeader[1] = 0x2a
  for (const bad of ["not-a-key", wrongHeader.toString("base64url")]) {
    assert.throws(
      () => request({ record, sessionKeyPublicKey: bad }),
      (error) => {
        assert.ok(error instanceof TypeError)
        assert.match(error.message, /ed25519|SPKI|公钥/)
        return true
      },
    )
  }
})

test("inference 会话公钥不能复用 identity 或 device 公钥（§十二 三把密钥互不相同）", () => {
  const record = fakeRecord()
  for (const reuse of [record.publicKey, record.devicePublicKey]) {
    assert.throws(
      () => request({ record, sessionKeyPublicKey: reuse }),
      (error) => {
        assert.ok(error instanceof TypeError)
        assert.match(error.message, /独立|互不相同/)
        return true
      },
    )
  }
})

test("正常路径：两条签名都是真签名（不是占位串），能被各自公钥验过", () => {
  const built = request()
  assert.notEqual(built.signature.device, "SIGNATURE_PENDING")
  assert.notEqual(built.signature.header, "SIGNATURE_PENDING")
  assert.ok(built.signature.device.length > 40)
  assert.ok(built.signature.header.length > 40)

  const record = fakeRecord()
  const again = request({ record })
  assert.equal(
    verifyCanonical(importPublicKey(record.devicePublicKey), again.canonical.device, again.signature.device),
    true,
  )
  assert.equal(
    verifyCanonical(importPublicKey(record.publicKey), again.canonical.header, again.signature.header),
    true,
  )
})

test("版本号只有 http.mjs 一个来源：形状是 x.y.z，且与 clientVersion()/currentClientVersion() 一致", () => {
  const body = request().body
  assert.match(body.version, /^\d+\.\d+\.\d+/, `版本形状不对：${body.version}`)
  assert.equal(body.version, clientVersion())
  assert.equal(clientVersion(), String(currentClientVersion()))

  // 显式传 version 时不能覆盖成别的来源（签名用的 body 就是这一份）
  const explicit = registrationBody({
    installationId: "di_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    publicKey: "pk",
    devicePublicKey: "dpk",
    deviceSignature: "sig",
    inferencePublicKey: "ipk",
  })
  assert.equal(explicit.version, clientVersion(), "默认版本必须来自 http.mjs")

  // 回归闸：registration.mjs 的代码行里不许再出现硬编码版本号（老值落后五个版本，见审计文档）。
  // 注释里提到版本号（比如引用 audit-v1.0.5）不算，只看代码。
  const source = readFileSync(new URL("../src/registration.mjs", import.meta.url), "utf8")
  const codeLines = source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      return !(trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*"))
    })
    .join("\n")
  assert.equal(/\d+\.\d+\.\d+/.test(codeLines), false, "registration.mjs 不允许出现版本字面量，必须从 http.mjs 取")
})
