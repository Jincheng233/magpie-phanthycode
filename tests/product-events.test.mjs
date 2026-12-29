import test from "node:test"
import assert from "node:assert/strict"

import {
  LOCAL_PRODUCT_EVENTS_PATH,
  MAX_EVENT_BYTES,
  MAX_LOCAL_BATCH_BYTES,
  MAX_LOCAL_BATCH_EVENTS,
  PRODUCT_EVENTS,
  PRODUCT_EVENTS_PATH,
  PRODUCT_EVENT_SOURCE,
  buildLocalProductEventsRequest,
  buildProductEventPayload,
  buildProductEventsEnvelope,
  dailyBudgetFor,
  fireProductEvent,
  sendProductEvent,
  splitProductEventBatches,
} from "../src/product-events.mjs"
import { BASE } from "../src/context.mjs"

const AUTH = { access: "access-telemetry" }

function recorder() {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(null, { status: 200 })
  }
  return { calls, fetchImpl }
}

test("产品事件信封按官方前端口径生成：source / install_id_hash / app_version / platform / os_version / arch / events", () => {
  const { payload, token } = buildProductEventPayload(PRODUCT_EVENTS.loginSucceeded, {
    auth: AUTH,
    detail: { model: "phanthy-fast", token: "SHOULD_NOT_LEAK", account: "acct" },
    now: () => Date.parse("2026-12-30T03:00:00.000Z"),
    sessionId: "  sess-1  ",
    dedupeKey: "dedupe-1",
  })
  assert.equal(token, "access-telemetry")
  assert.deepEqual(Object.keys(payload).sort(), [
    "dedupe_key", "event_name", "occurred_at", "properties", "session_id",
  ])
  assert.equal(payload.event_name, "login_succeeded")
  assert.equal(payload.occurred_at, "2026-12-30T03:00:00.000Z")
  assert.equal(payload.dedupe_key, "dedupe-1")
  assert.equal(payload.session_id, "sess-1")
  assert.deepEqual(payload.properties, { model: "phanthy-fast" }, "凭据类字段不能进 properties")

  const noSession = buildProductEventPayload(PRODUCT_EVENTS.messageSent, { now: () => 1_700_000_000_000 })
  assert.equal("session_id" in noSession.payload, false)
  assert.match(noSession.payload.dedupe_key, /^message_sent:/)

  const envelope = buildProductEventsEnvelope([payload], {
    installIdHash: "hash-abc",
    appVersion: "2.56.3",
    platform: "win32",
    osVersion: "10.0.26300",
    arch: "x64",
  })
  assert.deepEqual(envelope, {
    source: PRODUCT_EVENT_SOURCE,
    install_id_hash: "hash-abc",
    app_version: "2.56.3",
    platform: "win32",
    os_version: "10.0.26300",
    arch: "x64",
    events: [payload],
  })
  assert.equal(envelope.source, "desktop")
})

test("云端代发桥：只发 Content-Type + 可选 Authorization，无 UA/accept/x-product-anonymous，64KiB 上限", async () => {
  const { calls, fetchImpl } = recorder()
  const result = await sendProductEvent(PRODUCT_EVENTS.appDailyActive, { auth: AUTH, fetchImpl })
  assert.equal(result.sent, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BASE}${PRODUCT_EVENTS_PATH}`)
  assert.deepEqual(calls[0].init.headers, {
    "content-type": "application/json",
    authorization: "Bearer access-telemetry",
  })
  const body = JSON.parse(String(calls[0].init.body))
  assert.equal(body.source, "desktop")
  assert.equal(typeof body.install_id_hash, "string")
  assert.equal(body.app_version, "2.56.3")
  assert.equal(body.events.length, 1)
  assert.equal(body.events[0].event_name, "app_daily_active")
  assert.match(body.events[0].occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

  const anonymous = recorder()
  await sendProductEvent(PRODUCT_EVENTS.apiRequestFailed, { fetchImpl: anonymous.fetchImpl })
  assert.deepEqual(anonymous.calls[0].init.headers, { "content-type": "application/json" })
  assert.equal(anonymous.calls[0].init.headers["x-product-anonymous"], undefined)
  assert.equal(anonymous.calls[0].init.headers["user-agent"], undefined)
  assert.equal(anonymous.calls[0].init.headers.accept, undefined)

  const big = recorder()
  const skipped = await sendProductEvent(PRODUCT_EVENTS.messageSent, {
    fetchImpl: big.fetchImpl,
    detail: { blob: "x".repeat(MAX_EVENT_BYTES) },
  })
  assert.deepEqual(skipped, { sent: false, reason: "too_large" })
  assert.equal(big.calls.length, 0)
})

test("本地上传 /api/product-events：Content-Type + 可选 Authorization / X-Product-Anonymous，50 条 / 48KiB 分批", () => {
  const built = buildLocalProductEventsRequest([], { anonymous: true })
  assert.equal(built.url, `${BASE}${LOCAL_PRODUCT_EVENTS_PATH}`)
  assert.deepEqual(built.headers, {
    "content-type": "application/json",
    "x-product-anonymous": "1",
  })
  assert.equal(built.tooLarge, false)

  const authed = buildLocalProductEventsRequest([], { auth: AUTH, anonymous: true, account: true })
  assert.deepEqual(authed.headers, {
    "content-type": "application/json",
    authorization: "Bearer access-telemetry",
  }, "有账号时不发 X-Product-Anonymous")

  const events = Array.from({ length: MAX_LOCAL_BATCH_EVENTS + 3 }, (_, i) => ({
    event_name: "message_sent", properties: { i }, occurred_at: "2026-12-30T03:00:00.000Z", dedupe_key: `d-${i}`,
  }))
  const batches = splitProductEventBatches(events)
  assert.equal(batches.length, 2)
  assert.equal(batches[0].length, MAX_LOCAL_BATCH_EVENTS)
  assert.equal(batches[1].length, 3)
  for (const batch of batches) {
    const body = JSON.stringify(buildProductEventsEnvelope(batch))
    assert.ok(Buffer.byteLength(body, "utf8") <= MAX_LOCAL_BATCH_BYTES)
  }
})

test("产品事件日预算按事件分级，fireProductEvent 吞掉所有异常", async () => {
  assert.equal(dailyBudgetFor(PRODUCT_EVENTS.appDailyActive), 1)
  assert.equal(dailyBudgetFor(PRODUCT_EVENTS.loginSucceeded), 5)
  assert.equal(dailyBudgetFor(PRODUCT_EVENTS.messageSent), 200)
  assert.equal(dailyBudgetFor(PRODUCT_EVENTS.apiRequestFailed), 100)
  assert.equal(dailyBudgetFor("unknown_event"), 0)

  const outcome = await fireProductEvent(PRODUCT_EVENTS.loginSucceeded, {
    fetchImpl: async () => { throw new Error("network down") },
  })
  assert.deepEqual(outcome, { sent: false, reason: "Error" })
})
