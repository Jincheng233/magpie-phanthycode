#!/usr/bin/env node

import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, resolve, relative } from "node:path"
import { pathToFileURL } from "node:url"

export const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const SKIP_DIRS = new Set(["node_modules", ".git", "tests", "test", "dist", "coverage", ".github"])

const OWN_PRODUCT = /^(magpie|magpie-[\w.-]*|[\w.-]*magpie[\w.-]*)\//i
const RUNTIME_DEFAULT = /^(node|undici|deno|bun\/[\d.]+|go-http-client[\w./]*)$/i

export const OFFICIAL_UA_ALLOWLIST = new Set([
  "Bun/1.3.14",
  "phanthy-code-cli/2.51.0",
  "claude-cli/2.1.92 (external, cli)",
])

/**
 * 1.0.5：官方客户端 UA 按**形状**放行。
 * 版本号每几周就随客户端发布前进（实测 2.56.3），写死字面量会让下一次升级直接判红；
 * 这里只认 `phanthy-code-cli/<x.y.z>` 与官方 Bun `1.3.<x>` 的产品名与版本形状，
 * 宿主自带的 Bun 1.4+/1.5 等非官方版本仍按运行时默认 UA 拦下。
 */
export const OFFICIAL_UA_PATTERNS = [
  /^phanthy-code-cli\/\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^Bun\/1\.3\.\d{1,3}$/,
]

function isAllowedUa(value) {
  if (OFFICIAL_UA_ALLOWLIST.has(value)) return true
  return OFFICIAL_UA_PATTERNS.some((re) => re.test(value))
}

const UA_PATTERNS = [
  /["']user-agent["']\s*:\s*([`"'])([\s\S]*?)\1/gi,
  /\.set\(\s*["']user-agent["']\s*,\s*([`"'])([\s\S]*?)\1\s*\)/gi,
  /\.append\(\s*["']user-agent["']\s*,\s*([`"'])([\s\S]*?)\1\s*\)/gi,
  /\b(?:USER_AGENT|CLIENT_UA|UA)\s*=\s*([`"'])([\s\S]*?)\1/gi,
]

const UA_REFERENCE =
  /["']user-agent["']\s*:\s*([A-Za-z_$][\w$]*)|\.set\(\s*["']user-agent["']\s*,\s*([A-Za-z_$][\w$]*)\b\s*\)/gi

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name), out)
      continue
    }
    if (/\.(mjs|cjs|js|ts)$/.test(e.name) && !/\.test\.|\.spec\./.test(e.name)) out.push(join(dir, e.name))
  }
  return out
}

/** 词法级注释剥离：字符串 / 模板字面量里的 `//` 不会被误当成注释 */
function stripComments(src) {
  const text = String(src ?? "")
  const spans = []
  const n = text.length
  let i = 0
  let lastCode = ""
  const regexAllowed = () => {
    if (!lastCode) return true
    if (/^[=(,:;[!&|?{}+\-*%^~<>]$/.test(lastCode)) return true
    return /^(?:return|yield|case|throw|typeof|in|of|new|delete|void|await|else|do)$/.test(lastCode)
  }
  const skipQuoted = (quote) => {
    i++
    while (i < n) {
      const c = text[i]
      if (c === "\\") { i += 2; continue }
      i++
      if (c === quote) break
    }
    lastCode = "str"
  }
  while (i < n) {
    const c = text[i]
    const next = text[i + 1]
    if (c === "/" && next === "/") {
      const start = i
      i += 2
      while (i < n && text[i] !== "\n") i++
      spans.push([start, i])
      continue
    }
    if (c === "/" && next === "*") {
      const start = i
      i += 2
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++
      i = Math.min(n, i + 2)
      spans.push([start, i])
      continue
    }
    if (c === "'" || c === '"' || c === "`") { skipQuoted(c); continue }
    if (c === "/" && regexAllowed()) {
      i++
      let inClass = false
      while (i < n) {
        const ch = text[i]
        if (ch === "\\") { i += 2; continue }
        if (ch === "\n") break
        if (ch === "[") inClass = true
        else if (ch === "]") inClass = false
        else if (ch === "/" && !inClass) { i++; break }
        i++
      }
      lastCode = "regex"
      continue
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      const start = i
      while (i < n && /[\w$]/.test(text[i])) i++
      lastCode = text.slice(start, i)
      continue
    }
    if (!/\s/.test(c)) lastCode = c
    i++
  }
  let out = ""
  let pos = 0
  for (const [start, end] of spans) {
    out += text.slice(pos, start) + text.slice(start, end).replace(/[^\n]/g, " ")
    pos = end
  }
  return out + text.slice(pos)
}

function lineOf(src, index) {
  return src.slice(0, index).split("\n").length
}

function joinConcatenated(src, endIdx, first) {
  let out = first
  let scanIndex = endIdx
  for (;;) {
    const m = /^\s*\+\s*([`"'])([\s\S]*?)\1/.exec(src.slice(scanIndex))
    if (!m) break
    out += m[2]
    scanIndex += m[0].length
  }
  return out
}

const OFFICIAL_UA_CONST = /^OFFICIAL_(?:UA|INFERENCE_UA|CODEX_UA|DATA_UA)$/

function importedNames(src) {
  const out = new Set()
  const re = /^\s*import\s*\{([^}]*)\}\s*from\s*["'][^"']+["']/gm
  for (const m of src.matchAll(re)) {
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim()
      if (name) out.add(name)
    }
  }
  return out
}

/**
 * 动态 UA 标识符向上查找赋值：支持 `const UA = "..."`、`UA = "a" + "b"`、
 * 以及多跳 `UA = OFFICIAL_UA`。
 * 返回：{ kind: "string", value } / { kind: "dynamic" }（函数计算或跨模块导入的官方常量）
 *      / { kind: "unresolved" }（解析不出，调用方保留 warn）。
 */
function resolveUaIdentifier(src, identifier, imports, seen = new Set()) {
  if (!identifier || seen.has(identifier)) return { kind: "unresolved" }
  seen.add(identifier)
  const esc = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const assignRe = new RegExp(`(?:\\b(?:const|let|var)\\s+${esc}\\s*=|(?<![.\\w$])${esc}\\s*=(?!=))\\s*`, "g")
  let result = null
  for (const m of src.matchAll(assignRe)) {
    const start = m.index + m[0].length
    const first = /^([`"'])([\s\S]*?)\1/.exec(src.slice(start))
    if (first) {
      const joined = joinConcatenated(src, start + first[0].length, first[2])
      result = { kind: "string", value: joined.replace(/\$\{[^}]*\}/g, "").trim() }
      continue
    }
    const ident = /^([A-Za-z_$][\w$]*)\b/.exec(src.slice(start))
    if (ident) {
      const next = resolveUaIdentifier(src, ident[1], imports, seen)
      result = next.kind === "unresolved" ? { kind: "dynamic" } : next
    } else {
      result = { kind: "dynamic" }
    }
  }
  if (result) return result
  if (imports.has(identifier) || OFFICIAL_UA_CONST.test(identifier)) return { kind: "dynamic" }
  return { kind: "unresolved" }
}

function hasRemoteUrl(src) {
  const urls = src.match(/https?:\/\/[^\s"'`)]+/g) ?? []
  return urls.some((u) => !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+|:\$\{[^}]*\})?(?:[/?#]|$)/i.test(u))
}

export function scanUserAgents(root) {
  const rows = []
  const files = walk(resolve(root))

  for (const file of files) {
    const rel = relative(resolve(root), file).split("\\").join("/")
    const raw = readFileSync(file, "utf8")
    const src = stripComments(raw)
    const found = []
    const imports = importedNames(src)
    let sawUA = false

    for (const re of UA_PATTERNS) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(src)) !== null) {
        const joined = joinConcatenated(src, m.index + m[0].length, m[2])
        const value = joined.replace(/\$\{[^}]*\}/g, "").trim()
        sawUA = true
        found.push({ value, line: lineOf(src, m.index) })
      }
    }

    UA_REFERENCE.lastIndex = 0
    let m
    while ((m = UA_REFERENCE.exec(src)) !== null) {
      const ident = m[1] || m[2]
      const resolved = resolveUaIdentifier(src, ident, imports)
      if (resolved.kind === "string") {
        sawUA = true
        found.push({ value: resolved.value, line: lineOf(src, m.index) })
      } else if (resolved.kind === "dynamic") {
        sawUA = true
      } else {
        rows.push({
          level: "warn", file: rel, line: lineOf(src, m.index), value: ident,
          message: `动态 UA 标识符 ${ident} 向上找不到赋值或导入，无法静态确认是否为官方客户端 UA`,
          fix: "在该请求的 headers 里显式带官方客户端 UA；若确实来自跨模块常量，人工确认一次",
        })
      }
    }

    for (const { value, line } of found) {
      const trimmedValue = value.trim()
      if (trimmedValue === "") continue
      if (isAllowedUa(trimmedValue)) continue
      if (OWN_PRODUCT.test(trimmedValue)) {
        rows.push({
          level: "fail", file: rel, line, value: trimmedValue,
          message: `UA 是我们自己的产品名形态（${trimmedValue}），上游会按 <product>/<version> 判成第三方客户端`,
          fix: `换成该服务官方客户端的 UA；官方是网页就用完整 Chrome UA：${CHROME_UA}`,
        })
        continue
      }
      if (RUNTIME_DEFAULT.test(trimmedValue)) {
        rows.push({
          level: "fail", file: rel, line, value: trimmedValue,
          message: `UA 是运行时默认值（${trimmedValue}），不是任何厂商的客户端`,
          fix: `换成官方客户端 UA（网页形态用完整 Chrome UA）`,
        })
        continue
      }
      if (trimmedValue.includes("Mozilla/5.0") && trimmedValue.includes("AppleWebKit/537.36") && !trimmedValue.includes("Chrome/")) {
        rows.push({
          level: "fail", file: rel, line, value: trimmedValue,
          message: "UA 是截断的 Mozilla 残句（缺 `(KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36`），不是合法浏览器 UA",
          fix: `补成完整 Chrome UA：${CHROME_UA}`,
        })
      }
    }

    if (!sawUA && /\bfetch\s*\(|\bnew WebSocket\s*\(/.test(src) && hasRemoteUrl(src)) {
      rows.push({
        level: "warn", file: rel, line: 0, value: "",
        message: "这个文件打上游（fetch / WebSocket + https 地址）却没有 User-Agent 字面量，可能透传宿主的 magpie/<version>",
        fix: "在该请求的 headers 里显式带官方客户端 UA；静态拼不出来的，人工确认一次",
      })
    }
  }

  return rows
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const arg = process.argv.slice(2).find((a) => !a.startsWith("-"))
  const root = resolve(arg ?? ".")
  if (!statSync(root).isDirectory()) {
    console.error(`不是目录：${root}`)
    process.exit(1)
  }
  const rows = scanUserAgents(root)
  const fails = rows.filter((r) => r.level === "fail")
  const warns = rows.filter((r) => r.level === "warn")

  console.log(`\n出站 User-Agent 检查 · ${root}\n`)
  if (rows.length === 0) console.log("  ✓ 没发现问题\n")
  for (const r of rows) {
    const mark = r.level === "fail" ? "\x1b[31m✗\x1b[0m" : "\x1b[33m!\x1b[0m"
    console.log(`  ${mark} ${r.file}${r.line ? `:${r.line}` : ""}  ${r.message}`)
    if (r.value) console.log(`      值：${r.value}`)
    console.log(`      → ${r.fix}`)
  }
  console.log(`\n  失败 ${fails.length} · 警告 ${warns.length}\n`)
  process.exit(fails.length ? 2 : 0)
}
