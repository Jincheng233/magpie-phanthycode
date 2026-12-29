import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  analyzeRowClaims,
  slugHeading,
  headingAnchors,
  findDeadLinks,
} from "../scripts/check-docs.mjs"

function fixtureDir() {
  const dir = mkdtempSync(join(tmpdir(), "check-docs-"))
  return dir
}

test("跨 ### 子标题累加表内行数，命中「22 条」这类标题", () => {
  const lines = [
    "## 一、映射（3 条）",
    "",
    "### 1. A",
    "",
    "| # | x |",
    "|---|---|",
    "| 1 | a |",
    "| 2 | b |",
    "",
    "### 2. B",
    "",
    "| # | x |",
    "|---|---|",
    "| 3 | c |",
    "",
    "## 二、别的",
    "",
  ]
  // 3 条 = 2 + 1，跨 ### 累加；不跨 ### 会只算到 2 行而误报
  assert.deepEqual(analyzeRowClaims(lines), [])
})

test("跨 ### 行数不符时报出具体行号与差值", () => {
  const lines = [
    "## 一、映射（5 条）",
    "",
    "### 1. A",
    "",
    "| # | x |",
    "|---|---|",
    "| 1 | a |",
    "",
    "### 2. B",
    "",
    "| # | x |",
    "|---|---|",
    "| 2 | b |",
    "",
  ]
  const bad = analyzeRowClaims(lines)
  assert.equal(bad.length, 1)
  assert.equal(bad[0].line, 1)
  assert.equal(bad[0].claimed, 5)
  assert.equal(bad[0].rows, 2)
})

test("同级 ## 标题处收尾，不越过进入下一节", () => {
  const lines = [
    "## 一、映射（1 条）",
    "",
    "| # | x |",
    "|---|---|",
    "| 1 | a |",
    "",
    "## 二、别的（1 条）",
    "",
    "| # | x |",
    "|---|---|",
    "| 2 | b |",
    "",
  ]
  // 每节各 1 条，都对，不应误报
  assert.deepEqual(analyzeRowClaims(lines), [])
})

test("slugHeading / headingAnchors 生成 GitHub 风格锚点", () => {
  assert.equal(slugHeading("Quick Start"), "quick-start")
  assert.equal(slugHeading("登录（api）"), "登录api")
  const anchors = headingAnchors("# Hello World\n## Second Item\n")
  assert.ok(anchors.has("hello-world"))
  assert.ok(anchors.has("second-item"))
})

test("findDeadLinks：无扩展名链接与锚点都会被检查", () => {
  const dir = fixtureDir()
  try {
    const text = "[x](./LICENSE)\n[y](./MISSING)\n[z](./A.md#nope)\n[ok](./A.md#head)\n"
    writeFileSync(join(dir, "A.md"), `# Head\n\n${text}`)
    writeFileSync(join(dir, "LICENSE"), "mit\n")
    const dead = findDeadLinks(text, {
      file: "A.md",
      baseDir: dir,
      root: dir,
      selfPath: join(dir, "A.md"),
      exists: (p) => existsSync(p),
      read: (p) => readFileSync(p, "utf8"),
    })
    // MISSING 文件不存在 + #nope 锚点不存在，两条死链；LICENSE 与 #head 通过
    assert.equal(dead.length, 2)
    assert.ok(dead.some((d) => d.includes("MISSING")))
    assert.ok(dead.some((d) => d.includes("#nope")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
