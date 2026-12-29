/**
 * 测试环境隔离：为需要独立 HOME / USERPROFILE / PHANTHY_* 的测试文件提供
 * 临时目录、环境变量快照恢复与目录清理，避免污染宿主环境或留下 mkdtemp 残留。
 *
 * 用法（必须在动态 import src 模块之前调用）：
 *   import { useTempHome } from "./helpers/home.mjs"
 *   const home = useTempHome("pw-my-suite-", { env: { PHANTHY_ALLOW_DEVICE_REGISTER: "0" } })
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after } from "node:test"

const HOME_KEYS = ["HOME", "USERPROFILE"]

/** 快照 HOME / USERPROFILE 以及所有 PHANTHY_* / 额外涉及的键 */
function snapshot(keys = []) {
  const saved = new Map()
  for (const key of [...HOME_KEYS, ...keys]) {
    if (!saved.has(key)) saved.set(key, process.env[key])
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PHANTHY_") && !saved.has(key)) saved.set(key, process.env[key])
  }
  return saved
}

function restore(saved) {
  const now = Object.keys(process.env).filter(
    (key) => key.startsWith("PHANTHY_") && !saved.has(key),
  )
  for (const key of now) delete process.env[key]
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * 创建独立 HOME 并注册 after() 清理（恢复全部快照 env + rmSync 临时目录）。
 * @param {string} prefix mkdtempSync 前缀
 * @param {{env?: Record<string, string>, unset?: string[]}} options
 * @returns {string} 临时 HOME 路径
 */
export function useTempHome(prefix = "pw-", { env = {}, unset = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const saved = snapshot([...Object.keys(env), ...unset])
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) delete process.env[key]
    else process.env[key] = String(value)
  }
  for (const key of unset) delete process.env[key]
  after(() => {
    restore(saved)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** 仅做 env 快照恢复（不切换 HOME），用于纯 env 开关测试 */
export function withEnvSnapshot(keys = []) {
  const saved = snapshot(keys)
  after(() => restore(saved))
}
