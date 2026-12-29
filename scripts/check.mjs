#!/usr/bin/env node

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { scanErrorCodes } from "./check-error-codes.mjs"
import { scanUserAgents } from "./check-ua.mjs"
import { OFFICIAL_CONSTANTS } from "./official-constants.mjs"

// ---------- 防封接线与常量差分（可独立 import 做单测）----------
// 所有扫描都先剥注释与静态 import 行，按「实际调用 / 实际赋值」匹配，
// 因此注释里出现名字、或只出现在 import 行的死导入都不会造成假绿。

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * 一次性 JS 词法扫描：同时产出 token 流与注释区间。
 * stripComments / countCallSites / objectKeysOf 共用这一套词法规则，
 * 因此模板字符串 `${ /* 注释 *\/ }` 内的注释会被剥离、模板文本里的标识符不会被当成代码。
 */
export function lexJs(src) {
  const text = String(src ?? "")
  const tokens = []
  const comments = []
  const n = text.length
  let i = 0
  const push = (type, value, start, end) => tokens.push({ type, value, start, end })
  const regexAllowed = () => {
    for (let k = tokens.length - 1; k >= 0; k--) {
      const t = tokens[k]
      if (t.type === "punct" && t.value === "${") return true
      if (t.type === "template-text") return false
      if (t.type === "punct") return /^[=(,:;[!&|?{}+\-*%^~<>]$/.test(t.value)
      if (t.type === "ident") return /^(?:return|yield|case|throw|typeof|in|of|new|delete|void|await|else|do)$/.test(t.value)
      return false
    }
    return true
  }
  const lexString = (quote) => {
    const start = i
    i++
    while (i < n) {
      const c = text[i]
      if (c === "\\") { i += 2; continue }
      i++
      if (c === quote) break
    }
    push("string", text.slice(start, i), start, i)
  }
  const lexRegex = () => {
    const start = i
    i++
    let inClass = false
    while (i < n) {
      const c = text[i]
      if (c === "\\") { i += 2; continue }
      if (c === "\n") break
      if (c === "[") inClass = true
      else if (c === "]") inClass = false
      else if (c === "/" && !inClass) { i++; break }
      i++
    }
    push("regex", text.slice(start, i), start, i)
  }
  const lexTemplate = () => {
    const start = i
    push("punct", "`", i, i + 1)
    i++
    let textStart = i
    while (i < n) {
      const c = text[i]
      if (c === "\\") { i += 2; continue }
      if (c === "`") {
        if (i > textStart) push("template-text", text.slice(textStart, i), textStart, i)
        push("punct", "`", i, i + 1)
        i++
        return
      }
      if (c === "$" && text[i + 1] === "{") {
        if (i > textStart) push("template-text", text.slice(textStart, i), textStart, i)
        push("punct", "${", i, i + 2)
        i += 2
        lexCode(true)
        if (text[i] === "}") { push("punct", "}", i, i + 1); i++ }
        textStart = i
        continue
      }
      i++
    }
    if (i > textStart) push("template-text", text.slice(textStart, i), textStart, i)
    void start
  }
  function lexCode(stopAtBrace) {
    let braceDepth = 0
    while (i < n) {
      const c = text[i]
      const next = text[i + 1]
      if (c === "/" && next === "/") {
        const start = i
        i += 2
        while (i < n && text[i] !== "\n") i++
        comments.push([start, i])
        continue
      }
      if (c === "/" && next === "*") {
        const start = i
        i += 2
        while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++
        i = Math.min(n, i + 2)
        comments.push([start, i])
        continue
      }
      if (c === "'" || c === '"') { lexString(c); continue }
      if (c === "`") { lexTemplate(); continue }
      if (c === "/" && regexAllowed()) { lexRegex(); continue }
      if (/\s/.test(c)) { i++; continue }
      if (stopAtBrace && c === "{") { braceDepth++; push("punct", c, i, i + 1); i++; continue }
      if (stopAtBrace && c === "}") {
        if (braceDepth === 0) return
        braceDepth--
      }
      if (/[A-Za-z_$]/.test(c)) {
        const start = i
        i++
        while (i < n && /[\w$]/.test(text[i])) i++
        push("ident", text.slice(start, i), start, i)
        continue
      }
      if (/[0-9]/.test(c)) {
        const start = i
        i++
        while (i < n && /[\w.$]/.test(text[i])) i++
        push("number", text.slice(start, i), start, i)
        continue
      }
      push("punct", c, i, i + 1)
      i++
    }
  }
  lexCode(false)
  return { tokens, comments }
}

/** 去掉 JS 行注释与块注释（含模板字符串 `${...}` 内的注释），保留字符串字面量与换行 */
export function stripComments(src) {
  const text = String(src ?? "")
  const { comments } = lexJs(text)
  let out = ""
  let pos = 0
  for (const [start, end] of comments) {
    out += text.slice(pos, start) + text.slice(start, end).replace(/[^\n]/g, " ")
    pos = end
  }
  return out + text.slice(pos)
}

/** 去掉静态 import 声明（含多行），只留真实代码与动态 import() */
export function stripImports(code) {
  return String(code ?? "").replace(/^\s*import\s+(?:[^;]*?\bfrom\s*)?["'][^"']+["']\s*;?/gm, " ")
}

export function countMatches(code, re) {
  return (String(code ?? "").match(re) ?? []).length
}

/** 统计 `name(` / `obj.name(` 的实际调用点，排除字符串、模板文本、注释与函数/方法定义 */
export function countCallSites(code, name) {
  const { tokens } = lexJs(code)
  const parts = String(name).split(".").map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return 0
  const DEF_KEYWORDS = new Set(["function", "async", "get", "set", "static"])
  let total = 0
  for (let i = 0; i + parts.length * 2 - 1 < tokens.length; i++) {
    let matched = true
    for (let k = 0; k < parts.length; k++) {
      const t = tokens[i + 2 * k]
      if (!t || t.type !== "ident" || t.value !== parts[k]) { matched = false; break }
      if (k + 1 < parts.length) {
        const dot = tokens[i + 2 * k + 1]
        if (!dot || dot.type !== "punct" || dot.value !== ".") { matched = false; break }
      }
    }
    if (!matched) continue
    const last = i + 2 * parts.length - 2
    const open = tokens[last + 1]
    if (!open || open.type !== "punct" || open.value !== "(") continue
    const before = tokens[i - 1]
    if (before && ((before.type === "ident" && DEF_KEYWORDS.has(before.value)) ||
                   (before.type === "punct" && before.value === "*"))) continue
    // `foo(...) { ... }` 是对象/类的方法定义，不是调用点
    let depth = 1
    let j = last + 2
    for (; j < tokens.length && depth > 0; j++) {
      const t = tokens[j]
      if (t.type === "punct") {
        if (t.value === "(") depth++
        else if (t.value === ")") depth--
      }
    }
    const after = tokens[j]
    if (after && after.type === "punct" && after.value === "{") continue
    total++
  }
  return total
}

/** 读取某个调用的首个实参文本（用于核对传给 fireProductEvent / fireTelemetryOnce 的事件名） */
export function callFirstArgs(code, name) {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(name)}\\s*\\(`, "g")
  const text = String(code ?? "")
  const out = []
  for (const m of text.matchAll(re)) {
    let i = m.index + m[0].length
    let depth = 1
    let quote = ""
    const start = i
    while (i < text.length && depth > 0) {
      const c = text[i]
      if (quote) {
        if (c === "\\") { i += 2; continue }
        if (c === quote) quote = ""
        i++
        continue
      }
      if (c === "'" || c === '"' || c === "`") { quote = c; i++; continue }
      if (c === "(") depth++
      else if (c === ")") depth--
      i++
    }
    const args = text.slice(start, i - 1)
    let aDepth = 0
    let aQuote = ""
    let end = args.length
    for (let j = 0; j < args.length; j++) {
      const c = args[j]
      if (aQuote) {
        if (c === "\\") { j++; continue }
        if (c === aQuote) aQuote = ""
        continue
      }
      if (c === "'" || c === '"' || c === "`") { aQuote = c; continue }
      if (c === "(" || c === "[" || c === "{") aDepth++
      else if (c === ")" || c === "]" || c === "}") aDepth--
      else if (c === "," && aDepth === 0) { end = j; break }
    }
    out.push(args.slice(0, end).trim())
  }
  return out
}

/** 是否存在带至少 minArgs 个实参的调用（如 timestampNow(Date.now(), clockSkewMs)） */
export function hasCallWithArgs(code, name, minArgs) {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(name)}\\s*\\(`, "g")
  const text = String(code ?? "")
  for (const m of text.matchAll(re)) {
    let i = m.index + m[0].length
    let depth = 1
    let quote = ""
    let commas = 0
    let lastComma = -1
    let lastNonSpace = -1
    while (i < text.length && depth > 0) {
      const c = text[i]
      if (quote) {
        if (c === "\\") { i += 2; continue }
        if (c === quote) quote = ""
        i++
        continue
      }
      if (c === "'" || c === '"' || c === "`") { quote = c; i++; continue }
      if (c === "(") depth++
      else if (c === ")") depth--
      if (depth > 0) {
        if (c === "," && depth === 1) { commas++; lastComma = i }
        if (!/\s/.test(c)) lastNonSpace = i
        i++
      }
    }
    const meaningful = lastNonSpace > lastComma
    if (commas + (meaningful ? 1 : 0) >= minArgs) return true
  }
  return false
}

/** 抽出以 startRe 开头的函数 / 对象字面量的花括号块（已剥注释，仍跟踪字符串中的花括号） */
export function extractBracedBlock(code, startRe) {
  const text = String(code ?? "")
  const m = startRe.exec(text)
  if (!m) return ""
  let pos = m.index + (m[0].includes("{") ? m[0].indexOf("{") : m[0].length)
  while (pos < text.length && /\s/.test(text[pos])) pos++
  // 跳过参数表的括号，避免把 `function f(a = {}) {` 里的默认对象当成函数体
  const startsInsideParen = m[0].endsWith("(")
  if (startsInsideParen || text[pos] === "(") {
    let depth = 1
    let quote = ""
    for (let i = startsInsideParen ? pos : pos + 1; i < text.length; i++) {
      const c = text[i]
      if (quote) {
        if (c === "\\") { i++; continue }
        if (c === quote) quote = ""
        continue
      }
      if (c === "'" || c === '"' || c === "`") { quote = c; continue }
      if (c === "(") depth++
      else if (c === ")" && --depth === 0) { pos = i + 1; break }
    }
  }
  const open = text.indexOf("{", pos)
  if (open < 0) return ""
  let depth = 0
  let quote = ""
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === "\\") { i++; continue }
      if (c === quote) quote = ""
      continue
    }
    if (c === "'" || c === '"' || c === "`") { quote = c; continue }
    if (c === "{") depth++
    else if (c === "}" && --depth === 0) return text.slice(open, i + 1)
  }
  return text.slice(open)
}

/** 防封接线与常量差分总扫描：每项 { name, ok, note, fix } */
function headerFamilySize(source, family) {
  const upper = family.toUpperCase()
  const patterns = [
    new RegExp(`(?:const|let)\\s+${upper}_(?:HEADERS|HEADER_KEYS|FIELDS)\\s*=`),
    new RegExp(`["']${family}["']\\s*:\\s*(?:\\[|\\{)`),
    new RegExp(`(?:family\\s*===\\s*|case\\s*)["']${family}["']`),
  ]
  for (const re of patterns) {
    const m = re.exec(source)
    if (!m) continue
    const rest = source.slice(m.index + m[0].length)
    const brace = rest.indexOf("{")
    const bracket = rest.indexOf("[")
    if (brace >= 0 && (bracket < 0 || brace < bracket)) {
      const block = extractBracedBlock(rest, /\{/)
      const keys = objectKeysOf(block)
      if (keys.size) {
        const expected = OFFICIAL_CONSTANTS.headerFamilies[family]
        if (keys.size === expected) return keys.size
        // 首块不匹配（例如命中了外层分支对象）时继续找下一处模式，避免误判
      }
    }
    if (bracket >= 0) {
      const end = rest.indexOf("]", bracket)
      const keys = new Set([...rest.slice(bracket, end + 1).matchAll(/["']([a-z][a-z0-9-]*)["']/gi)]
        .map((x) => x[1].toLowerCase()))
      if (keys.size) return keys.size
    }
  }
  return 0
}

// 基于词法 token 提取对象字面量「顶层」键，不再用正则把嵌套对象的键算进来
function objectKeysOf(block) {
  const { tokens } = lexJs(block)
  let best = new Set()
  for (let start = 0; start < tokens.length; start++) {
    if (!(tokens[start].type === "punct" && tokens[start].value === "{")) continue
    const keys = new Set()
    let depth = 0
    for (let i = start; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.type === "punct" && t.value === "{") { depth++; continue }
      if (t.type === "punct" && t.value === "}") { depth--; if (depth === 0) break; continue }
      if (depth !== 1) continue
      const key = t
      const next = tokens[i + 1]
      if (key.type !== "ident" && key.type !== "string") continue
      if (!next || next.type !== "punct" || next.value !== ":") continue
      const name = key.type === "string" ? key.value.slice(1, -1) : key.value
      if (/^[a-z][a-z0-9_-]*$/i.test(name)) keys.add(name.toLowerCase())
    }
    if (keys.size > best.size) best = keys
  }
  return best
}

/** 兼容两种实现：字面量头集常量，或 api.mjs + http.mjs + phanthy-api.mjs 分布式头集 */
function headerFamilySizes(api, http, phanthyApi) {
  const literal = {
    catalog: headerFamilySize(api, "catalog"),
    signed: headerFamilySize(api, "signed"),
    data: headerFamilySize(api, "data"),
  }
  const want = OFFICIAL_CONSTANTS.headerFamilies
  if (literal.catalog === want.catalog && literal.signed === want.signed && literal.data === want.data) {
    return { ...literal, mode: "literal" }
  }
  const headersForBody = extractBracedBlock(api, /export\s+function\s+headersFor\s*\(/)
  const catalogLiteral = extractBracedBlock(api, /["']catalog["']\s*\?\s*\{/) ||
    extractBracedBlock(api, /const\s+CATALOG_HEADERS\s*=/)
  const catalogKeys = objectKeysOf(catalogLiteral)
  if (/\bauthorization\b/.test(headersForBody)) catalogKeys.add("authorization")

  const baseHeadersBody = extractBracedBlock(http, /export\s+function\s+baseHeaders\s*\(/)
  const dataKeys = objectKeysOf(baseHeadersBody)
  const dataCall = /baseHeaders\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(headersForBody)
  if (dataCall) for (const k of objectKeysOf(`{${dataCall[1]}}`)) dataKeys.add(k)

  const signedKeys = new Set()
  for (const m of phanthyApi.matchAll(/extra(?:\.([a-zA-Z0-9_-]+)|\[["']([a-zA-Z0-9_-]+)["']\])\s*=/g)) {
    signedKeys.add((m[1] || m[2]).toLowerCase())
  }
  if (/\bauthorization\b/.test(headersForBody)) signedKeys.add("authorization")
  return { catalog: catalogKeys.size, signed: signedKeys.size, data: dataKeys.size, mode: "distributed" }
}

function constInitializer(code, name) {
  const m = new RegExp(`\\bconst\\s+${name}\\s*=`).exec(String(code ?? ""))
  if (!m) return ""
  const rest = code.slice(m.index + m[0].length)
  const semi = rest.indexOf(";")
  return semi >= 0 ? rest.slice(0, semi) : rest.slice(0, 240)
}

export function scanAntiBanWiring(root) {
  const read = (rel) => {
    const p = join(root, rel)
    return existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n/g, "\n") : ""
  }
  const pure = (rel) => stripImports(stripComments(read(rel)))
  const index = pure("index.mjs")
  const http = pure("src/http.mjs")
  const api = pure("src/api.mjs")
  const phanthyApi = pure("src/phanthy-api.mjs")
  const clientVersion = pure("src/client-version.mjs")
  const persona = pure("src/persona.mjs")
  const proof = pure("src/proof.mjs")
  const accountHalt = pure("src/account-halt.mjs")
  const productEvents = pure("src/product-events.mjs")
  const checks = []
  const check = (name, ok, note, fix = "") => checks.push({ name, ok: Boolean(ok), note, fix })

  // 1. 403 换票预算：4 次 / 20s 冷却 / 45s 总预算；旧 MAX_INFERENCE_RETRIES = 2 必须清除
  const budgetConstants = ["INFERENCE_MAX_RETRIES", "INFERENCE_COOLDOWN_MS", "INFERENCE_RETRY_BUDGET_MS"]
  const initMax = constInitializer(index, "INFERENCE_MAX_RETRIES")
  const initCooldown = constInitializer(index, "INFERENCE_COOLDOWN_MS")
  const initBudget = constInitializer(index, "INFERENCE_RETRY_BUDGET_MS")
  const { maxRetries, cooldownMs, retryBudgetMs, replayMs } = OFFICIAL_CONSTANTS.inference
  const fmtMs = (ms) => String(ms / 1000).replace(/\.0$/, "")
  const budgetOk =
    new RegExp(`^\\s*${maxRetries}\\b`).test(initMax) &&
    new RegExp(`${cooldownMs / 1000}_?000\\b`.replace(".", "\\.")).test(initCooldown) &&
    new RegExp(`${retryBudgetMs / 1000}_?000\\b`.replace(".", "\\.")).test(initBudget) &&
    !/\bMAX_INFERENCE_RETRIES\s*=\s*2\b/.test(index) &&
    budgetConstants.every((k) => countMatches(index, new RegExp(`\\b${k}\\b`, "g")) >= 2)
  check(`403 换票预算为 ${maxRetries} 次 / ${fmtMs(cooldownMs)}s / ${fmtMs(retryBudgetMs)}s，旧 MAX_INFERENCE_RETRIES = 2 已移除`, budgetOk,
    `index.mjs 必须声明并实际使用 INFERENCE_MAX_RETRIES=${maxRetries} / INFERENCE_COOLDOWN_MS=${cooldownMs} / INFERENCE_RETRY_BUDGET_MS=${retryBudgetMs}，且不得残留 MAX_INFERENCE_RETRIES = 2`,
    "只保留官方 4/20s/45s 预算常量，并确保三者在换票循环里都用到")

  // 2. 403 严格 error.code 判断 + 透传 retry-after / x-phanthy-lease-reason
  const authzBlock = extractBracedBlock(index, /function\s+isRequestNotAuthorized\s*\(/)
  const strict403 =
    countCallSites(index, "isRequestNotAuthorized") >= 1 &&
    /===\s*["']request_not_authorized["']/.test(authzBlock) &&
    !/\/request_not_authorized\//.test(index)
  const passthrough403 =
    /retry-after/i.test(index) &&
    /x-phanthy-lease-reason/i.test(index) &&
    countCallSites(index, "retryAfterSecondsOf") >= 1
  check("403 严格按 error.code === \"request_not_authorized\" 判定并透传 retry-after / x-phanthy-lease-reason",
    strict403 && passthrough403,
    "需要 isRequestNotAuthorized() 的严格 error.code 判断（不能用正文正则），并读取 retry-after 与 x-phanthy-lease-reason",
    "按官方口径严格比对 error.code，透传两个响应头给重试冷却与诊断")

  // 3. 401 桥内刷新：独立单飞锁，只重签重试一次
  const idx401 = index.search(/\b(?:status|res\.status)\s*===\s*401\b/)
  const block401 = idx401 >= 0 ? extractBracedBlock(index.slice(idx401), /\{/) : ""
  const line401 = idx401 >= 0
    ? index.slice(index.lastIndexOf("\n", idx401) + 1, index.indexOf("\n", idx401))
    : ""
  const oauth401Ok =
    /oauth401Lock\s*=\s*createRefreshLock\s*\(/.test(index) &&
    countCallSites(index, "oauth401Lock.run") >= 1 &&
    (countCallSites(index, "renewOAuthAccess") >= 1 || /function\s+renewOAuthAccess\s*\(/.test(index)) &&
    /refreshLock\.run\s*\(/.test(index) &&
    idx401 >= 0 &&
    !/\bfor\s*\(|\bwhile\s*\(/.test(line401) &&
    countCallSites(block401, "oauth401Lock.run") >= 1 &&
    countCallSites(block401, "send") <= 1 &&
    !/\bfor\s*\(|\bwhile\s*\(/.test(block401)
  check("401 桥内刷新单飞（oauth401Lock + renewOAuthAccess）且只重试一次", oauth401Ok,
    "index.mjs 要有独立的 401 单飞锁与 renewOAuthAccess（内部 refreshLock.run），401 分支无循环且只重签重发一次",
    "用 oauth401Lock 串行刷新 OAuth access，重签 proof 后仅重试一次")

  // 4. account-halt 全链路接线
  const haltCallsOk =
    countCallSites(index, "assertNotHalted") >= 4 &&
    countCallSites(index, "isTerminalBan") >= 2 &&
    countCallSites(index, "markHalt") >= 2
  check("account-halt 在 loader.fetch / usage / checkin / refresh 全链路实际调用（非死导入）", haltCallsOk,
    `调用点不足：assertNotHalted=${countCallSites(index, "assertNotHalted")}（≥4）、isTerminalBan=${countCallSites(index, "isTerminalBan")}（≥2）、markHalt=${countCallSites(index, "markHalt")}（≥2）`,
    "在 loader.fetch / usage / checkin / refresh 入口调用 assertNotHalted，并在识别到封禁时用 isTerminalBan + markHalt 熔断")

  // 5. 终局熔断常量生效
  const haltConstOk =
    new RegExp(`ACCOUNT_HALT_MS\\s*=\\s*24\\s*\\*\\s*60\\s*\\*\\s*60_?000\\b`).test(accountHalt) &&
    OFFICIAL_CONSTANTS.accountHaltMs === 24 * 60 * 60_000 &&
    countMatches(accountHalt, /\bACCOUNT_HALT_MS\b/g) >= 2 &&
    /\bCODES\.accountDisabled\b/.test(accountHalt)
  check("终局账号级熔断 ACCOUNT_HALT_MS（24h）生效且保留登录态", haltConstOk,
    "src/account-halt.mjs 的 24h 熔断常量必须被 readHalt/markHalt 使用，并映射 CODES.accountDisabled",
    "封禁/禁用后落盘 24h，期间 assertNotHalted 抛 403 account_disabled 并保留登录态")

  // 6. clockSkewMsOf / desktopSessionState 实际调用，timestampNow 传 clockSkewMs
  const skewOk =
    countCallSites(index, "clockSkewMsOf") >= 1 &&
    countCallSites(index, "desktopSessionState") >= 1 &&
    hasCallWithArgs(index, "timestampNow", 2) &&
    /\bclockSkewMs\b/.test(proof)
  check("clockSkewMsOf / desktopSessionState 实际调用且 timestampNow 传入 clockSkewMs", skewOk,
    "index.mjs 要调用 clockSkewMsOf() 与 desktopSessionState()，并以 >=2 个实参调用 timestampNow(now, clockSkewMs)",
    "从推理票/活动汇总取 clockSkewMs，校正证明时间戳与会话状态")

  // 7. 后台出站预算
  const budgetUseOk =
    /backgroundBudget\s*=\s*createOutboundBudget\s*\(/.test(index) &&
    countCallSites(index, "backgroundBudget.allow") >= 2
  check("backgroundBudget.allow 至少 2 处调用（warmDevice / 活动行 / 邀请码采集）", budgetUseOk,
    `backgroundBudget.allow 调用点 ${countCallSites(index, "backgroundBudget.allow")} 处（需 ≥2）`,
    "在 warmDevice / activityWindow / harvestInviteCode 等后台自发出站前调用 backgroundBudget.allow()")

  // 8. persona 解析与互斥校验
  const personaOk =
    countCallSites(index, "resolvePersona") >= 1 &&
    countCallSites(index, "assertNoPersonaMixing") >= 1 &&
    /\bPERSONA_B\b/.test(index)
  check("resolvePersona / assertNoPersonaMixing 实际调用（A/B persona 严格隔离）", personaOk,
    "index.mjs 不得只在 import 行出现 resolvePersona / assertNoPersonaMixing，且需识别 PERSONA_B",
    "按 resolvePersona() 分发头集，出站前用 assertNoPersonaMixing() 校验")

  // 9. persona B UA 与 12 字段设备头
  const codeoHeadersBlock = extractBracedBlock(persona, /(?:function\s+codeoInferenceHeaders|const\s+codeoInferenceHeaders\s*=)/)
  const codeoDeviceBlock = extractBracedBlock(persona, /(?:function\s+officialCodeoDeviceHeader|const\s+officialCodeoDeviceHeader\s*=)/)
  const codeoVersion = OFFICIAL_CONSTANTS.sdk.codeoVersion
  const codeoUaRe = new RegExp(`OFFICIAL_CODEX_UA\\s*=\\s*["']phanthy-codeo/${escapeRe(codeoVersion)}["']`)
  const codeoOk =
    codeoUaRe.test(http) &&
    new RegExp(`"user-agent"\\s*:\\s*(?:OFFICIAL_CODEX_UA|["']phanthy-codeo/${escapeRe(codeoVersion)}["'])`).test(codeoHeadersBlock) &&
    !/"user-agent"\s*:\s*OFFICIAL_UA\b/.test(persona) &&
    countMatches(codeoDeviceBlock, /["']?[a-zA-Z][a-zA-Z0-9_]*["']?\s*:/g) >= OFFICIAL_CONSTANTS.codeoDeviceHeaderFields
  check(`persona B UA 为 phanthy-codeo/${codeoVersion} 且 OFFICIAL_UA 不充当 codeo UA（${OFFICIAL_CONSTANTS.codeoDeviceHeaderFields} 字段设备头）`, codeoOk,
    `src/http.mjs 要导出 OFFICIAL_CODEX_UA="phanthy-codeo/${codeoVersion}"；src/persona.mjs 的 codeoInferenceHeaders 必须用它，不得用 OFFICIAL_UA；officialCodeoDeviceHeader 需有 ${OFFICIAL_CONSTANTS.codeoDeviceHeaderFields} 个字段`,
    "codeo 头集与 12 字段设备头独立定义，绝不复用数据面 UA")

  // 10. 产品事件 4 类全部接线
  const telemetryArgs = [
    ...callFirstArgs(index, "fireTelemetryOnce"),
    ...callFirstArgs(index, "fireProductEvent"),
  ]
  const eventNames = Object.fromEntries(OFFICIAL_CONSTANTS.productEvents)
  const telemetryOk =
    Object.entries(eventNames).every(([key, literal]) =>
      telemetryArgs.some((arg) => arg.includes(`PRODUCT_EVENTS.${key}`) || arg.includes(`"${literal}"`)) &&
      productEvents.includes(literal),
    )
  check("产品事件 4 类全部接线（login_succeeded / app_daily_active / message_sent / api_request_failed）", telemetryOk,
    "index.mjs 必须实际发出全部 4 类产品事件；src/product-events.mjs 需定义对应字面量",
    "在登录成功 / 每日活跃 / 消息发送 / 请求失败四处分别调用 fireTelemetryOnce 或 fireProductEvent")

  // 11. chat.headers 用进程内 UUID，不截断宿主 sessionID
  const chatBlock = extractBracedBlock(index, /"chat\.headers"\s*:/) ||
    extractBracedBlock(index, /\bchat\s*:\s*\{/)
  const chatOk =
    /\bSESSION_ID\b|randomRequestId\s*\(/.test(chatBlock) &&
    !/sessionID\.slice|sessionId\.slice|\.substring\s*\(\s*0\s*,\s*128\s*\)/.test(index)
  check("chat.headers 使用进程内 UUID 会话头，不再截断宿主 sessionID", chatOk,
    "chat.headers 需使用进程内稳定 UUID（SESSION_ID / randomRequestId），index.mjs 不得对宿主 sessionID 做 128 字符截断",
    "统一由 SESSION_ID 生成 x-claude-code-session-id / x-phanthy-session")

  // 12. 端点级头集拆分（catalog 2 / signed 8 / data 5）+ 调用点
  const headersForBlock = extractBracedBlock(api, /export\s+function\s+headersFor\s*\(/)
  const sizes = headerFamilySizes(api, http, phanthyApi)
  const familyFlags = {
    sig: /export\s+function\s+headersFor\s*\([^)]*family\s*=\s*["']data["']/.test(api),
    body: /["']catalog["']/.test(headersForBlock) &&
      /["']signed["']/.test(headersForBlock),
    sizes: sizes.catalog === OFFICIAL_CONSTANTS.headerFamilies.catalog &&
      sizes.signed === OFFICIAL_CONSTANTS.headerFamilies.signed &&
      sizes.data === OFFICIAL_CONSTANTS.headerFamilies.data,
    catalogCall: countMatches(phanthyApi, /family\s*:\s*["']catalog["']/g) >= 1,
    signedCalls: countMatches(phanthyApi, /family\s*:\s*["']signed["']/g) >= 1 &&
      (countMatches(phanthyApi, /family\s*:\s*["']signed["']/g) >= 2 ||
        /sign\s*\?\s*["']signed["']\s*:\s*["']data["']/.test(phanthyApi)),
    activityTimeout: /TIMEOUT\.activity/.test(phanthyApi),
  }
  const familyOk =
    Object.values(familyFlags).every(Boolean)
  check("端点级头集拆分：catalog 2 头 / signed 8 头 / data 5 头且调用点按 family 分发", familyOk,
    `当前头集 ${JSON.stringify(sizes)} / ${JSON.stringify(familyFlags)}；src/api.mjs 的 headersFor 需支持 family=catalog/signed/data 三套端点头集，src/phanthy-api.mjs 按端点传 family 且注册用 TIMEOUT.activity`,
    "禁止统一 baseHeaders() 全家桶；按 catalog / signed / data 端点分别组头")

  // 13. MAX_IP_CANDIDATES = 256
  const ipOk =
    new RegExp(`MAX_IP_CANDIDATES\\s*=\\s*${OFFICIAL_CONSTANTS.maxIpCandidates}\\b`).test(http) &&
    !/MAX_IP_CANDIDATES\s*=\s*(?:4|64|128)\b/.test(http)
  check(`src/http.mjs 的 MAX_IP_CANDIDATES 为 ${OFFICIAL_CONSTANTS.maxIpCandidates}（官方 Or4 口径）`, ipOk,
    `MAX_IP_CANDIDATES 必须等于 ${OFFICIAL_CONSTANTS.maxIpCandidates}，不能停留在旧的 4`,
    "把 MAX_IP_CANDIDATES 改为 256")

  // 14. SDK 常量本机 sidecar 自解析 + 基线回落
  const baseNames = countMatches(clientVersion, /\bBASE_[A-Z_]+/g)
  const probeOk =
    /resolveSdkConstants/.test(clientVersion) &&
    /readFileSync|openSync|readPe|claude-sidecar\.exe|phanthy-codeo\.exe/.test(clientVersion) &&
    baseNames >= 4 &&
    /resolveSdkConstants/.test(http) &&
    ["OFFICIAL_SDK_PACKAGE_VERSION", "OFFICIAL_SDK_RUNTIME_VERSION", "OFFICIAL_INFERENCE_UA", "OFFICIAL_CODEX_UA"]
      .every((k) => new RegExp(`export\\s+const\\s+${k}\\b`).test(http))
  check("SDK 0.80.0 / Runtime v24.3.0 / CLI 2.1.92 / codeo 0.2.23 从本机 sidecar 自解析并有基线回落", probeOk,
    "src/client-version.mjs 需提供 resolveSdkConstants()（读本机 sidecar + BASE_* 兜底），src/http.mjs 的四个导出常量取自其结果",
    "实现 resolveSdkConstants() 并让 OFFICIAL_SDK_PACKAGE_VERSION / OFFICIAL_SDK_RUNTIME_VERSION / OFFICIAL_INFERENCE_UA / OFFICIAL_CODEX_UA 同源")

  // 15. 新增防封模块的导入不得是死导入
  const importRe = /^\s*import\s+\{([^{}]*)\}\s+from\s+["']\.\/src\/(?:account-halt|outbound-budget|persona|product-events|production-auth|client-version)\.mjs["']/gm
  const deadImports = new Set()
  for (const m of read("index.mjs").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(importRe)) {
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim()
      if (name && !countCallSites(index, name) && !countMatches(index, new RegExp(`\\b${escapeRe(name)}\\b`, "g"))) {
        deadImports.add(name)
      }
    }
  }
  check("新增防封模块的导入全部被实际使用（无死导入）", deadImports.size === 0,
    `死导入：${[...deadImports].join(", ") || "(无)"}`,
    "删除或用起来这些从 account-halt / outbound-budget / persona / product-events / production-auth / client-version 导入的符号")

  return { ok: checks.every((c) => c.ok), checks }
}

async function main() {
const ARGS = process.argv.slice(2)
const TEMPLATE_MODE = ARGS.includes("--template")
const ROOT = resolve(ARGS.find((arg) => !arg.startsWith("--")) ?? ".")
const results = []

const SCAFFOLD_PACKAGE = "magpie-plugin-scaffold"
const PLACEHOLDER_PACKAGE_NAME = "unnamed-plugin"
const PLACEHOLDER_DISPLAY_NAME = "⚠ 未命名插件 Unnamed Plugin"
const PLACEHOLDER_PROVIDER_NAME = "⚠ 未命名供应商 Unnamed Provider"
const PLACEHOLDER_MARKERS = ["未命名", "Unnamed", "TODO"]
const SCAFFOLD_NAMES = new Set([SCAFFOLD_PACKAGE, "magpie-plugin-template", PLACEHOLDER_PACKAGE_NAME])
const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const isDisplayName = (v) => /[\u3400-\u9fff]/.test(v) && /[A-Za-z]/.test(v)

function ok(cond, name, note, fix) {
  results.push({ level: cond ? "pass" : "fail", name, note, fix })
  return cond
}
function warn(cond, name, note, fix) {
  results.push({ level: cond ? "pass" : "warn", name, note, fix })
  return cond
}
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

function resolveNpmName(manifest) {
  const candidates = []
  const script = manifest?.scripts?.["publish:npm"]
  if (typeof script === "string") {
    const m = script.match(/(?:node|bun)\s+([^\s]+\.(?:mjs|js|cjs))/)
    if (m) candidates.push(join(ROOT, m[1]))
  }
  candidates.push(join(ROOT, "scripts", "publish-npm.mjs"), join(ROOT, "publish-npm.mjs"))
  for (const file of [...new Set(candidates)]) {
    if (!existsSync(file)) continue
    const src = readFileSync(file, "utf8")
    const constant = src.match(/(?:PUBLISH_AS|NPM_NAME)\s*=\s*["']([^"']+)["']/)
    if (constant) return { name: constant[1], source: file }
    const assigned = src.match(/pkg\.name\s*=\s*["']([^"']+)["']/)
    if (assigned) return { name: assigned[1], source: file }
  }
  const entryPath = join(ROOT, "registry-entry.json")
  if (existsSync(entryPath)) {
    try {
      const entry = JSON.parse(readFileSync(entryPath, "utf8"))
      if (typeof entry.package === "string" && entry.package !== "your-package-name") {
        return { name: entry.package, source: entryPath }
      }
    } catch {
    }
  }
  return null
}

let pkg = null
const pkgPath = join(ROOT, "package.json")
if (ok(existsSync(pkgPath), "package.json 存在", "插件必须是一个 npm 包")) {
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  } catch (e) {
    ok(false, "package.json 可解析", String(e.message ?? e))
  }
}

const npmInfo = pkg ? resolveNpmName(pkg) : null

if (pkg) {
  ok(typeof pkg.name === "string" && pkg.name.length > 0,
     "package.json 的 name 非空",
     "它同时是卡片标题、git 依赖键与 npm 包名")

  warn(TEMPLATE_MODE || !SCAFFOLD_NAMES.has(pkg.name),
       "name 已改成自己的（不是脚手架默认值/占位符）",
       "模板占位符或脚手架名都不能直接发布",
       "改成小写 ASCII 包名，例如 huawei")

  const packageName = typeof pkg.name === "string" ? pkg.name : ""
  if (!TEMPLATE_MODE) {
    ok(!SCAFFOLD_NAMES.has(packageName),
       "package.json 的 name 不是占位符",
       `仍是「${packageName}」—— 这说明包名还没改`,
       "改成小写 ASCII 包名，例如 huawei")
  }
  ok(NPM_NAME.test(packageName),
     "package.json 的 name 是合法依赖键（slug）",
     "bun 用包名当依赖键：空格/中文/大写会让 magpie plugin update 报 unrecognised dependency format",
     "只允许小写字母、数字、. _ -（可带 @scope/）；例：huawei、codearts-auth")
  const displayName = String(pkg.magpie?.name ?? "")
  if (!TEMPLATE_MODE) {
    const marker = PLACEHOLDER_MARKERS.find((m) => displayName.includes(m))
    ok(!marker,
       "magpie.name 不是占位符",
       `仍含「${marker ?? ""}」—— 卡片标题会一直显示占位符`,
       '写进 package.json.magpie.name，格式 <中文> <English>，例如「华为云 HUAWEI」')
  }
  ok(isDisplayName(displayName),
     "magpie.name 是 <中文> <English> 显示名",
     "缺中文/English/空格：用户搜另一种语言找不到，或标题读成一串",
     '在 package.json 加 "magpie": { "name": "华为云 HUAWEI" }')
  if (npmInfo) {
    ok(displayName !== npmInfo.name,
       "magpie.name 不是 npm 包名",
       "npm 名是 ASCII slug，显示名要另写；拿包名当标题会显示成 huawei-auth",
       `npm 包名是 ${npmInfo.name}；magpie.name 写「华为云 HUAWEI」`)
  }
  if (npmInfo) {
    ok(NPM_NAME.test(npmInfo.name),
       "npm 包名是合法依赖键",
       "npm 名由 publish:npm 注入；npm 名本身也不能带空格",
       `现在是 ${npmInfo.name}`)
  } else if (!TEMPLATE_MODE) {
    warn(false,
         "无法确定 npm 包名",
         "没有 publish:npm，也没有填好的 registry-entry.json",
         "加 scripts/publish-npm.mjs（PUBLISH_AS = npm 包名），或让 create.mjs 生成")
  }

  ok(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ""),
     "version 是语义化版本",
     "更新检测靠比版本号；不合法就一直显示「有新版」",
     `现在是 ${pkg.version}`)

  ok(typeof pkg.description === "string" && pkg.description.length >= 20,
     "description 说清楚了签入什么",
     "发现页只显示这一行")

  ok(pkg.type === "module",
     "type 是 module",
     "magpie 用 import() 加载，commonjs 会失败")

  const entry = pkg.main ?? (typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."]?.import ?? pkg.exports?.["."])
  ok(!!entry, "声明了入口（main 或 exports）", "否则 magpie 猜不到从哪加载")
  if (entry) {
    ok(existsSync(join(ROOT, String(entry))), `入口文件存在：${entry}`)
  }

  ok(Array.isArray(pkg.files) && pkg.files.length > 0,
     "files 白名单非空",
     "不写就把整个仓库（含测试、截图）发到 npm")

  ok(typeof pkg.scripts?.["publish:npm"] === "string" && pkg.scripts["publish:npm"].length > 0,
     "package.json 有 publish:npm 脚本",
     "显示名不能直接 npm publish（含中文/大写会被 registry 拒）；发布时由脚本临时换名",
     '加 "publish:npm": "node scripts/publish-npm.mjs"')
  const publishFile = [join(ROOT, "scripts", "publish-npm.mjs"), join(ROOT, "publish-npm.mjs")]
    .find((f) => existsSync(f))
  ok(!!publishFile,
     "publish-npm 脚本存在",
     "有 publish:npm 脚本但没有文件，npm run publish:npm 会直接失败",
     "从脚手架复制 scripts/publish-npm.mjs，改 PUBLISH_AS 为 npm 包名")
  const releaseYml = join(ROOT, ".github", "workflows", "release.yml")
  if (existsSync(releaseYml)) {
    const releaseSrc = readFileSync(releaseYml, "utf8")
    // 只发 GitHub Release 的插件没有 npm job，也就没有 NPM_TOKEN 与 E409 守卫可查。
    // 这类仓库不算缺门禁；只有真正带 npm job 时才强制下面两条。
    const shipsNpm = /^\s{2}npm:/m.test(releaseSrc) || /NPM_TOKEN/.test(releaseSrc)
    if (shipsNpm) {
      ok(/NPM_TOKEN/.test(releaseSrc),
         "release.yml 引用 NPM_TOKEN",
         "没有 secret 门，CI 的 npm 步骤会静默跳过（假绿），用户以为已发布",
         "在 release.yml 的 npm 步骤加 env: NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}")
      ok(/npm view/.test(releaseSrc) && /(版本已存在|already published|skipping)/i.test(releaseSrc),
         "release.yml 有「npm 版本已存在则跳过」守卫",
         "本地 release.mjs 先发过、tag 触发 workflow 再发会 E409 变红；守卫要查 npm view 后 exit 0",
         "在 npm 步骤前加：npm view \"$NPM_NAME@$VERSION\" version && exit 0")
    } else {
      ok(true, "release.yml 不发 npm（只发 GitHub Release），跳过 npm 门禁")
      ok(true, "无需 npm 版本已存在守卫（不发 npm）")
    }
  } else {
    ok(false,
       "release.yml 存在",
       "没有 release.yml 就没有 tag/Release 的门禁",
       "从脚手架复制 .github/workflows/release.yml")
  }

  const kw = Array.isArray(pkg.keywords) ? pkg.keywords.map((k) => String(k).toLowerCase()) : []
  ok(kw.includes("opencode"), "keywords 含 opencode", "市场搜索问的是 npm `<query> opencode`")
  ok(kw.some((k) => k === "plugin" || k === "auth" || k === "provider"),
     "keywords 含 plugin / auth / provider 之一")
  ok(kw.some((k) => k === "magpie" || k === "magpie-plugin"),
     "keywords 含 magpie", "社区按这个收")

  ok(pkg.license === "MIT", "license 是 MIT", "社区默认许可", `现在是 ${pkg.license}`)

  const icon = pkg.magpie?.icon
  if (icon) {
    ok(/^(https:\/\/|data:image\/)/i.test(icon),
       "magpie.icon 是 https:// 或 data:image/ 开头",
       "magpie 只认这两种（ownIcon）")
    ok(icon.length <= (3 << 19),
       "magpie.icon ≤ 1 MB",
       "超了会被丢掉，插件卡片回退成灰方块")
  } else {
    warn(false, "magpie.icon 已设置",
         "插件卡片（列表那一行、详情页左上角）只认它；auth.icon 到不了那里",
         "把 auth.icon 那份 data URI 抄进 package.json 的 magpie.icon")
  }

  const mc = pkg.magpie?.maxConcurrency
  if (mc !== undefined) {
    ok(Number.isInteger(mc) && mc >= 1 && mc <= 1000,
       "magpie.maxConcurrency 是 1-1000 的整数", "超出范围会被忽略")
  }

  warn(pkg.magpie?.carries === undefined,
       "没有已作废的 magpie.carries",
       "徽章由注册的 provider 名派生（magpie ≥ 0.1.1744），这个字段宿主不读",
       "删掉 magpie.carries；想让徽章读起来清楚，改的是供应商 name")
}

const licPath = join(ROOT, "LICENSE")
if (ok(existsSync(licPath), "LICENSE 文件存在", "GitHub 靠它认许可，卡片才有许可那一格")) {
  const lic = readFileSync(licPath, "utf8")
  ok(/Permission is hereby granted,\s*free of charge/i.test(lic),
     "LICENSE 是 MIT 正文",
     "归属说明别插进正文，否则 GitHub 返回 NOASSERTION")
  warn(!/^Portions of this/im.test(lic),
       "归属说明没有夹在 LICENSE 里",
       "夹了的话 GitHub 认不出 MIT",
       "挪到 NOTICE.md")
  if (!TEMPLATE_MODE) {
    const placeholder = /\bYOUR NAME\b|<COPYRIGHT HOLDER>|<作者>|<OWNER>/i.test(lic)
    ok(!placeholder,
       "LICENSE 的版权行不是占位符",
       "GitHub 会把它原样显示成许可归属；占位符等于没写归属",
       "把 YOUR NAME 换成真实的权利人（昵称/组织即可，别写邮箱）")
  }
}

const providerNames = []
const entryFile = pkg?.main ?? (typeof pkg?.exports === "string" ? pkg.exports : pkg?.exports?.["."]?.import ?? pkg?.exports?.["."])
if (entryFile && existsSync(join(ROOT, String(entryFile)))) {
  const p = join(ROOT, String(entryFile))
  let mod = null
  let loadErr = ""
  try {
    mod = await import(pathToFileURL(p).href)
  } catch (e) {
    loadErr = String(e?.message ?? e)
  }

  if (ok(!loadErr, "入口能被 import", "加载失败 = 插件完全不工作", loadErr.slice(0, 300))) {
    const fns = Object.entries(mod).filter(([, v]) => typeof v === "function")
    ok(fns.length > 0, "至少导出一个插件函数", "形如 export const PhanthyCodeAuthPlugin = async (...) => ({...})")

    for (const [name, fn] of fns) {
      let hooks = null
      try {
        hooks = await fn({ client: {}, directory: ROOT }, undefined)
      } catch (e) {
        ok(false, `导出函数 ${name} 能被调起来`,
           "加载时抛错会让整个插件宿主起不来",
           String(e?.message ?? e).slice(0, 200))
        continue
      }
      const keys = hooks && typeof hooks === "object" ? Object.keys(hooks) : []
      const known = keys.filter((k) => ["config", "auth", "provider", "chat.headers"].includes(k))
      ok(known.length > 0, `导出函数 ${name} 返回了钩子`,
         "一个都没有 = 它不是插件，只是被误导出（辅助函数要挂到 _internal 对象上）",
         `拿到的键：${keys.join(",") || "(空)"}`)
      if (hooks?.auth?.icon && pkg?.magpie?.icon) {
        ok(hooks.auth.icon === pkg.magpie.icon,
           "auth.icon 与 package.json 的 magpie.icon 一致（坑 36）",
           "两处各管一块 UI，不一致会一半官方图标一半灰方块",
           "把同一份 data URI 抄到两处")
      }
      if (hooks?.auth?.icon) {
        const placeholderIcon = /<text[^>]*>\s*A\s*<\/text>/i.test(hooks.auth.icon)
        ok(!placeholderIcon,
           "auth.icon 不是模板占位图标（字母 A 的 SVG）",
           "真图标要从客户端安装包的 RT_ICON 提：node scripts/app-icon.mjs <installer.exe>",
           "见 HOOKS.md 九、图标与并发")
      }
      if (typeof hooks.config === "function") {
        const cfg = {}
        try {
          await hooks.config(cfg)
          for (const [providerId, provider] of Object.entries(cfg.provider ?? {})) {
            if (provider && typeof provider.name === "string") {
              providerNames.push({ exportName: name, providerId, name: provider.name })
            }
            if (providerId === "phanthycode") {
              const website = JSON.parse(readFileSync(pkgPath, "utf8")).magpie.providers.phanthycode.website
              if (provider.website !== website) throw new Error(`config.website 应为 ${website}`)
            }
          }
        } catch (e) {
          warn(false,
               `导出函数 ${name} 的 config() 能读出 provider name`,
               String(e?.message ?? e).slice(0, 200),
               "provider 的显示名也要检查，config() 必须能在空配置上安全执行")
        }
      }
    }

    for (const { providerId, name: providerName } of providerNames) {
      const placeholder = PLACEHOLDER_MARKERS.find((marker) => providerName.includes(marker))
      if (!TEMPLATE_MODE) {
        ok(!placeholder,
           `provider name 不是占位符（${providerId}）`,
           `仍含「${placeholder ?? ""}」—— 卡片上的供应商名会一直显示占位符`,
           `请把 provider name 改成 <中文> <English>，例如「码道 CodeArts」；模板默认是 ${PLACEHOLDER_PROVIDER_NAME}`)
      }
      ok(isDisplayName(providerName),
         `provider name 含中文 + English（${providerId}）`,
         "只写一种语言，用户搜另一种时找不到；provider name 不是依赖键，可以带空格",
         "例如「码道 CodeArts」「果办 OfficeAce」")
    }

    const objExports = Object.keys(mod).filter((k) => k !== "default" && typeof mod[k] === "object")
    warn(true,
         objExports.length ? `对象导出（不会被当插件）：${objExports.join(", ")}` : "没有多余的对象导出",
         "测试用的东西放 _internal 这类对象里")
  }
}

function changelogVersionPattern(version) {
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^[ \\t]{0,3}#{1,6}[ \\t]+${escaped}(?![0-9A-Za-z.+-])`, "m")
}

function changelogHasVersion(text, version) {
  if (!version) return false
  return changelogVersionPattern(version).test(String(text))
}

const chgPath = join(ROOT, "CHANGELOG.md")
if (existsSync(chgPath) && pkg?.version) {
  const chg = readFileSync(chgPath, "utf8")
  ok(changelogHasVersion(chg, pkg.version),
     `CHANGELOG 有 ${pkg.version} 这一段`,
     "发版时 Release 正文从它抽；没有就等于没写更新说明",
     `在 CHANGELOG 顶部加一节标题 \`## ${pkg.version} — YYYY-MM-DD\`；正文里出现同样的数字不算`)
}

const SUSPECT = [
  [/eyJhbGciOiJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{20,}/, "看起来像真的 JWT"],
  [/[CcDd]:[\\/]Users[\\/][A-Za-z0-9._-]+/, "硬编码的本机用户路径"],
]
// AF1/§8：门禁清单不得硬编码顶层目录，否则新增目录静默漏扫（假绿）。
// 动态发现全仓文本/代码文件，walk() 已跳过 node_modules 与 .git。
const SCAN_EXT = /\.(m?js|ts|json|md|html|py)$/
const suspectFiles = walk(ROOT).filter((f) => SCAN_EXT.test(f))
for (const f of suspectFiles) {
  const text = readFileSync(f, "utf8")
  for (const [re, why] of SUSPECT) {
    const m = text.match(re)
    if (!m) continue
    const hit = m[0]
    if (/fake|example|placeholder|占位|demo|deadbeef|test-jwt/i.test(hit)) continue
    if (/Users[\\/]+(Administrator|test|user|you)\b/i.test(hit) && /your|example|占位/i.test(hit)) continue
    const rel = f.replace(ROOT + "\\", "").replace(ROOT + "/", "")
    warn(false, `${rel}: ${why}`,
         `命中的是 ${hit.slice(0, 44)}`,
         why.includes("路径") ? "换成 join(homedir(), ...)" : "换成占位符")
  }
}

const ISO_STRICT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
// src/quota.mjs 的 toIso 同时接受 YYYY/MM/DD 与 YYYY-MM-DD 两种日期分隔
const SLASH_DATE = /^\d{4}\/\d{2}\/\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/
const DATE_LIKE = /^\d{4}[-/]\d{2}[-/]\d{2}/
const lineAt = (text, idx) => text.slice(0, idx).split("\n").length

/** 只检查「同一个对象字面量」内的键，避免 ±6 行窗口把相邻窗口的 amount/limit 算进来 */
function scanWindowObjectLiterals(text) {
  const { tokens } = lexJs(text)
  const stack = []
  const asideHits = []
  const timeHits = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === "punct" && t.value === "{") { stack.push({ keys: new Map() }); continue }
    if (t.type === "punct" && t.value === "}") {
      const ctx = stack.pop()
      if (!ctx) continue
      const aside = ctx.keys.get("aside")
      if (aside?.raw === "true" && (ctx.keys.has("amount") || ctx.keys.has("limit"))) {
        asideHits.push({ line: lineAt(text, aside.start), field: ctx.keys.has("amount") ? "amount" : "limit" })
      }
      for (const key of ["resetsAt", "runsOutAt"]) {
        const entry = ctx.keys.get(key)
        if (entry && entry.type === "string") timeHits.push({ line: lineAt(text, entry.start), key, value: entry.raw })
      }
      continue
    }
    if (!stack.length) continue
    const ctx = stack[stack.length - 1]
    const key = t.type === "ident" ? t.value
      : t.type === "string" && /^["'][A-Za-z_$][\w$]*["']$/.test(t.value) ? t.value.slice(1, -1) : ""
    if (!key) continue
    const colon = tokens[i + 1]
    if (!colon || colon.type !== "punct" || colon.value !== ":") continue
    const val = tokens[i + 2]
    if (val) ctx.keys.set(key, { raw: val.value, type: val.type, start: t.start })
  }
  return { asideHits, timeHits }
}

for (const target of ["src", "index.mjs"]) {
  const p = join(ROOT, target)
  if (!existsSync(p)) continue
  const files = statSync(p).isDirectory() ? walk(p) : [p]
  for (const f of files) {
    if (!/\.m?js$/.test(f)) continue
    const text = readFileSync(f, "utf8")
    if (!/usage|windows|aside|resetsAt/.test(text)) continue
    const rel = f.replace(ROOT + "\\", "").replace(ROOT + "/", "")

    const { asideHits, timeHits } = scanWindowObjectLiterals(text)
    for (const { line, field } of asideHits) {
      warn(
        false,
        `${rel}:${line}  aside 窗口给了 ${field}`,
        "magpie 会把它当真额度算占比，而「总量=剩余」的假总量永远算成 100%",
        "aside 窗口只给 display + unit，把 amount/limit 去掉",
      )
    }

    for (const { line, key, value } of timeHits) {
      const timeText = value.slice(1, -1)
      if (!DATE_LIKE.test(timeText)) continue
      if (ISO_STRICT.test(timeText) || SLASH_DATE.test(timeText)) continue
      warn(
        false,
        `${rel}:${line}  ${key} 不是 ISO 格式`,
        `命中 "${timeText}" —— magpie 解析不了会把整条窗口丢掉（卡片显示「剩余额度未知」）`,
        "厂商给的 \"2026-10-28 23:59:59\" 要先自己拆字段再 toISOString()",
      )
    }
  }
}

const npmName = npmInfo?.name ?? pkg?.name

const entryJson = join(ROOT, "registry-entry.json")
if (existsSync(entryJson) && pkg?.name) {
  let entry = null
  try {
    entry = JSON.parse(readFileSync(entryJson, "utf8"))
  } catch (e) {
    ok(false, "registry-entry.json 是合法 JSON", String(e.message))
  }
  if (entry) {
    if (entry.package === "your-package-name") {
      warn(false, "registry 条目还是模板占位名",
           "模板自己留着占位名；派生出来的仓库要改成自己的包名",
           "把 your-package-name / your-provider-id 换成真的")
    } else {
      ok(entry.package === npmName,
         "registry 条目的 package 与 npm 包名一致",
         "不一致会让市场认错包",
         `条目写 ${entry.package}，npm 包名是 ${npmName}`)
    }
    ok(typeof entry.name === "string" && entry.name.length > 0,
       "registry 条目有 name（市场里的显示名）")
    if (!TEMPLATE_MODE) {
      const marker = PLACEHOLDER_MARKERS.find((m) => String(entry.name).includes(m))
      ok(!marker && isDisplayName(String(entry.name)),
         "registry 条目的 name 是 中文 + English 显示名",
         `中文 + English 可在市场里搜到两种语言；当前是「${entry.name}」`,
         '改成 <中文> <English>，例如「华为云 HUAWEI」')
    }
    ok(entry.summary && typeof entry.summary.zh === "string" && typeof entry.summary.en === "string",
       "registry 条目有中英双语 summary")
    if (!TEMPLATE_MODE) {
      const text = `${entry.summary?.zh ?? ""} ${entry.summary?.en ?? ""}`
      const templateish = /One sentence|一句话：签入|what the user gets|用户得到什么/.test(text)
      ok(!templateish,
         "registry summary 不是模板句",
         "市场里显示的就是这两行；模板句等于没写（审计 F13）",
         '写清「签入什么、用户得到什么」，例如「用 PhanthyWork 账号直连云端模型目录与额度」')
    }
  }
} else {
  warn(false, "没有 registry-entry.json",
       "想上 registry 才需要它；不上架也不影响使用",
       "从模板根目录复制一份，改 package / name / providers / summary")
}

{
  const abs = []
  if (entryFile && existsSync(join(ROOT, String(entryFile)))) abs.push(join(ROOT, String(entryFile)))
  const srcDir = join(ROOT, "src")
  if (existsSync(srcDir)) abs.push(...walk(srcDir))
  const hits = abs
    .filter((f) => f.endsWith(".mjs"))
    .filter((f) => /plugin-market\.json|startSelfRegister/.test(readFileSync(f, "utf8")))
    .map((f) => f.slice(ROOT.length + 1))
  ok(hits.length === 0,
     "不写 magpie 的市场缓存（plugin-market.json）",
     "那份文件属于 magpie：按包名 merge 会把 registry 条目盖掉",
     `命中的文件：${hits.join(", ")}`)
}

{
  const rows = scanErrorCodes(ROOT)
  const bad = rows.filter((r) => !r.ok)
  ok(bad.length === 0,
     "错误出口都带 status + code，且 code 在 ERROR-CODES 词表内",
     bad.length ? bad.map((r) => `${r.file}:${r.line} ${r.rule} ${r.message}`).join("；") : "",
     "ERROR-CODES.md §4（R1-R9）· §6 有最小实现模板")
}

{
  const rows = scanUserAgents(ROOT)
  const bad = rows.filter((r) => r.level === "fail")
  const silent = rows.filter((r) => r.level === "warn")
  ok(bad.length === 0,
     "出站请求的 User-Agent 是官方客户端 UA（不是自产品名 / 运行时默认 / 截断 Mozilla）",
     bad.length ? bad.map((r) => `${r.file}:${r.line} ${r.value} —— ${r.message}`).join("；") : "",
     "README「3. User-Agent 常常是硬校验」· 单独跑：node scripts/check-ua.mjs")
  warn(silent.length === 0,
       "每个打上游的文件都显式带了 User-Agent（不显式 = 透传 magpie/<version>）",
       silent.length ? silent.map((r) => r.file).join("；") : "",
       "在该请求的 headers 里带官方客户端 UA；静态拼不出来的，人工确认一次")
}

// ---------- 编码纪律（V16/U+FFFD + C0 控制字符，全仓动态发现）----------
// 编辑工具偶发把 CJK 写成 U+FFFD；门禁不扫就等于静默漏过（假绿）。
// 允许 \t \n \r，其余 C0 控制字符（含 NUL）一律拒绝。
{
  const TEXT_EXT = /\.(m?js|ts|json|md|html|py)$/
  let damaged = 0
  for (const f of walk(ROOT).filter((p) => TEXT_EXT.test(p))) {
    const text = readFileSync(f, "utf8")
    const rel = f.replace(ROOT + "\\", "").replace(ROOT + "/", "")
    if (text.includes("\uFFFD")) {
      ok(false, `${rel} 无 U+FFFD（编辑损坏）`, "检出 U+FFFD", "重新以 UTF-8 写入该文件")
      damaged++
    }
    const ctrl = text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
    if (ctrl) {
      ok(false, `${rel} 无 C0 控制字符`, `U+${ctrl[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`, "移除非法控制字符（\t \n \r 允许）")
      damaged++
    }
  }
  if (damaged === 0) ok(true, "全仓文本文件无 U+FFFD / C0 控制字符", "walk(ROOT) 动态发现所有文本文件", "")
}

{
  // 防封接线与常量差分：15 项静态门禁，全部计入现有通过/失败计数
  for (const c of scanAntiBanWiring(ROOT).checks) {
    ok(c.ok, c.name, c.ok ? "" : c.note, c.ok ? "" : c.fix)
  }
}

const fails = results.filter((r) => r.level === "fail")
const warns = results.filter((r) => r.level === "warn")
const passes = results.filter((r) => r.level === "pass")

const color = (code, s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s)
const mark = { pass: color(32, "✓"), fail: color(31, "✗"), warn: color(33, "!") }
console.log(`\n供应商插件规定检查 · ${ROOT}\n`)
for (const r of results) {
  console.log(`  ${mark[r.level]} ${r.name}`)
  if (r.level !== "pass" && r.note) console.log(`      ${r.note}`)
  if (r.level !== "pass" && r.fix) console.log(`      → ${r.fix}`)
}
console.log(`\n  通过 ${passes.length} · 警告 ${warns.length} · 失败 ${fails.length}\n`)
process.exit(fails.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main()
