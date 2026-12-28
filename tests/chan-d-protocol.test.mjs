// 通道 D（协议与端点精确性）回归测试：只断言本通道改动的行为，不依赖设备密钥与注册流程。
// 代理环境免疫：入口清空代理环境变量，所有请求都注入假 fetch。
delete process.env.HTTPS_PROXY
delete process.env.HTTP_PROXY
delete process.env.DUCKAI_PROXY

import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { detectLocalLogin, readImportedAccess, summarizeDetection } from "../src/local-import.mjs"
import {
  REFERRAL_CODE_BODY,
  REFERRAL_CODE_PATH,
  REFERRAL_ME_PATH,
  fetchReferralMe,
  readReferralMe,
} from "../src/referrals.mjs"
import { OAuthError, refreshAccessToken } from "../src/oauth.mjs"
import { OFFICIAL_UA } from "../src/http.mjs"

const NOW = () => 1_767_225_600_000
const ACCESS = "chand-fictional-access-value"
const REFRESH = "CHAND-SECRET-REFRESH"

function sandbox(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "pw-chand-"))
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), "utf8")
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function recorder(routes = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    const path = new URL(href).pathname
    const spec = routes[path] ?? { status: 404, body: { error: { code: "not_found" } } }
    const out = typeof spec === "function" ? await spec(href, init) : spec
    if (out instanceof Error) throw out
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { "content-type": "application/json" },
    })
  }
  return { calls, fetchImpl }
}

// ── R10：本机导入的坏 JSON 不许把凭据片段带进 parseError / 摘要行 ──────────────────

test("R10：坏 JSON 的 parseError 只留错误类型，不回显 accessToken / refreshToken 片段", () => {
  // 构造一个「JSON.parse 报错时会回显输入窗口」的坏文件：token 正好落在错误位置之后
  const broken = `{"claudeAiOauth": {"accessToken": ${ACCESS}, "refreshToken": "${REFRESH}"`
  const box = sandbox({ ".phanthy-code/.credentials.json": broken })
  try {
    const detection = detectLocalLogin({ home: box.root, now: NOW })
    const entry = detection.candidates[0]
    assert.equal(entry.exists, true)
    assert.equal(entry.classification, undefined, "坏 JSON 不许产出分类")
    assert.equal(typeof entry.parseError, "string")
    assert.ok(entry.parseError.length > 0, "parseError 仍要非空，语义不能退化成「没有错误」")
    assert.match(entry.parseError, /读取或解析失败（SyntaxError）/)

    for (const secret of [ACCESS, REFRESH, "eyJhbGciOiJIUzI1NiJ9"]) {
      assert.equal(entry.parseError.includes(secret), false, `parseError 不许含凭据片段：${secret}`)
      assert.equal(JSON.stringify(detection).includes(secret), false, `整份检测结果不许含凭据片段：${secret}`)
    }

    const summary = summarizeDetection(detection)
    assert.match(summary.lines[0], /存在但无法解析/)
    for (const secret of [ACCESS, REFRESH, "eyJhbGciOiJIUzI1NiJ9"]) {
      assert.equal(summary.lines[0].includes(secret), false, `摘要行不许含凭据片段：${secret}`)
    }

    assert.throws(
      () => readImportedAccess({ home: box.root, now: NOW }),
      (error) => {
        assert.equal(error?.reason, "local_login_not_importable")
        for (const secret of [ACCESS, REFRESH]) assert.equal(error.message.includes(secret), false)
        return true
      },
    )
  } finally {
    box.cleanup()
  }
})

test("R10：可读文件仍按原分类走（脱敏没把正常路径改坏）", () => {
  const box = sandbox({
    ".phanthy-code/.credentials.json": { claudeAiOauth: { accessToken: ACCESS, expiresAt: NOW() + 1_200_000 } },
  })
  try {
    const detection = detectLocalLogin({ home: box.root, now: NOW })
    assert.equal(detection.importable, true)
    assert.equal(detection.candidates[0].parseError, undefined)
    assert.match(summarizeDetection(detection).lines[0], /剩余 1200 秒/)
  } finally {
    box.cleanup()
  }
})

// ── R10：换票端点回非 JSON 时不许把响应体片段（可能回显 refresh_token）进错误串 ─────────

test("R10：/oauth/token 回非 JSON 时错误只报形状，不回显响应体片段", async () => {
  const echoed = `<html>gateway echo: refresh_token=${REFRESH}&access_token=${ACCESS}</html>`
  const fetchImpl = async () => new Response(echoed, { status: 200, headers: { "content-type": "text/html" } })

  await assert.rejects(
    () => refreshAccessToken({ refreshToken: REFRESH, fetchImpl }),
    (error) => {
      assert.ok(error instanceof OAuthError)
      assert.equal(error.code, "upstream_error", "分类不变")
      assert.equal(error.status, 200)
      assert.match(error.message, /不是 JSON/)
      assert.match(error.message, /text\/html/, "要留下可诊断的形状信息")
      assert.match(error.message, /\d+ 字节/)
      for (const secret of [REFRESH, ACCESS, "gateway echo"]) {
        assert.equal(error.message.includes(secret), false, `错误串不许含响应体片段：${secret}`)
      }
      return true
    },
  )
})

test("换票失败仍保留上游 JSON 原文（脱敏只作用于非 JSON 响应）", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { code: "invalid_grant", message: "Refresh token is invalid or expired." } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })
  await assert.rejects(
    () => refreshAccessToken({ refreshToken: "r", fetchImpl }),
    (error) => {
      assert.equal(error.code, "invalid_grant")
      assert.match(error.message, /invalid or expired/i)
      return true
    },
  )
})

// ── /api/oauth/referrals/me：顶层与嵌套两种字段层级都要认 ─────────────────────────

const ME_TOP_LEVEL = {
  schema_version: 2,
  program_status: "active",
  eligible_to_invite: true,
  eligibility_reason: null,
  reward_points: "9000",
  reward_tiers: [9000, "bad", 12000],
  tier_granted_count: 1,
  tier_allocated_count: 2,
  next_reward_points: 12000,
  daily_limit: 5,
  total_limit: 50,
  remaining_slots: 48,
  code: "LEAK-CODE",
  share_url: "https://evil.example/r/LEAK-CODE",
}

test("/referrals/me：顶层字段形状也认，且不夹带 code / share_url", () => {
  const me = readReferralMe(ME_TOP_LEVEL)
  assert.equal(me.schemaVersion, 2)
  assert.equal(me.eligible, true, "顶层 eligible_to_invite 不能被读成 false（否则会静默不发取码请求）")
  assert.equal(me.programStatus, "active")
  assert.equal(me.rewardPoints, 9000)
  assert.deepEqual(me.rewardTiers, [9000, 12000], "非数字 tier 要丢掉")
  assert.equal(me.tierGrantedCount, 1)
  assert.equal(me.nextRewardPoints, 12000)
  assert.equal(me.dailyLimit, 5)
  assert.equal(me.remainingSlots, 48)

  const text = JSON.stringify(me)
  for (const forbidden of ["LEAK-CODE", "evil.example"]) assert.equal(text.includes(forbidden), false)
})

test("/referrals/me：嵌套形状不变（优先级仍是嵌套优先）", () => {
  const nested = {
    schema_version: 1,
    referral: { program_status: "active", eligible_to_invite: false, eligibility_reason: "desktop_activation_required" },
    eligible_to_invite: true,
    program_status: "top-level-should-lose",
  }
  const me = readReferralMe(nested)
  assert.equal(me.eligible, false, "嵌套带白名单字段时以嵌套为准")
  assert.equal(me.eligibilityReason, "desktop_activation_required")
  assert.equal(me.programStatus, "active")

  const empty = readReferralMe({})
  assert.equal(empty.eligible, false)
  assert.equal(empty.rewardPoints, null)
  assert.deepEqual(empty.rewardTiers, [])
})

test("fetchReferralMe：顶层形状直通（说明前置资格判断会用上真实值）", async () => {
  const { fetchImpl } = recorder({ [REFERRAL_ME_PATH]: { body: ME_TOP_LEVEL } })
  const res = await fetchReferralMe({ type: "oauth", access: "access-test" }, { fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.me.eligible, true)
  assert.doesNotMatch(JSON.stringify(res.me), /LEAK-CODE/)
})

// ── 端点与头集合快照（R2 / 端点精确性）──────────────────────────────────────────

test("端点常量与取码 body 与规范一致", () => {
  assert.equal(REFERRAL_ME_PATH, "/api/oauth/referrals/me")
  assert.equal(REFERRAL_CODE_PATH, "/api/oauth/referrals/code")
  assert.deepEqual(REFERRAL_CODE_BODY, {})
  assert.equal(Object.isFrozen(REFERRAL_CODE_BODY), true)
})

test("GET /referrals/me 的线上形状：官方数据面 UA、Bearer、redirect manual、无浏览器头", async () => {
  const { calls, fetchImpl } = recorder({ [REFERRAL_ME_PATH]: { body: ME_TOP_LEVEL } })
  await fetchReferralMe({ type: "oauth", access: "access-test" }, { fetchImpl })

  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url, "https://code.phanthy.com/api/oauth/referrals/me")
  assert.equal(call.init.method, "GET")
  assert.equal(call.init.body, undefined, "GET /me 不带 body")
  assert.equal(call.init.redirect, "manual", "3xx 必须手动处理，不许自动跟随")
  assert.equal(call.init.headers.authorization, "Bearer access-test")
  // 只锁「数据面 CLAUDE CLI 家族」这个协议事实，具体版本由 http.mjs 单点维护
  assert.equal(call.init.headers["user-agent"], OFFICIAL_UA, "数据面必须用官方 CLI UA")
  assert.match(OFFICIAL_UA, /^phanthy-code-cli\/\d+\.\d+\.\d+$/, "数据面 UA 形状不能漂")
  assert.equal(OFFICIAL_UA.includes("claude-cli"), false, "不许把推理面 UA 用到数据面")
  assert.equal(call.init.headers["accept"], "application/json")

  const names = Object.keys(call.init.headers).map((name) => name.toLowerCase())
  for (const banned of ["sec-ch-ua", "sec-fetch-site", "sec-fetch-mode", "priority", "accept-language"]) {
    assert.equal(names.includes(banned), false, `不许出现浏览器头：${banned}`)
  }
  for (const name of names) {
    assert.equal(name.startsWith("sec-"), false, `不许出现 sec-* 头：${name}`)
    assert.equal(name.startsWith("x-desktop-"), false, "GET /me 不带设备签名头")
  }
  assert.equal(names.includes("x-phanthy-client-source"), true, "官方客户端来源头要在")
  assert.equal(call.init.signal instanceof AbortSignal, true, "必须有超时信号")
})
