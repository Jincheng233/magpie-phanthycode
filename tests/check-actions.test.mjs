import test from "node:test"
import assert from "node:assert/strict"

import {
  parseVer,
  isRateLimitBody,
  classifyAction,
  resolveExit,
} from "../scripts/check-actions.mjs"

test("parseVer 解析 semver 并容错 v 前缀", () => {
  assert.deepEqual(parseVer("v2"), [2, null, null])
  assert.deepEqual(parseVer("2.6.0"), [2, 6, 0])
  assert.equal(parseVer("main"), null)
  assert.equal(parseVer("7.0.0-beta.1"), null)
})

test("isRateLimitBody 识别 API rate limit 限流体，不误判普通错误", () => {
  assert.equal(
    isRateLimitBody({ message: "API rate limit exceeded for 1.2.3.4." }),
    true,
  )
  assert.equal(
    isRateLimitBody({ message: "Not Found", documentation_url: "https://docs" }),
    false,
  )
  assert.equal(isRateLimitBody(null), false)
  assert.equal(isRateLimitBody({}), false)
})

test("40 位 SHA 引用单列为 pinned，不算浮动", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567"
  assert.equal(classifyAction({ ref: sha, latest: "v7", offline: false, rateLimited: false }), "pinned")
  // pinned 不因 latest 落后而变 behind
  assert.equal(classifyAction({ ref: sha, latest: "v9", offline: false, rateLimited: false }), "pinned")
})

test("非 semver 引用判浮动，semver 与最新比较判 ok/behind", () => {
  assert.equal(classifyAction({ ref: "main", latest: "v7", offline: false, rateLimited: false }), "float")
  assert.equal(classifyAction({ ref: "v7", latest: "v7", offline: false, rateLimited: false }), "ok")
  assert.equal(classifyAction({ ref: "v7", latest: "v8", offline: false, rateLimited: false }), "behind")
  assert.equal(classifyAction({ ref: "v7.0", latest: "v7.2", offline: false, rateLimited: false }), "behind")
})

test("查不到最新版：限流单独成 ratelimited，其余为 unknown", () => {
  assert.equal(classifyAction({ ref: "v7", latest: null, offline: false, rateLimited: true }), "ratelimited")
  assert.equal(classifyAction({ ref: "v7", latest: null, offline: false, rateLimited: false }), "unknown")
})

test("离线模式只列清单，不判 unknown", () => {
  assert.equal(classifyAction({ ref: "v7", latest: null, offline: true, rateLimited: false }), "skip")
})

test("退出码：behind 恒为 2；CI 下 unknown/ratelimited 失败，本地只警告", () => {
  assert.equal(resolveExit({ behind: 1, unknown: 0, ratelimited: 0, ci: false }), 2)
  assert.equal(resolveExit({ behind: 0, unknown: 0, ratelimited: 0, ci: true }), 0)
  assert.equal(resolveExit({ behind: 0, unknown: 2, ratelimited: 0, ci: true }), 1)
  assert.equal(resolveExit({ behind: 0, unknown: 0, ratelimited: 1, ci: true }), 1)
  // 本地即使查不到也不阻断
  assert.equal(resolveExit({ behind: 0, unknown: 3, ratelimited: 1, ci: false }), 0)
})
