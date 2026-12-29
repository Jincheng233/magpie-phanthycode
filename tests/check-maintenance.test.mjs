import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO = join(import.meta.dirname, "..")
const SCRIPT = join(REPO, "scripts", "check-maintenance.mjs")

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "check-maint-"))
  git(dir, ["init", "-q"])
  git(dir, ["config", "user.email", "test@example.com"])
  git(dir, ["config", "user.name", "tester"])
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }, null, 2))
  writeFileSync(join(dir, "CHANGELOG.md"), "## 1.0.0\n\n- 首发\n")
  writeFileSync(join(dir, "index.mjs"), "export const a = 1\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "init"])
  git(dir, ["tag", "v1.0.0"])
  return dir
}

test("中文路径改动被计入（core.quotepath=false），不再漏计", () => {
  const dir = fixtureRepo()
  try {
    // 改一个中文文件名的代码文件；默认 quotepath 会输出 "\344...mjs"，
    // 末尾带引号导致 /\.(mjs|...)$/ 匹配不到而被漏计。
    writeFileSync(join(dir, "中文文件.mjs"), "export const z = 1\n")
    const r = spawnSync(process.execPath, [SCRIPT, dir, "--offline"], { encoding: "utf8" })
    const out = r.stdout ?? ""
    assert.match(out, /改了 1 个代码文件/, "中文路径改动应被计入 changedSince")
    assert.equal(out.includes("\\344"), false, "不应出现被转义的中文路径")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("无代码改动时走「没有代码改动」分支", () => {
  const dir = fixtureRepo()
  try {
    const r = spawnSync(process.execPath, [SCRIPT, dir, "--offline"], { encoding: "utf8" })
    const out = r.stdout ?? ""
    assert.match(out, /自上次 tag 以来没有代码改动/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("check-maintenance 源码在 status --porcelain 上加了 core.quotepath=false", () => {
  const src = readFileSync(SCRIPT, "utf8")
  assert.match(src, /-c",\s*"core\.quotepath=false",\s*"status",\s*"--porcelain"/)
})
