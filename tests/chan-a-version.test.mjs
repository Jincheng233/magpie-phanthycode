import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  BASE_CLIENT_VERSION,
  BASE_PROBED_AT,
  CLIENT_VERSION_ENV,
  DISABLE_LOCAL_PROBE_ENV,
  clientInstallCandidates,
  dataUserAgent,
  normalizeVersion,
  readPeClientVersion,
  readPlistClientVersion,
  resetLocalVersionCache,
  resolveClientVersion,
  scanVersionResource,
} from "../src/client-version.mjs"
import {
  OFFICIAL_APP_VERSION,
  OFFICIAL_APP_VERSION_SOURCE,
  OFFICIAL_BASE_VERSION,
  OFFICIAL_DATA_UA,
  OFFICIAL_INFERENCE_UA,
  OFFICIAL_UA,
  baseHeaders,
  currentClientVersion,
  defaultDeviceHeader,
  deviceIpCandidates,
  inferenceHeaders,
  officialDeviceHeader,
  resetDeviceHeaderCache,
} from "../src/http.mjs"

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test("基线版本是探测出来的真值，且能通过形状校验", () => {
  assert.match(BASE_CLIENT_VERSION, /^\d+\.\d+\.\d+$/)
  assert.equal(normalizeVersion(BASE_CLIENT_VERSION), BASE_CLIENT_VERSION)
  assert.match(BASE_PROBED_AT, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(OFFICIAL_BASE_VERSION, BASE_CLIENT_VERSION)
})

test("normalizeVersion：接受官方形状，拒绝占位与畸形值", () => {
  assert.equal(normalizeVersion("2.56.3"), "2.56.3")
  assert.equal(normalizeVersion("  v2.56.3 "), "2.56.3")
  assert.equal(normalizeVersion("2.56"), "2.56")
  assert.equal(normalizeVersion("2.56.3-beta.1"), "2.56.3-beta.1")
  for (const bad of ["", "   ", "abc", "0.0.0", "2.56.3.4.5", "2..3", "2.5x6.3", "-1.2.3", null, undefined, 42]) {
    assert.equal(normalizeVersion(bad), "", `应拒绝：${String(bad)}`)
  }
})

/** 拼一个最小的 VS_VERSIONINFO 字符串块：wLength wValueLength wType szKey(UTF-16LE\0) 补齐 Value */
function versionBlock(key, value) {
  const keyBuf = Buffer.from(`${key}\0`, "utf16le")
  const valueBuf = Buffer.from(`${value}\0`, "utf16le")
  const head = Buffer.alloc(6)
  const unpadded = 6 + keyBuf.length
  const pad = Buffer.alloc((4 - (unpadded % 4)) % 4)
  const total = unpadded + pad.length + valueBuf.length
  head.writeUInt16LE(total, 0)
  head.writeUInt16LE(value.length + 1, 2) // wValueLength 以字符计，含结尾 NUL
  head.writeUInt16LE(1, 4) // wType = text
  return Buffer.concat([head, keyBuf, pad, valueBuf])
}

test("scanVersionResource：按 FileVersion → ProductVersion 取值，坏值丢弃", () => {
  assert.equal(scanVersionResource(versionBlock("FileVersion", "2.56.3")), "2.56.3")
  const onlyProduct = Buffer.concat([versionBlock("ProductVersion", "2.56.3"), Buffer.alloc(64)])
  assert.equal(scanVersionResource(onlyProduct), "2.56.3")
  // 占位资源 0.0.0 不能当版本发出去，回落到 ProductVersion
  const placeholder = Buffer.concat([versionBlock("FileVersion", "0.0.0"), versionBlock("ProductVersion", "2.56.3")])
  assert.equal(scanVersionResource(placeholder), "2.56.3")
  assert.equal(scanVersionResource(Buffer.from("not a version resource")), "")
  assert.equal(scanVersionResource(null), "")
})

test("readPeClientVersion：非 PE 文件与非 .rsrc 一律返回空，不抛错", () => {
  const dir = tmp("phanthy-pe-")
  try {
    const junk = path.join(dir, "junk.exe")
    fs.writeFileSync(junk, Buffer.alloc(2048, 0x41))
    assert.equal(readPeClientVersion(junk), "")
    assert.equal(readPeClientVersion(path.join(dir, "missing.exe")), "")
    // 只有 MZ 头、没有 PE 签名
    const mz = path.join(dir, "mz.exe")
    const buf = Buffer.alloc(2048)
    buf.writeUInt16LE(0x5a4d, 0)
    buf.writeUInt32LE(0x80, 0x3c)
    fs.writeFileSync(mz, buf)
    assert.equal(readPeClientVersion(mz), "")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("readPlistClientVersion：读 CFBundleShortVersionString", () => {
  const dir = tmp("phanthy-plist-")
  try {
    const plist = path.join(dir, "Info.plist")
    fs.writeFileSync(plist, "<plist><dict><key>CFBundleShortVersionString</key><string>2.56.3</string></dict></plist>")
    assert.equal(readPlistClientVersion(plist), "2.56.3")
    fs.writeFileSync(plist, "<plist><dict><key>CFBundleShortVersionString</key><string>0.0.0</string></dict></plist>")
    assert.equal(readPlistClientVersion(plist), "")
    assert.equal(readPlistClientVersion(path.join(dir, "nope.plist")), "")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("clientInstallCandidates：Windows 覆盖 PhanthyWork 与旧名 PhanthyCode，macOS 走 Info.plist", () => {
  const win = clientInstallCandidates(
    { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\PF86" },
    "win32",
  )
  assert.ok(win.some((one) => one.endsWith(path.join("Programs", "PhanthyWork", "PhanthyWork.exe"))))
  assert.ok(win.some((one) => one.endsWith(path.join("Programs", "PhanthyCode", "PhanthyCode.exe"))), "旧版安装目录仍要认")
  assert.deepEqual(new Set(win).size, win.length, "候选不能重复")
  const mac = clientInstallCandidates({}, "darwin")
  assert.ok(mac.some((one) => one.endsWith(path.join("PhanthyWork.app", "Contents", "Info.plist"))))
  assert.deepEqual(clientInstallCandidates({}, "linux"), [])
})

test("resolveClientVersion：env 覆盖 → 本机探测 → 基线，三级优先级", () => {
  resetLocalVersionCache()
  const fromEnv = resolveClientVersion({ env: { [CLIENT_VERSION_ENV]: "9.8.7" }, platform: "linux" })
  assert.deepEqual(fromEnv, { version: "9.8.7", source: "env" })

  // 非法 env 值不算覆盖，继续往下走（本机没客户端 → 基线）
  resetLocalVersionCache()
  const badEnv = resolveClientVersion({
    env: { [CLIENT_VERSION_ENV]: "not-a-version", [DISABLE_LOCAL_PROBE_ENV]: "1" },
    platform: "linux",
  })
  assert.deepEqual(badEnv, { version: BASE_CLIENT_VERSION, source: "base" })

  resetLocalVersionCache()
  const disabled = resolveClientVersion({ env: { [DISABLE_LOCAL_PROBE_ENV]: "1" }, platform: "win32" })
  assert.deepEqual(disabled, { version: BASE_CLIENT_VERSION, source: "base" })
  resetLocalVersionCache()
})

test("dataUserAgent：缺参或坏值一律回落基线，不会拼出畸形 UA", () => {
  assert.equal(dataUserAgent(), `phanthy-code-cli/${BASE_CLIENT_VERSION}`)
  assert.equal(dataUserAgent("2.56.3"), "phanthy-code-cli/2.56.3")
  assert.equal(dataUserAgent("garbage"), `phanthy-code-cli/${BASE_CLIENT_VERSION}`)
  assert.equal(dataUserAgent(""), `phanthy-code-cli/${BASE_CLIENT_VERSION}`)
})

test("http.mjs 的版本同源：数据面 UA 与推理面版本头用 OFFICIAL_APP_VERSION，设备头 cliVersion 固定 Claude CLI 2.1.92", () => {
  assert.equal(OFFICIAL_UA, OFFICIAL_DATA_UA)
  assert.equal(OFFICIAL_UA, `phanthy-code-cli/${OFFICIAL_APP_VERSION}`)
  assert.equal(currentClientVersion(), OFFICIAL_APP_VERSION)
  assert.ok(["env", "local", "base"].includes(OFFICIAL_APP_VERSION_SOURCE))
  if (OFFICIAL_APP_VERSION_SOURCE === "base") assert.equal(OFFICIAL_APP_VERSION, BASE_CLIENT_VERSION)

  const headers = baseHeaders()
  assert.equal(headers["user-agent"], OFFICIAL_UA)
  assert.equal(headers["x-phanthy-client-version"], undefined, "数据面 4 头口径不带版本头")
  assert.equal(headers["x-phanthy-cli-device"], undefined, "数据面 4 头口径不带设备头")

  const inference = inferenceHeaders()
  assert.equal(inference["user-agent"], OFFICIAL_INFERENCE_UA)
  assert.equal(inference["x-phanthy-client-version"], OFFICIAL_APP_VERSION)
  assert.equal(inference.accept, "application/json")

  const device = JSON.parse(Buffer.from(officialDeviceHeader(), "base64url").toString("utf8"))
  assert.equal(device.cliVersion, "2.1.92", "设备头里的 cliVersion 是 Claude CLI 版本，不是桌面端版本")
  assert.notEqual(device.cliVersion, OFFICIAL_APP_VERSION)
  assert.equal(device.version, 1)
  // 推理面是另一条版本线，不能与数据面混用
  assert.notEqual(OFFICIAL_INFERENCE_UA, OFFICIAL_UA)
  assert.equal(OFFICIAL_INFERENCE_UA, "claude-cli/2.1.92 (external, cli)")
})

test("baseHeaders 只发官方数据面那 4 个头，且不带任何浏览器指纹", () => {
  const headers = baseHeaders({ accept: "text/html" })
  assert.deepEqual(Object.keys(headers).sort(), [
    "accept",
    "user-agent",
    "x-app",
    "x-phanthy-client-source",
  ])
  assert.equal(headers.accept, "text/html", "extra 必须能覆盖默认值")
  assert.equal(headers["x-phanthy-client-version"], undefined)
  assert.equal(headers["x-phanthy-cli-device"], undefined)
  for (const key of Object.keys(headers)) {
    assert.ok(!/^sec-|^sec-ch-|accept-language|accept-encoding/.test(key), `不该发浏览器头：${key}`)
  }
})

test("deviceIpCandidates：官方 Or4() 不过滤 IP，IPv4 形状校验 + 去重后按网卡顺序取前 256", () => {
  const interfaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [
      { address: "203.0.113.20", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
    ],
    wifi: [
      { address: "198.51.100.8", family: 4, internal: false },
      { address: "169.254.3.4", family: "IPv4", internal: false },
    ],
    docker: [
      { address: "203.0.113.17", family: "IPv4", internal: false },
      { address: "203.0.113.20", family: "IPv4", internal: false },
      { address: "0.0.0.0", family: "IPv4", internal: false },
      { address: "8.8.8.8", family: "IPv4", internal: false },
      { address: "9.9.9.9", family: "IPv4", internal: false },
    ],
  }
  const expected = ["127.0.0.1", "203.0.113.20", "198.51.100.8", "169.254.3.4", "203.0.113.17", "0.0.0.0", "8.8.8.8", "9.9.9.9"]
  assert.deepEqual(deviceIpCandidates(interfaces), expected)

  const many = { eth0: Array.from({ length: 300 }, (_, i) => ({ family: "IPv4", address: `203.0.${Math.floor(i / 250)}.${i % 250}` })) }
  assert.equal(deviceIpCandidates(many).length, 256, "上限对齐官方 Or4() 的 256 个候选")
  assert.deepEqual(
    deviceIpCandidates({ eth0: [{ family: "IPv4", address: "999.1.2.3" }, { family: "IPv4", address: "not-an-ip" }] }),
    [],
    "非法 IPv4 字符串必须排除，合法 IP（含回环/APIPA/internal）一律保留",
  )
  assert.deepEqual(deviceIpCandidates({}), [])
  assert.deepEqual(deviceIpCandidates(null), [])
})

test("defaultDeviceHeader：60 秒内复用，过期后按新网卡重算", () => {
  const real = os.networkInterfaces
  const at = (list) => () => list
  try {
    resetDeviceHeaderCache()
    os.networkInterfaces = at({ eth0: [{ address: "203.0.113.2", family: "IPv4", internal: false }] })
    const first = defaultDeviceHeader({ now: () => 1_000_000 })
    assert.deepEqual(JSON.parse(Buffer.from(first, "base64url").toString("utf8")).ipCandidates, ["203.0.113.2"])

    os.networkInterfaces = at({ eth0: [{ address: "198.51.100.9", family: "IPv4", internal: false }] })
    assert.equal(defaultDeviceHeader({ now: () => 1_030_000 }), first, "TTL 内必须复用同一个头")

    const refreshed = defaultDeviceHeader({ now: () => 1_061_000 })
    assert.notEqual(refreshed, first, "超过 60 秒必须重算，避免报的 IP 与实际出口长期不符")
    assert.deepEqual(JSON.parse(Buffer.from(refreshed, "base64url").toString("utf8")).ipCandidates, ["198.51.100.9"])
  } finally {
    os.networkInterfaces = real
    resetDeviceHeaderCache()
  }
})
