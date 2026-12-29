import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  stripComments,
  stripImports,
  countCallSites,
  hasCallWithArgs,
  callFirstArgs,
  scanAntiBanWiring,
} from "../scripts/check.mjs"
import { checkOfficialConstantDiff, OFFICIAL_CONSTANT_BASELINE } from "../scripts/contract-diff.mjs"

function fixture(files, prefix = "check-contract-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, body, "utf8")
  }
  return dir
}

function goodFiles() {
  return {
    "index.mjs": `
import { assertNotHalted, isTerminalBan, markHalt } from "./src/account-halt.mjs"
import { createOutboundBudget } from "./src/outbound-budget.mjs"
import { resolvePersona, assertNoPersonaMixing, PERSONA_B } from "./src/persona.mjs"
import { fireTelemetryOnce, PRODUCT_EVENTS } from "./src/product-events.mjs"
import { clockSkewMsOf, desktopSessionState } from "./src/production-auth.mjs"
import { timestampNow } from "./src/proof.mjs"

const INFERENCE_MAX_RETRIES = 4
const INFERENCE_COOLDOWN_MS = 20_000
const INFERENCE_RETRY_BUDGET_MS = 45_000
const oauth401Lock = createRefreshLock({ replayMs: 3_000 })
const backgroundBudget = createOutboundBudget()
const SESSION_ID = randomRequestId()
let oauthRefreshed = false

function isRequestNotAuthorized(text) {
  try {
    const body = JSON.parse(String(text ?? ""))
    return String(body?.error?.code ?? body?.code ?? "") === "request_not_authorized"
  } catch {
    return false
  }
}
function retryAfterSecondsOf(response) {
  return response?.headers?.get?.("retry-after")
}
async function renewOAuthAccess(auth) {
  return refreshLock.run(auth)
}

// 注释里的名字不算接线：assertNotHalted( clockSkewMsOf( backgroundBudget.allow( MAX_INFERENCE_RETRIES = 2
assertNotHalted(1)
assertNotHalted(2)
assertNotHalted(3)
assertNotHalted(4)
isTerminalBan("x")
isTerminalBan("y")
markHalt(1)
markHalt(2)
clockSkewMsOf({})
desktopSessionState({})
timestampNow(Date.now(), clockSkewMsOf({}))
backgroundBudget.allow("a")
backgroundBudget.allow("b")
resolvePersona()
assertNoPersonaMixing()
if (PERSONA_B) {}
if (res.status === 401 && !oauthRefreshed) {
  oauth401Lock.run(() => renewOAuthAccess(auth))
  oauthRefreshed = true
}
if (isRequestNotAuthorized(peek) && attempt < INFERENCE_MAX_RETRIES && INFERENCE_COOLDOWN_MS < INFERENCE_RETRY_BUDGET_MS) {
  retryAfterSecondsOf(res)
  res.headers.get("x-phanthy-lease-reason")
}
fireTelemetryOnce(PRODUCT_EVENTS.loginSucceeded)
fireTelemetryOnce(PRODUCT_EVENTS.appDailyActive)
fireTelemetryOnce(PRODUCT_EVENTS.messageSent)
fireTelemetryOnce(PRODUCT_EVENTS.apiRequestFailed)

export const hooks = {
  "chat.headers": async (input, output) => {
    output.headers["x-phanthy-session"] = SESSION_ID
  },
}
`,
    "src/http.mjs": `
import { resolveSdkConstants } from "./client-version.mjs"
const sdk = resolveSdkConstants()
export const OFFICIAL_SDK_PACKAGE_VERSION = sdk.packageVersion
export const OFFICIAL_SDK_RUNTIME_VERSION = sdk.runtimeVersion
export const OFFICIAL_INFERENCE_UA = sdk.inferenceUa
export const OFFICIAL_CODEX_UA = "phanthy-codeo/0.2.23"
const MAX_IP_CANDIDATES = 256
export function officialSdkHeaders() {
  return {
    "x-stainless-package-version": OFFICIAL_SDK_PACKAGE_VERSION,
    "x-stainless-runtime-version": OFFICIAL_SDK_RUNTIME_VERSION,
  }
}
`,
    "src/api.mjs": `
const CATALOG_HEADERS = { "user-agent": "a", accept: "application/json" }
const SIGNED_HEADERS = {
  "user-agent": "a", accept: "b", "x-desktop-installation-id": "c",
  "x-desktop-timestamp": "d", "x-desktop-nonce": "e", "x-desktop-signature": "f",
  "idempotency-key": "g", "content-type": "h",
}
const DATA_HEADERS = {
  "user-agent": "a", accept: "b", "content-type": "c", "x-app": "cli", "x-phanthy-client-source": "desktop",
}
export function headersFor(auth = {}, extra = {}, { family = "data" } = {}) {
  if (family === "catalog") return CATALOG_HEADERS
  if (family === "signed") return SIGNED_HEADERS
  return DATA_HEADERS
}
`,
    "src/phanthy-api.mjs": `
headersFor(auth, {}, { family: "catalog" })
headersFor(auth, {}, { family: "signed" })
headersFor(auth, {}, { family: "signed" })
const timeout = TIMEOUT.activity
`,
    "src/client-version.mjs": `
export const BASE_SDK_PACKAGE_VERSION = "0.80.0"
export const BASE_SDK_RUNTIME_VERSION = "v24.3.0"
export const BASE_CLI_VERSION = "2.1.92"
export const BASE_CODEX_VERSION = "0.2.23"
export function resolveSdkConstants() {
  const text = readFileSync("claude-sidecar.exe", "utf8")
  return { text, packageVersion: BASE_SDK_PACKAGE_VERSION, runtimeVersion: BASE_SDK_RUNTIME_VERSION, inferenceUa: "claude-cli/2.1.92 (external, cli)" }
}
`,
    "src/persona.mjs": `
import { OFFICIAL_CODEX_UA } from "./http.mjs"
export function codeoInferenceHeaders() {
  return { "user-agent": OFFICIAL_CODEX_UA }
}
export function officialCodeoDeviceHeader() {
  return {
    version: 1, platform: "", arch: "", osRelease: "", cliVersion: "0.2.23", ipCandidates: [],
    a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7,
  }
}
`,
    "src/proof.mjs": `
export function timestampNow(now = Date.now, clockSkewMs = 0) {
  return Math.floor(now() / 1000) + clockSkewMs
}
`,
    "src/account-halt.mjs": `
export const ACCOUNT_HALT_MS = 24 * 60 * 60_000
export function readHalt() { return ACCOUNT_HALT_MS }
export function markHalt() { return ACCOUNT_HALT_MS + CODES.accountDisabled }
`,
    "src/product-events.mjs": `
export const PRODUCT_EVENTS = Object.freeze({
  loginSucceeded: "login_succeeded",
  appDailyActive: "app_daily_active",
  messageSent: "message_sent",
  apiRequestFailed: "api_request_failed",
})
`,
  }
}

function withEdit(files, rel, from, to) {
  const next = { ...files }
  next[rel] = next[rel].replace(from, to)
  assert.notEqual(next[rel], files[rel], `fixture edit failed: ${rel} / ${from}`)
  return next
}

const byName = (root, name) => {
  const hit = scanAntiBanWiring(root).checks.find((c) => c.name.includes(name))
  assert.ok(hit, `check not found: ${name}`)
  return hit
}

test("静态扫描原语：剥注释、剥 import、按调用形式匹配", () => {
  const src = `
// assertNotHalted( clockSkewMsOf(
import {
  assertNotHalted,
} from "./src/account-halt.mjs"
const u = "https://code.phanthy.com/v1/messages" // 注释
/* backgroundBudget.allow( */
assertNotHalted(uid)
timestampNow(Date.now(), clockSkewMsOf({}))
fireTelemetryOnce(PRODUCT_EVENTS.loginSucceeded, 42)
`
  const code = stripImports(stripComments(src))
  assert.ok(code.includes("https://code.phanthy.com/v1/messages"))
  assert.equal(countCallSites(code, "assertNotHalted"), 1)
  assert.equal(countCallSites(code, "backgroundBudget.allow"), 0)
  assert.equal(hasCallWithArgs(code, "timestampNow", 2), true)
  assert.equal(hasCallWithArgs(code, "timestampNow", 3), false)
  assert.deepEqual(callFirstArgs(code, "fireTelemetryOnce"), ["PRODUCT_EVENTS.loginSucceeded"])
})

test("正例：全套接线与常量差分 15 项全绿", () => {
  const dir = fixture(goodFiles())
  try {
    const result = scanAntiBanWiring(dir)
    const failed = result.checks.filter((c) => !c.ok)
    assert.deepEqual(failed.map((c) => [c.name, c.note]), [], "所有门禁项都应通过")
    assert.equal(result.checks.length, 15)
    assert.equal(result.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：旧 MAX_INFERENCE_RETRIES = 2 与死常量被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    "const INFERENCE_MAX_RETRIES = 4", "const MAX_INFERENCE_RETRIES = 2"))
  try {
    assert.equal(byName(dir, "403 换票预算").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：403 模糊正文正则替代严格 error.code 被拦下", () => {
  const files = withEdit(goodFiles(), "index.mjs",
    'return String(body?.error?.code ?? body?.code ?? "") === "request_not_authorized"',
    'return String(body?.error?.code ?? body?.code ?? "") === "request_not_authorized" || /request_not_authorized/.test(String(text))')
  const dir = fixture(files)
  try {
    assert.equal(byName(dir, "403 严格按").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：401 刷新进入循环重试（非限一次）被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    "if (res.status === 401 && !oauthRefreshed) {",
    "for (let retry = 0; retry < 3 && res.status === 401 && !oauthRefreshed; retry += 1) {"))
  try {
    assert.equal(byName(dir, "401 桥内刷新").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：assertNotHalted / clockSkewMsOf 只出现在 import 行或注释里被拦下", () => {
  const base = goodFiles()
  const files = withEdit(base, "index.mjs",
    "assertNotHalted(1)\nassertNotHalted(2)\nassertNotHalted(3)\nassertNotHalted(4)",
    "// assertNotHalted(1)\n// assertNotHalted(2)\n// assertNotHalted(3)\n// assertNotHalted(4)")
  const dir = fixture(files)
  try {
    assert.equal(byName(dir, "account-halt 在 loader.fetch").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：timestampNow 不传 clockSkewMs 被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    "timestampNow(Date.now(), clockSkewMsOf({}))", "timestampNow()"))
  try {
    assert.equal(byName(dir, "clockSkewMsOf / desktopSessionState").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：backgroundBudget.allow 少于 2 处被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    'backgroundBudget.allow("b")', "// backgroundBudget.allow(\"b\")"))
  try {
    assert.equal(byName(dir, "backgroundBudget.allow 至少 2 处").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：persona B 用 OFFICIAL_UA 充当 codeo UA、或 12 字段设备头缺失被拦下", () => {
  const uaDir = fixture(withEdit(goodFiles(), "src/persona.mjs",
    '"user-agent": OFFICIAL_CODEX_UA', '"user-agent": OFFICIAL_UA'))
  try {
    assert.equal(byName(uaDir, "persona B UA").ok, false)
  } finally {
    rmSync(uaDir, { recursive: true, force: true })
  }

  const deviceDir = fixture(withEdit(goodFiles(), "src/persona.mjs",
    "a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7,", "a: 1,"))
  try {
    assert.equal(byName(deviceDir, "persona B UA").ok, false)
  } finally {
    rmSync(deviceDir, { recursive: true, force: true })
  }
})

test("反例：产品事件少一类被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    "fireTelemetryOnce(PRODUCT_EVENTS.apiRequestFailed)", "// fireTelemetryOnce(PRODUCT_EVENTS.apiRequestFailed)"))
  try {
    assert.equal(byName(dir, "产品事件 4 类全部接线").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：chat.headers 截断宿主 sessionID 被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    'output.headers["x-phanthy-session"] = SESSION_ID',
    'output.headers["x-phanthy-session"] = input.sessionID.slice(0, 128)'))
  try {
    assert.equal(byName(dir, "chat.headers 使用进程内 UUID").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：端点头集数量不对（catalog 3 / signed 7 / data 5）被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "src/api.mjs",
    '"idempotency-key": "g", "content-type": "h",', '"content-type": "h",'))
  try {
    assert.equal(byName(dir, "端点级头集拆分").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：MAX_IP_CANDIDATES 退回 4 被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "src/http.mjs",
    "const MAX_IP_CANDIDATES = 256", "const MAX_IP_CANDIDATES = 4"))
  try {
    assert.equal(byName(dir, "MAX_IP_CANDIDATES").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：SDK 常量无本机探测或缺少基线回落被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "src/client-version.mjs",
    'const text = readFileSync("claude-sidecar.exe", "utf8")', "const text = \"\""))
  try {
    assert.equal(byName(dir, "SDK 0.80.0 / Runtime").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("反例：新增防封模块存在死导入被拦下", () => {
  const dir = fixture(withEdit(goodFiles(), "index.mjs",
    'import { resolvePersona, assertNoPersonaMixing, PERSONA_B } from "./src/persona.mjs"',
    'import { resolvePersona, assertNoPersonaMixing, PERSONA_B, codeoInferenceHeaders } from "./src/persona.mjs"'))
  try {
    const hit = byName(dir, "无死导入")
    assert.equal(hit.ok, false)
    assert.match(hit.note, /codeoInferenceHeaders/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("官方安装包常量差分：四项正例全绿，改坏任一项对应失败", () => {
  const dir = fixture(goodFiles())
  try {
    const pass = checkOfficialConstantDiff(dir)
    assert.equal(pass.checks.length, 4)
    assert.deepEqual(pass.checks.map((c) => c.literal), ["0.80.0", "v24.3.0", "2.1.92", "0.2.23"])
    assert.equal(pass.ok, true)

    const bad = fixture(withEdit(goodFiles(), "src/client-version.mjs",
      'BASE_SDK_PACKAGE_VERSION = "0.80.0"', 'BASE_SDK_PACKAGE_VERSION = "0.80.1"'))
    try {
      const diff = checkOfficialConstantDiff(bad)
      assert.equal(diff.checks.find((c) => c.key === "sdk").ok, false)
      assert.equal(diff.checks.filter((c) => c.key !== "sdk").every((c) => c.ok), true)
      assert.ok(OFFICIAL_CONSTANT_BASELINE.some((i) => i.literal === "0.80.0"))
      assert.ok(readFileSync(join(bad, "src/client-version.mjs"), "utf8").includes("0.80.1"))
    } finally {
      rmSync(bad, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
