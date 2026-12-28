/**
 * 通道 B（身份 / 设备生命周期）测试：store.mjs 的「读失败四种状态」。
 *
 * 背景 / 防御的封号信号：设备身份文件读不出来时，若上层当成「没有记录」，就会另铸一把
 * identity 覆盖原文件 —— 同一台机器换设备，账号侧可能直接进 desktop_installation_conflict
 * 终态（PROTOCOL-INFERENCE §十二）。所以必须把「没有记录」和「这次读不出来」分开。
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "pw-chan-b-store-"))
process.env.USERPROFILE = home
process.env.HOME = home

const { readJson, readJsonState, writeJson } = await import("../src/store.mjs")

after(() => {
  rmSync(home, { recursive: true, force: true })
})

test("readJsonState：文件不存在是 missing —— 这才是真的「没有记录」", () => {
  const file = join(home, "nope", "nothing.json")
  const state = readJsonState(file)
  assert.equal(state.ok, false)
  assert.equal(state.reason, "missing")
  assert.equal(state.value, null)
  assert.equal(state.error?.code, "ENOENT")
})

test("readJsonState：正常文件是 ok，value 就是解析结果", () => {
  const file = join(home, "ok", "record.json")
  assert.equal(writeJson(file, { a: 1, nested: { b: [2, 3] } }), true)
  const state = readJsonState(file)
  assert.equal(state.ok, true)
  assert.equal(state.reason, "ok")
  assert.equal(state.error, null)
  assert.deepEqual(state.value, { a: 1, nested: { b: [2, 3] } })
})

test("readJsonState：坏 JSON 是 invalid（文件在，只是内容不是 JSON）", () => {
  const dir = join(home, "invalid")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "broken.json")
  writeFileSync(file, "{ this is not json", "utf8")
  const state = readJsonState(file)
  assert.equal(state.ok, false)
  assert.equal(state.reason, "invalid")
  assert.equal(state.value, null)
  assert.ok(state.error instanceof Error)
})

test("readJsonState：路径是目录 → unreadable（绝不是 missing，绝不能被当成没有）", () => {
  const file = join(home, "as-directory", "record.json")
  mkdirSync(file, { recursive: true })
  const state = readJsonState(file)
  assert.equal(state.ok, false)
  assert.equal(state.reason, "unreadable")
  assert.equal(state.value, null)
  assert.ok(String(state.error?.code ?? "").length > 0, "必须带上系统错误码，便于人判断")
  assert.notEqual(state.error?.code, "ENOENT")
})

test("readJsonState：父路径是普通文件 → 读不到（Windows 会把 ENOTDIR 报成 ENOENT，写盘侧兜底）", () => {
  const parent = join(home, "plain-file")
  writeFileSync(parent, "x", "utf8")
  const child = join(parent, "child.json")
  const state = readJsonState(child)
  // 平台差异：Windows/libuv 对 ERROR_PATH_NOT_FOUND 只给 ENOENT，所以这里可能报 missing，
  // 与「真的没有记录」在字符串上不可分。安全性不靠这里：同一个路径写盘必然失败（下面断言），
  // saveInstallation 于是 fail-closed（502，不覆盖任何东西、不铸新身份）。
  assert.equal(state.ok, false)
  assert.equal(state.value, null)
  assert.ok(state.reason === "unreadable" || state.reason === "missing")
  assert.equal(writeJson(child, { a: 1 }), false, "父路径是普通文件时写盘必须失败（上层据此 fail-closed）")
})

test("readJson 语义不变：缺文件 / 坏 JSON / 内容是 null 都回落到 fallback", () => {
  const missing = join(home, "nope", "none.json")
  assert.equal(readJson(missing), null)
  assert.equal(readJson(missing, "fallback"), "fallback")

  const dir = join(home, "invalid2")
  mkdirSync(dir, { recursive: true })
  const broken = join(dir, "broken.json")
  writeFileSync(broken, "not-json", "utf8")
  const fallback = { d: 1 }
  assert.deepEqual(readJson(broken, fallback), { d: 1 })

  const nullFile = join(home, "ok", "null.json")
  assert.equal(writeJson(nullFile, null), true)
  assert.equal(readJson(nullFile, "fb"), "fb", "字面量 null 按没读到处理（旧行为）")

  const good = join(home, "ok", "good.json")
  assert.equal(writeJson(good, { ok: true }), true)
  assert.deepEqual(readJson(good, "fb"), { ok: true })
})
