#!/usr/bin/env node

import { readFileSync, existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const VERBOSE = process.argv.includes("--verbose")

const COLORS = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}

let pass = 0
const fails = []
const warns = []
const ok = (msg) => { pass++; if (VERBOSE) console.log(COLORS.green(`✓ ${msg}`)) }
const fail = (msg, detail) => { fails.push(detail ? `${msg}\n${indent(detail)}` : msg) }
const warn = (msg, detail) => { warns.push(detail ? `${msg}\n${indent(detail)}` : msg) }
const indent = (s) => String(s).split("\n").map((line) => "    " + line).join("\n")

const CN = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
const parseCn = (s) => {
  if (/^\d+$/.test(s)) return Number(s)
  if (s.length === 1) return CN[s] ?? NaN
  if (s.startsWith("十")) return 10 + (CN[s[1]] ?? 0)
  if (s.includes("十")) {
    const [a, b] = s.split("十")
    return (CN[a] ?? NaN) * 10 + (b ? (CN[b] ?? 0) : 0)
  }
  return NaN
}

/**
 * 标题里的「N 条」与表内行数核对。
 * 关键：条数行常写在 `##` 上，而表格分散在它下面的多个 `###` 小节里
 * （如 OFFICIAL-SOURCES.md:37 的「22 条」）。所以不能遇任意 `#{1,4}` 就 break，
 * 要跨过比它更深的子标题继续累加，直到遇到同级或更高级标题才收尾。
 * 返回 [{ line, claimed, rows }]，line 为 1-based 行号。
 */
export function analyzeRowClaims(lines) {
  const bad = []
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^#{1,4}\s+.*?([0-9]+|[零一二两三四五六七八九十]+)\s*条(?=$|[的会在，、。：；（）()\s])/)
    if (!head) continue
    const claimed = parseCn(head[1])
    if (!Number.isFinite(claimed) || claimed < 2) continue

    const levelMatch = /^(#{1,4})\s/.exec(lines[i])
    const claimLevel = levelMatch ? levelMatch[1].length : 2

    let rows = 0
    let seenHeader = false
    let blanks = 0
    for (let j = i + 1; j < lines.length && j < i + 400; j++) {
      const line = lines[j]
      const heading = /^(#{1,4})\s/.exec(line)
      if (heading) {
        if (heading[1].length <= claimLevel) break // 同级/更高级标题：本节结束
        // 更深的子标题：表格可能换了一批，重置表头状态继续累加
        seenHeader = false
        blanks = 0
        continue
      }
      if (/^\s*$/.test(line)) {
        if (++blanks > 2) break
        continue
      }
      if (!/^\s*\|/.test(line)) {
        if (rows > 0) break // 表格后出现正文，本节表格已收完
        continue
      }
      blanks = 0
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) {
        seenHeader = true
        continue
      }
      if (!seenHeader) continue
      rows++
    }
    if (rows > 0 && rows !== claimed) {
      bad.push({ line: i + 1, claimed, rows })
    }
  }
  return bad
}

/** GitHub 风格标题锚点：小写、去标点、空格转连字符。 */
export function slugHeading(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .trim()
}

/** 从 markdown 文本里收集所有标题锚点。 */
export function headingAnchors(mdText) {
  const set = new Set()
  for (const line of String(mdText).split("\n")) {
    const h = line.match(/^#{1,6}\s+(.*)$/)
    if (h) set.add(slugHeading(h[1]))
  }
  return set
}

/**
 * 相对链接检查：文件存在性 + 锚点有效性 + 无扩展名链接。
 * - 带锚点：目标文件必须存在，且（markdown 时）锚点必须命中某个标题。
 * - 无扩展名（如 ./LICENSE）：同样查存在性，不再被 FILE_EXT 过滤掉。
 * 返回死链描述数组。exists/read 由调用方注入，便于测试。
 */
export function findDeadLinks(text, { file, baseDir, root, selfPath, exists, read }) {
  const dead = []
  const linkRe = /\[[^\]]*\]\(([^)\s]+)\)/g
  const FILE_EXT = /\.(?:md|mjs|js|json|yml|yaml|py|sh)$/i

  let m
  while ((m = linkRe.exec(text))) {
    const raw = m[1]
    const hashIdx = raw.indexOf("#")
    const filePart = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).split("?")[0]
    const anchor = hashIdx >= 0 ? raw.slice(hashIdx + 1) : ""
    if (!filePart && !anchor) continue
    if (filePart && /^[a-z]+:/i.test(filePart)) continue
    if (filePart && filePart.startsWith("/")) continue

    const abs = filePart ? resolve(baseDir, filePart) : selfPath
    if (!abs.startsWith(root)) continue

    const line = text.slice(0, m.index).split("\n").length
    if (anchor) {
      if (!exists(abs)) {
        dead.push(`${file}:${line}  → ${raw}（目标文件不存在）`)
        continue
      }
      if (FILE_EXT.test(abs)) {
        const anchors = headingAnchors(read(abs))
        if (!anchors.has(anchor)) {
          dead.push(`${file}:${line}  → ${raw}（锚点不存在）`)
        }
      }
      continue
    }
    if (!exists(abs)) dead.push(`${file}:${line}  → ${raw}`)
  }
  return dead
}

function trackedFiles(root) {
  try {
    return execFileSync("git", ["ls-files"], { encoding: "utf8", cwd: root })
      .split("\n").map((s) => s.trim()).filter(Boolean)
  } catch {
    console.error(COLORS.red("✗ 不是 git 仓库（或 git 不可用）—— 本脚本靠 git ls-files 定位文件"))
    process.exit(2)
  }
}

function main() {
  const ROOT = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? ".")
  const pkgPath = join(ROOT, "package.json")
  if (!existsSync(pkgPath)) {
    console.error(COLORS.red("✗ 没有 package.json —— 请在仓库根目录跑"))
    process.exit(2)
  }

  const FILES = trackedFiles(ROOT).filter((f) => existsSync(join(ROOT, f)))
  const read = (f) => readFileSync(join(ROOT, f), "utf8").replace(/\r\n/g, "\n")

  ;(() => {
    const bad = []
    for (const f of FILES.filter((x) => x.endsWith(".md"))) {
      const lines = read(f).split("\n")
      for (const { line, claimed, rows } of analyzeRowClaims(lines)) {
        bad.push(`${f}:${line}  标题写「${claimed} 条」，表内 ${rows} 行`)
      }
    }
    if (bad.length === 0) ok("标题里的「N 条」与表内行数一致（跨子标题累加）")
    else fail(`标题的条数与表格不符 —— 这是读者最容易被误导的地方`, bad.join("\n"))
  })()

  ;(() => {
    const dead = []
    for (const f of FILES.filter((x) => x.endsWith(".md"))) {
      const text = read(f)
      const baseDir = dirname(join(ROOT, f))
      dead.push(...findDeadLinks(text, {
        file: f,
        baseDir,
        root: ROOT,
        selfPath: join(ROOT, f),
        exists: (abs) => existsSync(abs),
        read,
      }))
    }
    if (dead.length === 0) ok("文档里的相对链接、锚点都指向存在的文件/标题")
    else fail(`有 ${dead.length} 条相对链接或锚点无效`, dead.join("\n"))
  })()

  console.log()
  if (VERBOSE) console.log(COLORS.dim(`—— ${FILES.length} 个被跟踪文件 ——`))
  console.log(`${COLORS.bold("通过")} ${pass} · ${COLORS.yellow(`警告 ${warns.length}`)} · ${COLORS.red(`失败 ${fails.length}`)}`)
  for (const w of warns) console.log(COLORS.yellow(`\n⚠ ${w}`))
  for (const f of fails) console.log(COLORS.red(`\n✗ ${f}`))
  if (fails.length > 0) {
    console.log(COLORS.dim("\n修法：标题条数要与表格行数一致；相对链接要指向仓库里存在的文件，锚点要命中目标标题。"))
    process.exit(1)
  }
  console.log(COLORS.green("\n文档时新性检查全过"))
}

// 直接运行时才执行；被测试 import 时只暴露纯函数。
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main()
}
