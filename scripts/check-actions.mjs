#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

const execFileAsync = promisify(execFile)

const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"))
const ROOT = resolve(positional[0] ?? ".")
const OFFLINE = process.argv.includes("--offline")
const AS_JSON = process.argv.includes("--json")
const NO_CACHE = process.argv.includes("--no-cache")
const CACHE_FILE = join(tmpdir(), "magpie-check-actions-cache.json")
const CACHE_TTL_MS = 10 * 60 * 1000
const CONCURRENCY = 6

const COLORS = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}

export const parseVer = (s) => {
  const m = String(s).replace(/^v/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
  return m ? [Number(m[1]), m[2] === undefined ? null : Number(m[2]), m[3] === undefined ? null : Number(m[3])] : null
}

/**
 * 是否「GitHub API 限流」响应体。
 * 403 限流时返回形如 {"message":"API rate limit exceeded for xxx","documentation_url":...}，
 * 必须与「真的查不到」区分开，不能一起当 unknown 吞掉。
 */
export function isRateLimitBody(body) {
  return Boolean(body) && typeof body === "object" &&
    typeof body.message === "string" && /rate limit/i.test(body.message)
}

/**
 * 单个引用判定：纯函数，便于回归测试。
 * - 40 位完整 SHA 引用单列 pinned（不算浮动，与 Scorecard Pinned-Dependencies 口径一致）
 * - 限流单独成 ratelimited，明确「无法判断」而非静默 unknown
 */
export function classifyAction({ ref, latest, offline, rateLimited }) {
  if (/^[0-9a-f]{40}$/.test(String(ref))) return "pinned"
  const cur = parseVer(ref)
  if (!cur) return "float"
  if (offline) return "skip"
  if (latest === null || latest === undefined) return rateLimited ? "ratelimited" : "unknown"
  const lat = parseVer(latest)
  if (!lat) return "unknown"
  if (cur[1] === null) return cur[0] === lat[0] ? "ok" : "behind"
  if (cur[2] === null) return cur[0] === lat[0] && cur[1] === lat[1] ? "ok" : "behind"
  const same = cur[0] === lat[0] && cur[1] === lat[1] && cur[2] === lat[2]
  return same ? "ok" : "behind"
}

/**
 * 退出码：behind 恒为 2（真问题）；CI 下 unknown/ratelimited > 0 即失败（1），
 * 本地只打印警告、保持可跑（0）。
 */
export function resolveExit({ behind, unknown, ratelimited, ci }) {
  if (behind > 0) return 2
  if (ci && (unknown > 0 || ratelimited > 0)) return 1
  return 0
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const filePath = join(dir, name)
    const st = statSync(filePath)
    if (st.isDirectory()) walk(filePath, out)
    else if (/\.ya?ml$/.test(name)) out.push(filePath)
  }
  return out
}

async function curlJson(url, headers) {
  // -f：HTTP >= 400 时 curl 退出非 0，stdout 仍带响应体；否则 403 限流会被当 200 解析。
  const { stdout } = await execFileAsync("curl", ["-sSf", "--max-time", "20", ...headers, url], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 })
  return JSON.parse(stdout)
}

/** 请求失败时返回结构化结果，区分限流 / 非限流错误，供上层给明确判定。 */
async function curlJsonSafe(url, headers) {
  try {
    const body = await curlJson(url, headers)
    return { ok: true, body }
  } catch (err) {
    // -f 下 403 的响应体仍在 stdout，尽量解析出来判断是不是限流
    let body = null
    const stdout = err?.stdout
    if (typeof stdout === "string" && stdout.trim()) {
      try { body = JSON.parse(stdout) } catch {}
    }
    return { ok: false, body, rateLimited: isRateLimitBody(body) }
  }
}

async function latestTag(repo, cache) {
  const hit = cache[repo]
  if (hit && typeof hit.tag === "string" && Date.now() - (hit.at ?? 0) < CACHE_TTL_MS) return hit.tag
  const headers = ["-H", "Accept: application/vnd.github+json", "-H", "User-Agent: check-actions"]
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (tok) headers.push("-H", `Authorization: Bearer ${tok}`)

  const isSemverTag = (n) => /^v\d+(\.\d+)*$/.test(n)

  try {
    const { ok, body } = await curlJsonSafe(`https://api.github.com/repos/${repo}/releases/latest`, headers)
    if (ok && body?.tag_name && isSemverTag(body.tag_name)) {
      cache[repo] = { tag: body.tag_name, at: Date.now() }
      return body.tag_name
    }
  } catch {}

  try {
    const { ok, body } = await curlJsonSafe(`https://api.github.com/repos/${repo}/tags?per_page=100`, headers)
    if (ok && Array.isArray(body) && body.length) {
      const sem = body.map((t) => t.name).filter(isSemverTag)
      sem.sort((a, b) => {
        const pa = a.slice(1).split(".").map(Number)
        const pb = b.slice(1).split(".").map(Number)
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
        }
        return 0
      })
      if (sem[0]) {
        cache[repo] = { tag: sem[0], at: Date.now() }
        return sem[0]
      }
    }
  } catch {}

  return null
}

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await worker(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return out
}

async function main() {
  const files = [
    ...walk(join(ROOT, ".github", "workflows")),
    ...walk(join(ROOT, ".github", "actions")),
  ]
  if (files.length === 0) {
    console.error(COLORS.red("✗ 没有找到 .github/workflows 或 .github/actions"))
    process.exit(1)
  }

  const refs = []
  for (const f of files) {
    const rel = f.slice(ROOT.length + 1).replace(/\\/g, "/")
    const lines = readFileSync(f, "utf8").replace(/\r\n/g, "\n").split("\n")
    lines.forEach((line, i) => {
      const m = line.match(/^\s*(?:-\s*)?uses:\s*['"]?([^'"\s#]+)['"]?/)
      if (!m) return
      const spec = m[1]
      if (spec.startsWith("./") || spec.startsWith("docker://")) return
      const at = spec.lastIndexOf("@")
      if (at < 0) return
      const path = spec.slice(0, at)
      const ref = spec.slice(at + 1)
      const [owner, repo] = path.split("/")
      if (!owner || !repo) return
      refs.push({ repo: `${owner}/${repo}`, ref, where: `${rel}:${i + 1}` })
    })
  }

  if (refs.length === 0) {
    console.log(COLORS.dim("没有找到任何 uses: 引用"))
    process.exit(0)
  }

  const byRepo = new Map()
  for (const r of refs) {
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, [])
    const list = byRepo.get(r.repo)
    const hit = list.find((x) => x.ref === r.ref)
    if (hit) hit.where.push(r.where)
    else list.push({ ref: r.ref, where: [r.where] })
  }

  function readCache() {
    if (NO_CACHE || OFFLINE) return {}
    try {
      const parsed = JSON.parse(readFileSync(CACHE_FILE, "utf8"))
      return parsed && typeof parsed === "object" && parsed.entries ? parsed.entries : {}
    } catch { return {} }
  }

  function writeCache(entries) {
    if (NO_CACHE || OFFLINE) return
    try {
      writeFileSync(CACHE_FILE, JSON.stringify({ at: Date.now(), entries }), "utf8")
    } catch {}
  }

  const cache = readCache()
  const repoEntries = [...byRepo.entries()].sort()
  const latestByRepo = new Map()
  const rateLimitedRepos = new Set()
  if (!OFFLINE) {
    // 并发查最新版 + 磁盘缓存（10 分钟 TTL），保持按 repo 排序的稳定输出
    const latests = await mapLimit(repoEntries.map(([repo]) => repo), CONCURRENCY, async (repo) => {
      const tag = await latestTag(repo, cache)
      if (tag === null) {
        // latestTag 内部已走 curlJsonSafe；这里单独再确认一次，把限流单独记下来
        const headers = ["-H", "Accept: application/vnd.github+json", "-H", "User-Agent: check-actions"]
        const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
        if (tok) headers.push("-H", `Authorization: Bearer ${tok}`)
        const probe = await curlJsonSafe(`https://api.github.com/repos/${repo}/tags?per_page=1`, headers)
        if (!probe.ok && probe.rateLimited) rateLimitedRepos.add(repo)
      }
      return tag
    })
    repoEntries.forEach(([repo], i) => latestByRepo.set(repo, latests[i]))
    writeCache(cache)
  }

  const rows = []
  for (const [repo, list] of repoEntries) {
    const latest = OFFLINE ? null : (latestByRepo.get(repo) ?? null)
    const rateLimited = rateLimitedRepos.has(repo)
    for (const { ref, where } of list) {
      rows.push({ repo, ref, latest, status: classifyAction({ ref, latest, offline: OFFLINE, rateLimited }), where })
    }
  }

  const behind = rows.filter((r) => r.status === "behind").length
  const unknown = rows.filter((r) => r.status === "unknown").length
  const ratelimited = rows.filter((r) => r.status === "ratelimited").length
  const ci = process.env.CI === "true"
  const exitCode = resolveExit({ behind, unknown, ratelimited, ci })

  if (AS_JSON) {
    console.log(JSON.stringify(rows, null, 2))
    process.exit(exitCode)
  }

  const repoColumnWidth = Math.max(...rows.map((r) => r.repo.length), 12)
  console.log()
  console.log(`${"action".padEnd(repoColumnWidth)}  ${"当前".padEnd(10)} ${"最新".padEnd(12)} 状态`)
  console.log("-".repeat(repoColumnWidth + 40))
  const mark = {
    ok: COLORS.green("ok"),
    behind: COLORS.red("落后"),
    float: COLORS.yellow("浮动引用"),
    unknown: COLORS.dim("查不到"),
    ratelimited: COLORS.dim("限流·无法判断"),
    pinned: COLORS.dim("已钉 SHA"),
    skip: COLORS.dim("未查"),
  }
  for (const r of rows) {
    console.log(`${r.repo.padEnd(repoColumnWidth)}  ${r.ref.padEnd(10)} ${(r.latest ?? "-").padEnd(12)} ${mark[r.status] ?? r.status}`)
  }

  const floats = rows.filter((r) => r.status === "float")

  if (floats.length) {
    console.log(COLORS.yellow(`\n! ${floats.length} 处引用不是 semver（main / master / 某个分支）—— 行为不可复现，建议换成 major tag（@v7）`))
    for (const f of floats) console.log(COLORS.dim(`    ${f.where}  ${f.repo}@${f.ref}`))
  }

  if (ratelimited) {
    console.log(COLORS.yellow(`\n! ${ratelimited} 个查不到最新版是因为 GitHub API 限流（403 rate limit）—— 是「没判断」，不是「没问题」。`))
    console.log(COLORS.dim(`   跑一遍：GITHUB_TOKEN=$(gh auth token) node scripts/check-actions.mjs`))
  }

  if (unknown) {
    console.log(COLORS.dim(`\n   ${unknown} 个查不到最新版（网络或限流）。不是「没问题」，是「没判断」。`))
    console.log(COLORS.dim(`   跑一遍：GITHUB_TOKEN=$(gh auth token) node scripts/check-actions.mjs`))
  }

  console.log()
  if (behind) {
    console.log(COLORS.red(`${behind} 个 action 落后：`))
    for (const b of rows.filter((r) => r.status === "behind")) {
      console.log(COLORS.red(`  ${b.repo}  ${b.ref} → ${b.latest}`))
      for (const w of b.where) console.log(COLORS.dim(`      ${w}`))
    }
    console.log(COLORS.dim("\n升版本时注意：major 升级要看上游的 breaking changes；升完跑一次完整 CI。"))
    console.log(COLORS.dim("本仓库的 release workflow 只在推 tag 时触发，PR 上测不到它 —— 发版前手工 dispatch 一次更稳。"))
    process.exit(exitCode)
  }

  if (ci && (unknown + ratelimited) > 0) {
    console.log(COLORS.red(`CI 模式下 ${unknown + ratelimited} 个引用无法判断（限流/查不到），判定为失败。`))
    process.exit(exitCode)
  }

  console.log(COLORS.green("所有 action 都在最新 major 上"))
  if (OFFLINE) console.log(COLORS.dim("（--offline：只列清单，没查最新版）"))
  console.log()
  process.exit(exitCode)
}

// 直接运行本脚本时才发起网络；被测试 import 时不触发，便于回归用例。
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
