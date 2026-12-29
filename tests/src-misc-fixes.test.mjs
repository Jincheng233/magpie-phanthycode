/**
 * src 杂项修复回归（8 条审计缺陷）。
 * 覆盖：reg GBK 解码 / 客户端探测启动开销与缓存键 / 产品事件日预算 /
 * 熔断 reason 脱敏 / usage-cache readSWR 淘汰与 abort / outbound-budget 时钟回拨 /
 * store 原子重命名重试 / registration 空 Bearer 头。
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-src-misc-", {
  env: { PHANTHY_DISABLE_PRODUCT_EVENTS: "" },
  unset: ["PHANTHY_DISABLE_PRODUCT_EVENTS"],
})

const {
  CLIENT_INSTALL_DIR_ENV,
  SIDECAR_PATH_ENV,
  MAX_SIDECAR_SCAN_FILES,
  decodeRegOutput,
  cleanWindowsPath,
  windowsDiscoveryCacheKey,
  resetSdkConstantsCache,
  readLocalSdkConstants,
} = await import("../src/client-version.mjs")

const {
  PRODUCT_EVENTS,
  consumeProductEventBudget,
  resetProductEventBudget,
  sendProductEvent,
} = await import("../src/product-events.mjs")

const {
  sanitizeHaltReason,
  markHalt,
  readHalt,
  assertNotHalted,
  clearHalt,
} = await import("../src/account-halt.mjs")

const { createUsageCache } = await import("../src/usage-cache.mjs")
const { createOutboundBudget } = await import("../src/outbound-budget.mjs")
const { renameWithRetry, writeJson } = await import("../src/store.mjs")
const { buildRegistrationRequest } = await import("../src/registration.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")

function temporaryDirectory(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

// ---------- 1. reg.exe GBK 解码 ----------

test("decodeRegOutput：按 OEM 码页解码 GBK 路径，不产生 U+FFFD（UTF-8 解码会坏）", () => {
  // "C:\程序\PhanthyWork.exe" 的 GBK 字节：程序 = B3 CC D0 F2
  const gbk = Buffer.from([
    0x43, 0x3a, 0x5c, 0xb3, 0xcc, 0xd0, 0xf2, 0x5c,
    0x50, 0x68, 0x61, 0x6e, 0x74, 0x68, 0x79, 0x57, 0x6f, 0x72, 0x6b, 0x2e, 0x65, 0x78, 0x65,
  ])
  const expected = "C:\\程序\\PhanthyWork.exe"
  const decoded = decodeRegOutput(gbk)
  assert.equal(decoded, expected)
  assert.equal(decoded.includes("\uFFFD"), false, "GBK 路径不得被解成替换符")
  // 对照：UTF-8 解码确实会坏，证明修复必要
  assert.notEqual(gbk.toString("utf8"), expected)
  assert.equal(decodeRegOutput(Buffer.alloc(0)), "")
})

test("cleanWindowsPath：剥引号、展开 %VAR%、去 DisplayIcon 序号、兼容 REG_EXPAND_SZ、拒非盘符", () => {
  assert.equal(cleanWindowsPath('"C:\\Program Files\\PhanthyWork\\"'), "C:\\Program Files\\PhanthyWork")
  // %VAR% 展开：用测试自设的确定性变量，不依赖 Windows 专有 env（CI 跑在 Linux，
  // process.env.ProgramFiles 不存在会让期望值变成 "undefined\\…" 而误判）。
  const probeKey = "MAGPIE_CLEANPATH_PROBE"
  const probeVal = "Z:\\probe"
  process.env[probeKey] = probeVal
  try {
    assert.equal(cleanWindowsPath(`%${probeKey}%\\PhanthyWork`), `${probeVal}\\PhanthyWork`)
  } finally {
    delete process.env[probeKey]
  }
  assert.equal(cleanWindowsPath("C:\\path\\icon.exe, 3"), "C:\\path\\icon.exe")
  assert.equal(cleanWindowsPath("\\\\server\\share\\x"), "\\\\server\\share\\x")
  assert.equal(cleanWindowsPath("not-a-drive-path"), "")
  assert.equal(cleanWindowsPath(""), "")
})

test("windowsDiscoveryCacheKey：纳入 os.homedir()，且随关键 env 变化", async () => {
  const os = await import("node:os")
  const key = JSON.parse(windowsDiscoveryCacheKey({}))
  assert.ok(key.includes(os.homedir()), "缓存键必须包含 os.homedir()")
  const a = windowsDiscoveryCacheKey({ SystemDrive: "C:" })
  const b = windowsDiscoveryCacheKey({ SystemDrive: "D:" })
  assert.notEqual(a, b, "换盘符必须换缓存键")
})

// ---------- 2. 客户端探测启动开销 ----------

test("MAX_SIDECAR_SCAN_FILES 收敛为 2（1 文件 1 窗口，最多 sidecar + codeo）", () => {
  assert.equal(MAX_SIDECAR_SCAN_FILES, 2)
})

test("readLocalSdkConstants：2 文件上限下仍能从 sidecar + codeo 拿全 5 字段（不降精度）", () => {
  const dir = temporaryDirectory("pw-scan-")
  try {
    const sidecar = join(dir, "claude-sidecar.exe")
    const codeo = join(dir, "phanthy-codeo.exe")
    writeFileSync(
      sidecar,
      'qU="0.80.0" KQ="2.1.92" "nodejs.org/download/release/v24.3.0/" claude-cli/2.1.92 (external, cli)',
    )
    writeFileSync(codeo, '_L="0.2.23" phanthy-codeo/0.2.23')

    resetSdkConstantsCache()
    const result = readLocalSdkConstants({
      env: { [CLIENT_INSTALL_DIR_ENV]: dir, [SIDECAR_PATH_ENV]: "" },
      platform: "win32",
      now: () => 1_000_000,
    })
    assert.deepEqual(result, {
      sdkVersion: "0.80.0",
      runtimeVersion: "v24.3.0",
      claudeCliVersion: "2.1.92",
      inferenceUa: "claude-cli/2.1.92 (external, cli)",
      codeoUa: "phanthy-codeo/0.2.23",
    })
    resetSdkConstantsCache()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 3. 产品事件日预算 ----------

test("产品事件日预算：超限静默丢弃，未知事件无预算，跨天重置", () => {
  const day1 = Date.parse("2026-12-30T03:00:00.000Z")
  const day2 = Date.parse("2026-12-31T03:00:00.000Z")
  resetProductEventBudget()

  // message_sent 上限 200
  for (let i = 0; i < 200; i += 1) {
    assert.equal(consumeProductEventBudget(PRODUCT_EVENTS.messageSent, { now: () => day1 }).allowed, true)
  }
  assert.deepEqual(
    consumeProductEventBudget(PRODUCT_EVENTS.messageSent, { now: () => day1 }),
    { allowed: false, reason: "budget_exceeded" },
  )
  // 跨天重置
  assert.equal(consumeProductEventBudget(PRODUCT_EVENTS.messageSent, { now: () => day2 }).allowed, true)

  // 未知事件无预算档
  assert.deepEqual(consumeProductEventBudget("unknown_event", { now: () => day1 }), {
    allowed: false, reason: "no_budget",
  })
  resetProductEventBudget()
})

test("sendProductEvent：超日预算时静默丢弃且不发请求", async () => {
  const day = Date.parse("2026-12-30T03:00:00.000Z")
  resetProductEventBudget()
  for (let i = 0; i < 200; i += 1) {
    consumeProductEventBudget(PRODUCT_EVENTS.messageSent, { now: () => day })
  }
  let called = 0
  const fetchImpl = async () => {
    called += 1
    return new Response(null, { status: 200 })
  }
  const result = await sendProductEvent(PRODUCT_EVENTS.messageSent, {
    fetchImpl,
    now: () => day,
  })
  assert.deepEqual(result, { sent: false, reason: "budget_exceeded" })
  assert.equal(called, 0, "超预算不得发出任何请求")
  resetProductEventBudget()
})

// ---------- 4. 熔断 reason 脱敏 ----------

test("sanitizeHaltReason：只保留命中片段，绝不落上游原文/凭据", () => {
  const raw = '{"error":{"message":"当前账户已被封禁，请加微信群联系客服处理","token":"SECRET_TOKEN_XYZ"}}'
  const sanitized = sanitizeHaltReason(raw)
  assert.equal(sanitized, "当前账户已被封禁")
  assert.equal(sanitized.includes("SECRET_TOKEN_XYZ"), false)
  assert.equal(sanitizeHaltReason("disabled_account"), "disabled_account")
  assert.equal(sanitizeHaltReason("account_frozen"), "account_frozen")
  assert.equal(sanitizeHaltReason("完全无关的文本"), "terminal_ban")
})

test("markHalt 落盘 reason 已脱敏，assertNotHalted 消息不含原文", () => {
  const account = "acct-sanitize"
  const raw = '{"error":{"message":"账号已被封禁","token":"SECRET_TOKEN_XYZ"}}'
  try {
    markHalt(account, { reason: raw })
    const record = readHalt(account)
    assert.equal(record.reason, "账号已被封禁")
    assert.equal(JSON.stringify(record).includes("SECRET_TOKEN_XYZ"), false)
    assert.throws(
      () => assertNotHalted(account),
      (error) => {
        assert.equal(error.message.includes("SECRET_TOKEN_XYZ"), false)
        assert.match(error.message, /账号已被封禁/)
        return true
      },
    )
  } finally {
    clearHalt(account)
  }
})

// ---------- 5. usage-cache readSWR ----------

test("readSWR：调用 sweep 淘汰过期失败记录，过期成功值仍作 stale 保留", async () => {
  let at = 0
  const cache = createUsageCache({ ttlMs: 10, failTtlMs: 5, now: () => at })
  const failure = new Error("bad gateway")
  await assert.rejects(cache.read("a", async () => {
    throw failure
  }))
  at = 6
  assert.equal(cache.size, 1, "过期失败条目仍在缓存中")
  const value = await cache.readSWR("a", async () => "ok")
  assert.equal(value, "ok", "过期失败条目被 sweep 后重新计算")
  assert.equal(cache.size, 1, "已替换为新的成功条目")
})

test("readSWR：signal 已 abort 时不返回过期值", async () => {
  let at = 0
  const cache = createUsageCache({ ttlMs: 10, now: () => at })
  await cache.readSWR("k", async () => "old")
  at = 11
  const controller = new AbortController()
  const reason = new Error("cancelled")
  controller.abort(reason)
  await assert.rejects(
    () => cache.readSWR("k", async () => "new", { signal: controller.signal }),
    (error) => error === reason,
  )
})

// ---------- 6. outbound-budget 时钟回拨 ----------

test("outbound-budget：时钟回拨时钳制当前时间，预算不因未来时间戳永不释放", () => {
  let clock = 1_000
  const budget = createOutboundBudget({ windowMs: 1_000, maxCalls: 2, now: () => clock })
  assert.equal(budget.allow("a", { now: () => clock }), true)
  assert.equal(budget.allow("a", { now: () => clock }), true)
  assert.equal(budget.allow("a", { now: () => clock }), false, "窗口内已满")

  // 时钟回拨到 500：必须钳到上次的 1000，仍满
  clock = 500
  assert.equal(budget.allow("a", { now: () => clock }), false, "回拨不得释放预算")
  assert.equal(budget.remaining("a", { now: () => clock }), 0)

  // 推进过窗口后释放
  clock = 2_500
  assert.equal(budget.allow("a", { now: () => clock }), true)
})

// ---------- 7. store 原子重命名重试 ----------

test("renameWithRetry：EPERM/EBUSY 有限次退避重试后成功", () => {
  let calls = 0
  const rename = () => {
    calls += 1
    if (calls < 3) {
      const error = new Error("denied")
      error.code = "EPERM"
      throw error
    }
  }
  assert.equal(renameWithRetry("tmp", "file", { rename, baseDelayMs: 0 }), true)
  assert.equal(calls, 3, "前两次 EPERM 后第三次成功")
})

test("renameWithRetry：不可重试码立即抛出；持续 EBUSY 重试耗尽后抛出", () => {
  let calls = 0
  const enoent = () => {
    calls += 1
    const error = new Error("missing")
    error.code = "ENOENT"
    throw error
  }
  assert.throws(() => renameWithRetry("tmp", "file", { rename: enoent, baseDelayMs: 0 }), /missing/)
  assert.equal(calls, 1, "ENOENT 不重试")

  let busy = 0
  const ebusy = () => {
    busy += 1
    const error = new Error("busy")
    error.code = "EBUSY"
    throw error
  }
  assert.throws(() => renameWithRetry("tmp", "file", { rename: ebusy, retries: 2, baseDelayMs: 0 }), /busy/)
  assert.equal(busy, 3, "retries=2 时共尝试 3 次")
})

test("writeJson：正常路径仍原子写成功", () => {
  const dir = temporaryDirectory("pw-store-")
  try {
    const file = join(dir, "nested", "value.json")
    assert.equal(writeJson(file, { ok: true }), true)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ok: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 8. registration 空 Bearer 头 ----------

function fakeRecord() {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  return {
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    accountScope: "scope-misc",
  }
}

const POLICY = { bindingSigner: "device", headerSigner: "identity", deviceKeyDistinct: true }

test("buildRegistrationRequest：缺 accessToken 时不写空 Bearer 头", () => {
  const record = fakeRecord()
  const built = buildRegistrationRequest({
    record,
    policy: POLICY,
    sessionKeyPublicKey: record.inferencePublicKey,
    accountScope: record.accountScope,
    now: () => 1_767_225_600_000,
    nonce: "NONCE_MISC_0000000000000000000",
  })
  assert.equal(Object.prototype.hasOwnProperty.call(built.headers, "authorization"), false)
  assert.equal(built.headers.authorization, undefined)
})

test("buildRegistrationRequest：有 accessToken 时正常写 Bearer 头", () => {
  const record = fakeRecord()
  const built = buildRegistrationRequest({
    record,
    policy: POLICY,
    sessionKeyPublicKey: record.inferencePublicKey,
    accountScope: record.accountScope,
    accessToken: "access-misc",
    now: () => 1_767_225_600_000,
    nonce: "NONCE_MISC_0000000000000000001",
  })
  assert.equal(built.headers.authorization, "Bearer access-misc")
})
