import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const REPO = join(import.meta.dirname, "..")

/**
 * release.yml 里 awk 抽取 CHANGELOG 某版本正文的 JS 等价实现（口径必须一致）：
 * 精确匹配 ^#{2,4}[ \t]+v?<ver>，且后继字符不能是版本字符（[0-9A-Za-z.+-]）。
 * 返回该节正文行（去掉空行）。
 */
function extractChangelogSection(text, ver) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n")
  const out = []
  let f = false
  for (const line of lines) {
    if (/^#{2,4}[ \t]+/.test(line)) {
      if (f) break
      const hdr = line.replace(/^#{2,4}[ \t]+v?/, "")
      const rest = hdr.slice(ver.length)
      if (hdr.slice(0, ver.length) === ver && (rest === "" || /^[0-9A-Za-z.+-]/.test(rest) === false)) {
        f = true
        continue
      }
    }
    if (f) out.push(line)
  }
  return out.filter((l) => l.trim() !== "")
}

test("精确匹配：## 1.0.10 不会被当成 1.0.1 的正文", () => {
  const md = [
    "## 1.0.1",
    "",
    "- 1.0.1 的内容",
    "",
    "## 1.0.10",
    "",
    "- 1.0.10 的内容",
    "",
  ].join("\n")
  const got = extractChangelogSection(md, "1.0.1")
  assert.deepEqual(got, ["- 1.0.1 的内容"])
})

test("允许 v 前缀、多空格、### 层级", () => {
  const md = [
    "### v2.0.0",
    "",
    "- v 前缀节",
    "",
    "##   2.0.0",
    "",
    "- 多空格节",
    "",
  ].join("\n")
  assert.deepEqual(extractChangelogSection(md, "2.0.0"), ["- v 前缀节"])
})

test("无对应版本节时返回空（release.yml 据此拒绝建空 Release）", () => {
  const md = "## 1.0.0\n\n- 旧内容\n"
  assert.deepEqual(extractChangelogSection(md, "9.9.9"), [])
})

test("release.yml 的 awk 已改为精确匹配，不再用前缀 substr 匹配", () => {
  const yml = readFileSync(join(REPO, ".github", "workflows", "release.yml"), "utf8")
  // 旧写法：substr($0, 4, length(ver)) == ver —— 前缀匹配，必须已移除
  assert.equal(yml.includes("substr($0, 4, length(ver))"), false)
  // 新写法：逐字符比对 + 后继字符边界
  assert.match(yml, /substr\(hdr, 1, n\) == ver/)
  assert.match(yml, /substr\(rest, 1, 1\) !~ \/\[0-9A-Za-z\.\+\-\]\//)
})

test("check-maintenance 的 changelogVersions 与 release.yml 口径一致（v 前缀/##·###）", () => {
  const src = readFileSync(join(REPO, "scripts", "check-maintenance.mjs"), "utf8")
  assert.ok(
    src.includes("^#{2,4}[ \\t]+v?(\\d+\\.\\d+\\.\\d+)(?![0-9A-Za-z.+-])"),
    "changelogVersions 应使用与 release.yml 一致的精确标题正则",
  )
})
