#!/usr/bin/env node
/**
 * 探测官方桌面端「latest」的真实版本号，并与插件基线比对。
 *
 * **仅运维 / CI 用。运行时（插件跑在 magpie 里时）绝不许调用本脚本。**
 * 理由：官方 sidecar 只发数据面/推理面请求，不会去查自己的下载页；插件多发一条
 * `GET /api/download/client` 就是官方不可能产生的出站行为，等于自报「我不是官方客户端」。
 * 所以远端协商只在这里做，结果以「人工改基线」的方式进 `src/client-version.mjs`。
 *
 * 链路（2026-12-28 实测）：
 *     GET /api/download/client?edition=work&platform=windows&version=latest  -> 302
 *     COS 对象（PhanthyWork-windows-x64.exe）                                 -> Range 读 PE 头
 *     PE 节表找 .rsrc                                                         -> Range 读资源节
 *     资源目录 RT_VERSION(16) -> 语言 -> 数据项                                -> 版本资源
 *     版本资源扫 StringFileInfo.FileVersion，退化到 VS_FIXEDFILEINFO
 *
 * 用法：
 *     node scripts/probe-client-version.mjs            # 人读
 *     node scripts/probe-client-version.mjs --json     # 机器读（CI）
 *     node scripts/probe-client-version.mjs --url=<安装包直链>
 *
 * 退出码：0 = 与基线一致；1 = 漂移（该改基线了）或探测失败。
 */
import { BASE_CLIENT_VERSION, BASE_PROBED_AT, dataUserAgent, scanVersionResource } from "../src/client-version.mjs"
import { trustedUrlOf } from "../src/origin.mjs"

const DOWNLOAD_PATH = "/api/download/client?edition=work&platform=windows&version=latest"
const RESOURCE_LIMIT = 16 * 1024 * 1024
const HEAD_BYTES = 0x1000
const RT_VERSION = 16
const FIXED_FILE_INFO = Buffer.from("bd04effe", "hex")
const UA = dataUserAgent()

async function readRange(url, start, length) {
  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: { "user-agent": UA, accept: "*/*", range: `bytes=${start}-${start + length - 1}` },
  })
  if (res.status !== 200 && res.status !== 206) throw new Error(`Range 读取失败：HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

async function resolveInstallerUrl(path) {
  const url = trustedUrlOf(path).href
  const res = await fetch(url, { method: "GET", redirect: "manual", headers: { "user-agent": UA, accept: "*/*" } })
  const location = res.headers.get("location") ?? ""
  if (res.status >= 300 && res.status < 400 && location) {
    return { landing: url, status: res.status, installer: new URL(location, url).href }
  }
  if (res.ok) return { landing: url, status: res.status, installer: url }
  throw new Error(`下载页没给出安装包跳转：HTTP ${res.status}`)
}

function parseSections(head) {
  if (head.length < 0x40) throw new Error("读到的头部太短，不是 PE")
  if (head.subarray(0, 2).toString("latin1") !== "MZ") throw new Error("不是 PE 文件（缺 MZ）")
  const peOffset = head.readUInt32LE(0x3c)
  if (peOffset + 24 > head.length) throw new Error(`e_lfanew 越界：0x${peOffset.toString(16)}`)
  if (head.subarray(peOffset, peOffset + 4).toString("latin1") !== "PE\0\0") {
    throw new Error(`PE 签名不对：0x${peOffset.toString(16)}`)
  }
  const sectionCount = head.readUInt16LE(peOffset + 6)
  const optionalSize = head.readUInt16LE(peOffset + 20)
  const tableStart = peOffset + 24 + optionalSize
  const sections = []
  for (let i = 0; i < sectionCount; i += 1) {
    const off = tableStart + 40 * i
    if (off + 40 > head.length) throw new Error("节表越出已读取的头部，请调大 HEAD_BYTES")
    sections.push({
      name: head.subarray(off, off + 8).toString("latin1").replace(/\0+$/u, ""),
      vsize: head.readUInt32LE(off + 8),
      vaddr: head.readUInt32LE(off + 12),
      rsize: head.readUInt32LE(off + 16),
      rptr: head.readUInt32LE(off + 20),
    })
  }
  return sections
}

function findVersionResource(blob, rsrc) {
  const at = (rva) => rva - rsrc.vaddr
  const entriesOf = (dirRva) => {
    const base = at(dirRva)
    if (base < 0 || base + 16 > blob.length) throw new Error(`资源目录越界：rva=${dirRva}`)
    const named = blob.readUInt16LE(base + 12)
    const ids = blob.readUInt16LE(base + 14)
    const out = []
    for (let i = 0; i < named + ids; i += 1) {
      const off = base + 16 + 8 * i
      out.push({ name: blob.readUInt32LE(off), child: blob.readUInt32LE(off + 4) })
    }
    return out
  }
  let target = null
  for (const typeEntry of entriesOf(rsrc.vaddr)) {
    if (typeEntry.name & 0x80000000) continue
    if (typeEntry.name !== RT_VERSION) continue
    for (const nameEntry of entriesOf(rsrc.vaddr + (typeEntry.child & 0x7fffffff))) {
      for (const langEntry of entriesOf(rsrc.vaddr + (nameEntry.child & 0x7fffffff))) {
        if (langEntry.child & 0x80000000) continue
        const off = at(rsrc.vaddr + langEntry.child)
        target = { dataRva: blob.readUInt32LE(off), size: blob.readUInt32LE(off + 4) }
      }
    }
  }
  return target
}

/** VS_FIXEDFILEINFO：MS 与 LS 各两个 u16，拼成 a.b.c.d */
function versionFromFixedInfo(info) {
  const at = info.indexOf(FIXED_FILE_INFO)
  if (at < 0 || at + 16 > info.length) return ""
  const ms = info.readUInt32LE(at + 8)
  const ls = info.readUInt32LE(at + 12)
  return [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff].join(".")
}

/** 4 段 x.y.z.0 收成 3 段（官方 FileVersion 字符串本来就是 3 段） */
function trimBuild(four) {
  const parts = String(four).split(".")
  return parts.length === 4 && parts[3] === "0" ? parts.slice(0, 3).join(".") : String(four)
}

async function probe(installer) {
  const head = await readRange(installer, 0, HEAD_BYTES)
  const sections = parseSections(head)
  const rsrc = sections.find((s) => s.name === ".rsrc")
  if (!rsrc) throw new Error(`安装包没有 .rsrc 节（有：${sections.map((s) => s.name).join(" / ")}）`)
  const blob = await readRange(installer, rsrc.rptr, Math.min(rsrc.rsize, RESOURCE_LIMIT))
  const target = findVersionResource(blob, rsrc)
  if (!target) throw new Error("安装包里没有 RT_VERSION 资源")
  const start = target.dataRva - rsrc.vaddr
  const info = blob.subarray(start, start + target.size)
  const fromStrings = scanVersionResource(info)
  const fromFixed = trimBuild(versionFromFixedInfo(info))
  const version = fromStrings || fromFixed
  return { version, fromStrings, fromFixed, rsrcBytes: rsrc.rsize }
}

async function main() {
  const argv = process.argv.slice(2)
  const asJson = argv.includes("--json")
  const urlArg = argv.find((a) => a.startsWith("--url="))
  const resolved = urlArg
    ? { landing: urlArg.slice("--url=".length), status: 0, installer: urlArg.slice("--url=".length) }
    : await resolveInstallerUrl(DOWNLOAD_PATH)
  const probeResult = await probe(resolved.installer)
  const remote = probeResult.version
  const drift = remote !== BASE_CLIENT_VERSION
  const report = {
    landing: resolved.landing,
    landingStatus: resolved.status,
    installer: resolved.installer,
    fileVersionString: probeResult.fromStrings,
    fileVersionFixed: probeResult.fromFixed,
    remote,
    base: BASE_CLIENT_VERSION,
    baseProbedAt: BASE_PROBED_AT,
    drift,
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const lines = [
      `下载页      ${report.landing}（HTTP ${report.landingStatus || "-"}）`,
      `安装包      ${report.installer}`,
      `FileVersion ${report.fileVersionString || "(字符串表未命中)"}`,
      `固定信息    ${report.fileVersionFixed || "(未找到 VS_FIXEDFILEINFO)"}`,
      `远端实测    ${remote || "(探测失败)"}`,
      `插件基线    ${report.base}（探测于 ${report.baseProbedAt}）`,
      drift
        ? `结论        漂移：远端 ${remote} ≠ 基线 ${report.base}，请更新 src/client-version.mjs 的 BASE_CLIENT_VERSION 与 BASE_PROBED_AT`
        : `结论        一致：远端 ${remote} = 基线 ${report.base}`,
    ]
    process.stdout.write(`${lines.join("\n")}\n`)
  }
  if (!remote) throw new Error("没读到版本号")
  if (drift) process.exitCode = 1
}

main().catch((error) => {
  process.stderr.write(`探针失败：${String(error?.message ?? error)}\n`)
  process.exitCode = 1
})
