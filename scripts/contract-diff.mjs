#!/usr/bin/env node

import { readFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { stripComments } from "./check.mjs"
import { OFFICIAL_CONSTANT_BASELINE } from "./official-constants.mjs"

export { OFFICIAL_CONSTANT_BASELINE, OFFICIAL_CONSTANTS } from "./official-constants.mjs"

const ROOT = process.cwd()
const HOOKS = join(ROOT, "HOOKS.md")

/**
 * 契约差分内部标识符白名单（单一可维护真源）。
 * 需要增补时优先改这里，或在仓库根目录放 contract-diff.internal.json（字符串数组，会合并进来）。
 * 也可用环境变量 MAGPIE_CONTRACT_INTERNAL 逗号分隔追加，便于临时排查而不改源码。
 */
export const INTERNAL_IDENTIFIERS = Object.freeze([
  // JS 关键字与声明
  "const", "let", "var", "return", "typeof", "await", "async", "function",
  "export", "import", "default", "class", "extends", "new", "if", "else",
  "for", "while", "switch", "case", "break", "continue", "throw", "try",
  "catch", "finally", "yield", "void", "delete", "in", "of", "instanceof",
  // 宿主 / 运行时全局
  "undefined", "require", "module", "process", "window", "document", "console",
  "globalThis", "Buffer", "setTimeout", "clearTimeout", "setInterval", "fetch",
  "Promise", "Object", "Array", "String", "Number", "Boolean", "Symbol",
  "Map", "Set", "JSON", "Math", "Date", "RegExp", "Error", "Headers", "Response",
])

function internalWhitelist(root = ROOT) {
  const set = new Set(INTERNAL_IDENTIFIERS)
  const cfg = join(root, "contract-diff.internal.json")
  if (existsSync(cfg)) {
    try {
      const extra = JSON.parse(readFileSync(cfg, "utf8"))
      if (Array.isArray(extra)) for (const item of extra) if (typeof item === "string") set.add(item)
    } catch (e) {
      console.error(`⚠ ${cfg} 不是合法 JSON 字符串数组：${String(e?.message ?? e)}`)
    }
  }
  for (const item of String(process.env.MAGPIE_CONTRACT_INTERNAL ?? "").split(",")) {
    const k = item.trim()
    if (k) set.add(k)
  }
  return set
}

/**
 * 官方安装包常量差分（2026-12-29 新增，报告 §6.3 / §7.1）。
 * 四项基线定义在 scripts/official-constants.mjs（与 check.mjs 共用单一真源）。
 * 纯静态扫描，可独立 import 做单测；不联网、不运行安装包。
 */

export function checkOfficialConstantDiff(root = ROOT) {
  const read = (rel) => {
    const p = join(root, rel)
    return existsSync(p) ? stripComments(readFileSync(p, "utf8").replace(/\r\n/g, "\n")) : ""
  }
  const clientVersion = read("src/client-version.mjs")
  const http = read("src/http.mjs")
  const persona = read("src/persona.mjs")
  const hasProbe = /resolveSdkConstants/.test(clientVersion) &&
    /readFileSync|openSync|readPe|claude-sidecar\.exe|phanthy-codeo\.exe/.test(clientVersion)
  const checks = OFFICIAL_CONSTANT_BASELINE.map((item) => {
    const baseline = item.literalRe.test(clientVersion)
    const exported = new RegExp(`export\\s+const\\s+${item.exportName}\\b`).test(http) ||
      (item.key === "codeo" && /OFFICIAL_CODEX_UA/.test(persona))
    const wired = item.wireRe.test(http) || item.wireRe.test(clientVersion) ||
      (item.key === "codeo" && /OFFICIAL_CODEX_UA/.test(persona) && item.wireRe.test(http))
    const ok = hasProbe && baseline && exported && wired
    return {
      key: item.key,
      name: item.name,
      literal: item.literal,
      ok,
      detail: `baseline=${baseline} export=${exported} wired=${wired} probe=${hasProbe}`,
    }
  })
  return { ok: checks.every((c) => c.ok), checks }
}

function usage() {
  return `
用法：
  node scripts/contract-diff.mjs --constants-only
      只跑四项官方常量差分（SDK 0.80.0 / Runtime v24.3.0 / CLI 2.1.92 / codeo 0.2.23）；
      全绿 exit 0，漂移 exit 2。可安全接入 CI / release。
  node scripts/contract-diff.mjs --contract <file>
      在四项常量差分之外，再对固化契约快照 <file> 做 HOOKS.md 字段差分。
      快照由 python extract-contract.py <magpie 可执行文件> 生成（默认 magpie-plugin-contract-full.txt）。
  不带参数时默认 --constants-only（不因缺少本机快照而必红）。
`
}

function contractMode(contractFile) {
  if (!contractFile) {
    console.error(`\n✗ --contract 需要一个快照文件路径\n${usage()}`)
    process.exitCode = 2
    return
  }
  const contractPath = resolve(contractFile)
  if (!existsSync(contractPath)) {
    console.error(`\n✗ 找不到契约快照：${contractPath}\n  先跑：python extract-contract.py <magpie 可执行文件>\n${usage()}`)
    process.exitCode = 2
    return
  }
  if (!existsSync(HOOKS)) {
    console.error(`\n✗ 没有 ${HOOKS} —— 请在仓库根目录跑\n${usage()}`)
    process.exitCode = 2
    return
  }

  const contractAll = readFileSync(contractPath, "utf8")
  const hooks = readFileSync(HOOKS, "utf8")

  const START = "// ---- one provider's hooks"
  const startAt = contractAll.indexOf(START)
  const contract = startAt >= 0 ? contractAll.slice(startAt) : contractAll
  if (startAt < 0) console.log("⚠ 没找到「one provider's hooks」这一段，退回全文扫描（噪声会很多）\n")

  const contractFields = new Set()
  for (const line of contract.split("\n")) {
    if (/^\s*\/\//.test(line)) continue
    const m = line.match(/^\s{1,6}([a-zA-Z][a-zA-Z0-9_]{2,30})\s*:/)
    if (m) contractFields.add(m[1])
  }

  const hooksMentioned = new Set()
  for (const m of hooks.matchAll(/`([a-zA-Z][a-zA-Z0-9_]{2,30})`/g)) hooksMentioned.add(m[1])
  const hooksText = hooks.toLowerCase()

  const INTERNAL = internalWhitelist(ROOT)

  const missing = [...contractFields]
    .filter((f) => !hooksMentioned.has(f) && !hooksText.includes(f.toLowerCase()))
    .filter((f) => !INTERNAL.has(f))
    .sort()

  console.log(`\n契约快照：${contractPath}`)
  console.log(`契约字段 ${contractFields.size} 个 · HOOKS.md 提到 ${hooksMentioned.size} 个标识符`)
  console.log(`→ 契约里有、HOOKS.md 一个字都没提的：${missing.length} 个\n`)

  if (!missing.length) {
    console.log("  （空 —— 这一份没有落后于当前二进制）\n")
    return
  }

  for (const f of missing.slice(0, 40)) console.log(`  ${f}`)
  if (missing.length > 40) console.log(`  … 还有 ${missing.length - 40} 个`)

  console.log(`
 下一步：从上面挑出「插件该写的字段」（模型条目 / provider 条目上的），补进
HOOKS.md 的「十一之三、模型条目上的全部字段」，并把发现的缺口补进 HOOKS.md 对应章节。
 其余的（magpie 内部变量、GUI 字段）不用管 —— 这个脚本宁可多报，不要漏报。

⚠ 判断依据：这个字段**不写**会不会让某个能力悄悄关掉？
    会 → 必须写。不会（只是显示用）→ 可以不写。
`)
  process.exitCode = 2
}

function main() {
  const argv = process.argv.slice(2)
  let mode = "constants-only"
  let contractFile = ""
  let explicit = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--help" || a === "-h") { console.log(usage()); return }
    if (a === "--constants-only") { mode = "constants-only"; explicit = true; continue }
    if (a === "--contract") { mode = "contract"; explicit = true; contractFile = argv[++i] ?? ""; continue }
    if (a.startsWith("--contract=")) { mode = "contract"; explicit = true; contractFile = a.slice("--contract=".length); continue }
    console.error(`\n✗ 未知参数：${a}\n${usage()}`)
    process.exitCode = 2
    return
  }

  const diff = checkOfficialConstantDiff(ROOT)
  console.log(`\n官方安装包常量差分（4 项基线 · 本机 sidecar 自解析${mode === "constants-only" ? " · --constants-only" : ""}）`)
  for (const c of diff.checks) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.name}  ${c.detail}`)
  }
  if (!diff.ok) {
    console.error("\n✗ 官方常量漂移；先对齐四项基线再谈契约差分\n")
    process.exitCode = 2
    return
  }

  if (mode === "constants-only") {
    console.log("\n✓ 四项官方常量无漂移\n")
    if (!explicit) console.log("提示：默认 --constants-only；要与固化快照做字段差分请传 --contract <file>\n")
    return
  }
  contractMode(contractFile)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
