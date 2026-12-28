// 通道 C（节奏 / 额度 / 缓存）回归：签到判定、缓存抖动、额度窗口临期兜底。
// 单测必须对代理免疫：先把代理环境变量存档，再清空，结束时还原。
import test from "node:test"
import assert from "node:assert/strict"

import { DAILY_CLAIM_PATH, createDailyActivity, rewardsPath } from "../src/activity.mjs"
import { createUsageCache } from "../src/usage-cache.mjs"
import { buildUsageReport } from "../src/usage-windows.mjs"

const PROXY_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "DUCKAI_PROXY", "https_proxy", "http_proxy"]
const savedProxy = {}
for (const key of PROXY_KEYS) {
  if (process.env[key] !== undefined) savedProxy[key] = process.env[key]
  delete process.env[key]
}
test.after(() => {
  for (const [key, value] of Object.entries(savedProxy)) process.env[key] = value
})

const ID = "inst_chan_c_0001"
const AUTH = { access: "access-chan-c", metadata: { openid: "o_chan_c", guid: "g_chan_c" } }
const SIGN = (canonical) => `sig(${canonical.length})`
const INSTALL = { installationId: ID, sign: SIGN }
const NOW = Date.parse("2026-11-08T02:00:00Z")

function recorder(responses) {
  const calls = []
  const request = async (options) => {
    calls.push(options)
    const next = responses.shift()
    if (typeof next === "function") return next(options)
    return next ?? { status: 200, body: {} }
  }
  return { calls, request }
}

function dailyOf(responses) {
  const { calls, request } = recorder(responses)
  return { calls, daily: createDailyActivity({ request, now: () => NOW }) }
}

const bill = (id, points, eventName = "每日签到") => ({
  bill_id: id,
  points,
  event_name: eventName,
  biz_type: "reward_grant",
})

// ── 签到判定（SPEC §9.5②）────────────────────────────────────────────────

test("claim：没有账单也没有可比余额时保持 claimed，不凭空降级成 done", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: {} },
    { status: 200, body: {} },
    { status: 200, body: {} },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 0)
  assert.match(result.message, /已领取/)
  assert.equal(calls.length, 3)
  assert.equal(calls[0].path, rewardsPath())
  assert.equal(calls[1].path, DAILY_CLAIM_PATH)
  assert.equal(calls[2].path, rewardsPath())
})

test("claim：两侧账单都在且无新增 ⇒ done，credit 归零，文案今日已签到", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: { bills: [bill("b1", 10)] } },
    { status: 200, body: {} },
    { status: 200, body: { bills: [bill("b1", 10)] } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(result.outcome, "done")
  assert.equal(result.credit, 0)
  assert.equal(result.message, "今日已签到")
  assert.equal(calls.length, 3)
})

test("claim：账单没新增但钱包涨了 ⇒ 仍是 claimed，credit 取钱包涨幅", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: { bills: [bill("b1", 10)], wallet: { availablePoints: 100 } } },
    { status: 200, body: {} },
    { status: 200, body: { bills: [bill("b1", 10)], wallet: { availablePoints: 140 } } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 40)
  assert.equal(result.message, "今日签到 +40")
  assert.equal(calls.length, 3)
})

test("claim：响应体自带 rewards 信封 ⇒ 只发两次请求（省掉回读）", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: { bills: [bill("b1", 10)] } },
    { status: 200, body: { bills: [bill("b1", 10), bill("b2", 25)] } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(calls.length, 2, "claim 响应体已含账单，不该再回读一次 rewards")
  assert.equal(calls[1].path, DAILY_CLAIM_PATH)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 25)
  assert.deepEqual(result.names, ["每日签到"])
})

test("claim：{ok:true} 空壳不算信封，仍要回读余额（否则刚领到的积分会被算成 0）", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: { bills: [bill("b1", 10)] } },
    { status: 200, body: { ok: true } },
    { status: 200, body: { bills: [bill("b1", 10)] } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(calls.length, 3)
  assert.equal(result.outcome, "done")
})

test("claim：钱包型响应体也算信封 ⇒ 两次请求且涨幅进 credit", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: { wallet: { availablePoints: 100 } } },
    { status: 200, body: { wallet: { availablePoints: 130 } } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(calls.length, 2)
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 30)
})

test("claim：409 今日已签到 ⇒ done，且不再回读余额", async () => {
  const { calls, daily } = dailyOf([
    { status: 200, body: {} },
    { status: 409, body: { error: { code: "already_claimed" } } },
  ])
  const result = await daily.claim(AUTH, INSTALL)
  assert.equal(result.outcome, "done")
  assert.equal(calls.length, 2)
})

// ── 缓存抖动（R7）──────────────────────────────────────────────────────

test("抖动：random 归零时过期时刻精确等于 now()+ttlMs", async () => {
  let at = 0
  let computes = 0
  const cache = createUsageCache({ ttlMs: 60_000, now: () => at, random: () => 0 })
  const compute = async () => {
    computes += 1
    return computes
  }
  await cache.read("acct", compute)
  at = 59_999
  await cache.read("acct", compute)
  assert.equal(computes, 1, "ttl 未到，命中原值")
  at = 60_000
  await cache.read("acct", compute)
  assert.equal(computes, 2, "ttl 到点必须过期")
})

test("抖动：只缩短不延长，最坏提前到 (1-jitter)·ttl 过期", async () => {
  let at = 0
  let computes = 0
  const cache = createUsageCache({ ttlMs: 60_000, now: () => at, random: () => 0.999 })
  const compute = async () => {
    computes += 1
    return computes
  }
  await cache.read("acct", compute)
  at = 48_000 - 1
  await cache.read("acct", compute)
  assert.equal(computes, 1, "0.8·ttl 之前一定还新鲜")
  at = 60_000
  await cache.read("acct", compute)
  assert.equal(computes, 2, "ttl 到点一定过期，抖动绝不延长新鲜期")
})

test("抖动：jitter 0 关闭后 random 取值不再影响过期时刻", async () => {
  let at = 0
  let computes = 0
  const cache = createUsageCache({ ttlMs: 60_000, jitter: 0, now: () => at, random: () => 0.999 })
  const compute = async () => {
    computes += 1
    return computes
  }
  await cache.read("acct", compute)
  at = 59_999
  await cache.read("acct", compute)
  assert.equal(computes, 1)
  at = 60_000
  await cache.read("acct", compute)
  assert.equal(computes, 2)
})

test("抖动：参数校验（jitter 越界 / random 不是函数），无参仍可构造", () => {
  for (const jitter of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.2"]) {
    assert.throws(() => createUsageCache({ jitter }), TypeError)
  }
  assert.throws(() => createUsageCache({ random: 123 }), TypeError)
  assert.doesNotThrow(() => createUsageCache())
  assert.doesNotThrow(() => createUsageCache({ jitter: 0 }))
  assert.doesNotThrow(() => createUsageCache({ jitter: 1 }))
})

test("抖动：失败窗口 failTtlMs 不抖动，坏网关不会被锤得更频繁", async () => {
  let at = 0
  let attempts = 0
  const failure = new Error("上游 500")
  const cache = createUsageCache({
    ttlMs: 1_000,
    failTtlMs: 20_000,
    jitter: 0.9,
    random: () => 0.999,
    now: () => at,
  })
  const compute = async () => {
    attempts += 1
    throw failure
  }
  await assert.rejects(cache.read("acct", compute), (error) => error === failure)
  at = 19_999
  await assert.rejects(cache.read("acct", compute), (error) => error === failure)
  assert.equal(attempts, 1, "失败窗口内直接复用同一个错误，不重算")
  at = 20_000
  await assert.rejects(cache.read("acct", compute), (error) => error === failure)
  assert.equal(attempts, 2)
})

test("抖动：ttlMs 0 仍然是每次都重算", async () => {
  let computes = 0
  const cache = createUsageCache({ ttlMs: 0, jitter: 0.9, random: () => 0.5, now: () => 0 })
  const compute = async () => {
    computes += 1
    return computes
  }
  await cache.read("acct", compute)
  await cache.read("acct", compute)
  assert.equal(computes, 2)
})

// ── 额度窗口临期兜底（SPEC §十七）──────────────────────────────────────

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function walletFetcher(wallet, { plan = { name: "体验版" } } = {}) {
  return async (url) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === "/api/oauth/usage/summary") return json({ plan })
    if (pathname === "/api/work/rewards") return json({ wallet })
    throw new Error(`unexpected URL ${url}`)
  }
}

const optsOf = (wallet, extra) => ({
  auth: { access: "access-chan-c" },
  fetchImpl: walletFetcher(wallet, extra),
  key: "",
})

test("临期：上游只给 expiringWithin30Days、没给 nextExpiry 时仍要提示，且不挂时间字段", async () => {
  const usage = await buildUsageReport(
    optsOf({ availablePoints: 90, totalPoints: 100, expiringWithin30Days: 120, nextExpiry: null }),
  )
  assert.equal(usage.windows.length, 1)
  const window = usage.windows[0]
  assert.equal(window.name, "积分余额")
  assert.equal(window.used, 10)
  assert.match(window.display, /120 积分 30 天内到期/)
  assert.equal("runsOutAt" in window, false, "没有日期就不要挂 runsOutAt")
  assert.equal("runsOut" in window, false, "没有日期就不要挂 runsOut")
})

test("临期：nextExpiry 在时同时给出 runsOutAt 与 runsOut", async () => {
  const usage = await buildUsageReport(
    optsOf({
      availablePoints: 90,
      totalPoints: 100,
      expiringWithin30Days: 120,
      nextExpiry: "2026-12-20T00:00:00Z",
    }),
  )
  const window = usage.windows[0]
  assert.equal(window.runsOut, 120)
  assert.equal(window.runsOutAt, "2026-12-20T00:00:00.000Z")
  assert.match(window.display, /到期/)
})

test("临期：没有临期积分时不加任何临期字段", async () => {
  const usage = await buildUsageReport(
    optsOf({ availablePoints: 90, totalPoints: 100, expiringWithin30Days: 0, nextExpiry: null }),
  )
  const window = usage.windows[0]
  assert.equal(window.used, 10)
  assert.equal(window.display, "90 / 100")
  assert.equal("runsOut" in window, false)
})

test("窗口：钱包没有余额数据时不产窗口也不填 0", async () => {
  const usage = await buildUsageReport(optsOf({}))
  assert.deepEqual(usage.windows, [])
  assert.equal(typeof usage.error, "string")
  assert.ok(usage.error.length > 0)
})

test("窗口：只有 available 没有 total 时走钱包型 balance，且绝不带 used", async () => {
  const usage = await buildUsageReport(optsOf({ availablePoints: 77 }))
  assert.equal(usage.windows.length, 1)
  const window = usage.windows[0]
  assert.equal(window.name, "积分余额")
  assert.equal(window.balance, 77)
  assert.equal("used" in window, false)
})
