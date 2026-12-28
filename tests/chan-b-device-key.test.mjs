/**
 * 通道 B（身份 / 设备生命周期）测试：身份记录的 fail-closed、同作用域认领、inference 换钥回滚。
 *
 * 防的是这几种封号信号：
 *  - 身份文件读不出来却当成「没有记录」→ 另铸一把 identity 覆盖原文件（同机换设备）→ 账号侧
 *    desktop_installation_conflict 终态（PROTOCOL-INFERENCE §十二）；
 *  - uid 漂移（refresh 轮换）后在同一账号作用域下铸出第二把 installationId → 第二次注册 409；
 *  - 注册失败后 inference 公钥已换新、服务端票还绑旧公钥 → isInferenceTokenExpired 永真，推理全挂。
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "pw-chan-b-device-"))
process.env.USERPROFILE = home
process.env.HOME = home

const {
  createInstallation,
  ensureInstallation,
  findInstallationByScope,
  installationFile,
  readInstallation,
  renewInferenceKey,
  restoreInferenceKey,
  saveInstallation,
} = await import("../src/device-key.mjs")

after(() => {
  rmSync(home, { recursive: true, force: true })
})

/** 造一条「已注册」的既有身份：account 键 account，作用域 scope。 */
function seedRecord(account, scope, { registered = true, now = 1_700_000_000_000 } = {}) {
  const record = createInstallation({ account, now: () => now })
  const seeded = {
    ...record,
    accountScope: scope,
    registeredAt: registered ? now : 0,
  }
  return saveInstallation(account, seeded)
}

test("身份记录路径被目录占用：readInstallation / ensureInstallation 都 fail-closed（502），绝不新建", () => {
  const account = "chan-b-acct-unreadable"
  const file = installationFile(account)
  mkdirSync(file, { recursive: true })

  assert.throws(() => readInstallation(account), (error) => {
    assert.equal(error.status, 502)
    assert.match(error.message, /安装记录读不出来/)
    assert.match(error.message, /不是[\s\S]*没有记录/, "必须说清楚这不是「没有记录」")
    assert.match(error.message, /一个字都没写/, "必须承诺没有动过文件")
    return true
  })

  assert.throws(() => ensureInstallation({ account }), (error) => {
    assert.equal(error.status, 502)
    assert.match(error.message, /安装记录读不出来/)
    return true
  })

  assert.ok(statSync(file).isDirectory(), "占位目录必须原样还在")
  assert.equal(readInstallation.call(null, ""), null, "空 account 仍然直接回 null")
})

test("saveInstallation 对读不出来的目标拒绝覆盖（502），不当场抹掉原文件", () => {
  const account = "chan-b-acct-refuse-overwrite"
  const file = installationFile(account)
  mkdirSync(file, { recursive: true })

  const fresh = createInstallation({ account })
  assert.throws(() => saveInstallation(account, fresh), (error) => {
    assert.equal(error.status, 502)
    assert.match(error.message, /安装记录读不出来|拒绝覆盖/)
    assert.match(error.message, /没有写入任何东西|不要删这个文件/)
    return true
  })
  assert.ok(statSync(file).isDirectory(), "拒覆盖之后占位目录仍在（没被删、没被写坏）")
})

test("同作用域已有**已注册**身份：换 account 键调用直接认领，不铸第二把 installationId", () => {
  const scope = "chan-b-scope-registered-0001"
  const oldAccount = "chan-b-acct-reg-old"
  const newAccount = "chan-b-acct-reg-new"
  const seeded = seedRecord(oldAccount, scope)
  assert.equal(seeded.registeredAt > 0, true)

  const { record, created, adopted } = ensureInstallation({ account: newAccount, accountScope: scope })
  assert.equal(created, false, "绝不能新建：同账号第二次注册 = 409 账号级终态")
  assert.equal(adopted, true)
  assert.equal(record.installationId, seeded.installationId, "identity 公钥派生 id 必须一字节不动")
  assert.equal(record.publicKey, seeded.publicKey)
  assert.equal(record.devicePublicKey, seeded.devicePublicKey)
  assert.equal(record.account, newAccount, "记录落在新 account 键下")

  assert.ok(existsSync(installationFile(newAccount)))
  assert.equal(existsSync(installationFile(oldAccount)), false, "已注册身份迁移成功后源文件删掉（不留两份）")
})

test("同作用域只有**未注册**身份：也认领沿用，但源文件保留（没注册过的东西不替人删）", () => {
  const scope = "chan-b-scope-unregistered-0002"
  const oldAccount = "chan-b-acct-unreg-old"
  const newAccount = "chan-b-acct-unreg-new"
  const seeded = seedRecord(oldAccount, scope, { registered: false })
  assert.equal(seeded.registeredAt, 0)

  const { record, created, adopted } = ensureInstallation({ account: newAccount, accountScope: scope })
  assert.equal(created, false, "首次注册没走完也还是同一台设备，不能另铸身份")
  assert.equal(adopted, true)
  assert.equal(record.installationId, seeded.installationId)
  assert.equal(record.publicKey, seeded.publicKey)
  assert.equal(record.inferencePublicKey, seeded.inferencePublicKey, "连 inference 公钥都沿用（票可能已绑在它上面）")

  assert.ok(existsSync(installationFile(oldAccount)), "源文件必须保留")
  assert.ok(existsSync(installationFile(newAccount)), "新 account 键下也要有记录")
})

test("不传 accountScope 时行为与以前一致：新建；同作用域的多个 account 记录互不干扰", () => {
  const noScope = "chan-b-acct-noscope"
  const first = ensureInstallation({ account: noScope })
  assert.equal(first.created, true)
  assert.equal(first.adopted, undefined, "没传 scope 就不该有认领路径")
  const again = ensureInstallation({ account: noScope })
  assert.equal(again.created, false)
  assert.equal(again.record.installationId, first.record.installationId)

  // 撤守卫之后：同一台机器上多个假账号共用同一个 scope 常量不再互相判「铸第二把身份」。
  const shared = "chan-b-scope-shared-0003"
  const a = seedRecord("chan-b-acct-shared-a", shared)
  const b = seedRecord("chan-b-acct-shared-b", shared)
  assert.notEqual(a.installationId, b.installationId)
  assert.equal(findInstallationByScope(shared)?.installationId, a.installationId, "按 scope 查仍能命中（顺序无关紧要）")
})

test("renewInferenceKey 把旧钥存进 previous* 槽；restoreInferenceKey 能换回来，且只回滚一次", () => {
  const account = "chan-b-acct-renew"
  const seeded = seedRecord(account, "chan-b-scope-renew-0004")

  const renewed = renewInferenceKey(account, seeded, { now: () => 1_700_000_500_000 })
  assert.notEqual(renewed.inferencePublicKey, seeded.inferencePublicKey)
  assert.equal(renewed.previousInferencePublicKey, seeded.inferencePublicKey, "旧公钥必须留在盘上")
  assert.equal(renewed.previousInferencePrivateKey, seeded.inferencePrivateKey)
  assert.equal(renewed.publicKey, seeded.publicKey, "identity 不动")
  assert.equal(renewed.devicePublicKey, seeded.devicePublicKey, "device 不动")

  const restored = restoreInferenceKey(account, renewed, { now: () => 1_700_000_600_000 })
  assert.equal(restored.inferencePublicKey, seeded.inferencePublicKey, "换回旧公钥，票立刻恢复有效")
  assert.equal(restored.inferencePrivateKey, seeded.inferencePrivateKey)
  assert.equal(restored.inferenceKeyRestoredAt, 1_700_000_600_000)
  assert.equal(restored.previousInferencePublicKey, undefined, "previous 槽必须清空")

  const persisted = readInstallation(account)
  assert.equal(persisted.inferencePublicKey, seeded.inferencePublicKey, "回滚要真的落盘")
  assert.equal(persisted.previousInferencePublicKey, undefined)

  const again = restoreInferenceKey(account, persisted, { now: () => 1_700_000_700_000 })
  assert.deepEqual(again, persisted, "没有可回滚的旧钥就原样返回（不给来回摆的机会）")
})

test("目录 0700 / 文件 0600（POSIX）", (t) => {
  if (process.platform === "win32") {
    t.diagnostic("Windows 上 chmod 不生效，跳过权限位断言（沿用 store.test.mjs 的口径）")
    return
  }
  const account = "chan-b-acct-perm"
  const record = seedRecord(account, "chan-b-scope-perm-0005")
  const file = installationFile(account)
  assert.ok(record.installationId)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(join(home, ".cache", "magpie")).mode & 0o777, 0o700)
})
