import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CLIENT_EXE_ENV,
  CLIENT_INSTALL_DIR_ENV,
  SIDECAR_PATH_ENV,
  SIDECAR_SCAN_WINDOW_BYTES,
  clientInstallCandidates,
  readLocalSdkConstants,
  resetLocalVersionCache,
  resetSdkConstantsCache,
  resolveClientVersion,
  resolveSdkConstants,
  scanSidecarConstants,
  sidecarCandidates,
} from "../src/client-version.mjs"

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

/** 与 chan-a-version.test.mjs 同构的最小 VS_VERSIONINFO 字符串块 */
function versionBlock(key, value) {
  const keyBuf = Buffer.from(`${key}\0`, "utf16le")
  const valueBuf = Buffer.from(`${value}\0`, "utf16le")
  const head = Buffer.alloc(6)
  const unpadded = 6 + keyBuf.length
  const pad = Buffer.alloc((4 - (unpadded % 4)) % 4)
  head.writeUInt16LE(unpadded + pad.length + valueBuf.length, 0)
  head.writeUInt16LE(value.length + 1, 2)
  head.writeUInt16LE(1, 4)
  return Buffer.concat([head, keyBuf, pad, valueBuf])
}

/** 最小 PE：DOS + PE + 一个指向 FileVersion 资源的 .rsrc 节 */
function fakePe(version) {
  const rsrc = versionBlock("FileVersion", version)
  const head = Buffer.alloc(1024)
  head.writeUInt16LE(0x5a4d, 0)
  head.writeUInt32LE(0x80, 0x3c)
  head.writeUInt32LE(0x00004550, 0x80)
  head.writeUInt16LE(1, 0x80 + 6)
  head.writeUInt16LE(0xf0, 0x80 + 20)
  const entry = 0x80 + 24 + 0xf0
  head.write(".rsrc\0\0\0", entry, "latin1")
  head.writeUInt32LE(rsrc.length, entry + 16)
  head.writeUInt32LE(head.length, entry + 20)
  return Buffer.concat([head, rsrc])
}

function writeAt(buf, offset, text) {
  Buffer.from(text, "latin1").copy(buf, offset)
}

test("SDK 扫描窗口覆盖真实常量所在的 ~100MB 偏移", () => {
  assert.ok(SIDECAR_SCAN_WINDOW_BYTES >= 128 * 1024 * 1024)
  assert.ok(SIDECAR_SCAN_WINDOW_BYTES <= 256 * 1024 * 1024)
})

test("scanSidecarConstants：识别真实打包模板串与下载 URL，不被 server_time / 占位版本带偏", () => {
  const realBundle = [
    'var qU="0.80.0";',
    'var KQ="2.1.92";',
    '"nodejs.org/download/release/v24.3.0/node-v24.3.0.tar.gz"',
    '"v1.0.0" "v1.0.0" "v1.0.0" "v1.0.0" "v1.0.0"',
    'return`claude-cli/${KQ} (${process.env.USER_TYPE}, ${process.env.CLAUDE_CODE_ENTRYPOINT??"cli"}${i})`',
    ',_L="0.2.23","User-Agent":`phanthy-codeo/${_L}`',
  ].join("\n")
  assert.ok(!realBundle.includes("server_time"), "夹具不得依赖 server_time 伪特征")
  assert.deepEqual(scanSidecarConstants(Buffer.from(realBundle, "latin1")), {
    sdkVersion: "0.80.0",
    runtimeVersion: "v24.3.0",
    claudeCliVersion: "2.1.92",
    inferenceUa: "claude-cli/2.1.92 (external, cli)",
    codeoUa: "phanthy-codeo/0.2.23",
  })
  assert.deepEqual(scanSidecarConstants('qU="bad" KQ="" _L="(" "v1.0.0" nodejs.org/download/release/v99.0.0/'), {})
})

test("分块跨边界读取：64KB 边界被切开的常量与 >4MB 偏移的模板都能解析", () => {
  const dir = tmp("phanthy-chunk-")
  try {
    const file = path.join(dir, "claude-sidecar.exe")
    const size = 5 * 1024 * 1024
    const buf = Buffer.alloc(size, 0x20)

    // 1) qU 字面量恰好跨 64KB 边界（chunk 0 尾部 / chunk 1 头部）
    writeAt(buf, 64 * 1024 - 3, 'qU="0.80.0"')
    // 2) KQ 与 CLI UA 模板跨下一个 64KB 边界（相距 <512B 重叠区）
    writeAt(buf, 128 * 1024 - 12, 'var KQ="2.1.92";')
    writeAt(buf, 128 * 1024 + 6, '`claude-cli/${KQ} (${process.env.USER_TYPE}, ${process.env.CLAUDE_CODE_ENTRYPOINT??"cli"})`')
    // 3) runtime 下载 URL 在 ~2MB 处，并放若干 "v1.0.0" 诱饵
    writeAt(buf, 2 * 1024 * 1024, '"nodejs.org/download/release/v24.3.0/node-v24.3.0.tar.gz"')
    for (let i = 0; i < 8; i += 1) writeAt(buf, 2 * 1024 * 1024 + 100 + i * 12, '"v1.0.0"')
    // 4) codeo 的 _L 与模板放在 >4MB 处（旧 4MB 窗口必漏）
    writeAt(buf, 4 * 1024 * 1024 + 1024, '_L="0.2.23"')
    writeAt(buf, 4 * 1024 * 1024 + 2048, '`phanthy-codeo/${_L}`')
    fs.writeFileSync(file, buf)

    resetSdkConstantsCache()
    const env = { [SIDECAR_PATH_ENV]: file }
    const local = readLocalSdkConstants({ env, now: () => 1_000_000 })
    assert.deepEqual(local, {
      sdkVersion: "0.80.0",
      runtimeVersion: "v24.3.0",
      claudeCliVersion: "2.1.92",
      inferenceUa: "claude-cli/2.1.92 (external, cli)",
      codeoUa: "phanthy-codeo/0.2.23",
    })
    const resolved = resolveSdkConstants({ env, now: () => 1_000_000 })
    assert.equal(resolved.source, "local")
    assert.deepEqual(resolved.sources, {
      sdkVersion: "local",
      runtimeVersion: "local",
      claudeCliVersion: "local",
      inferenceUa: "local",
      codeoUa: "local",
    })
    assert.equal(resolved.inferenceUa, "claude-cli/2.1.92 (external, cli)")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    resetSdkConstantsCache()
  }
})

test("env 覆盖路径：PHANTHY_CLIENT_INSTALL_DIR / PHANTHY_CLIENT_EXE 能定位 PE 且纳入缓存键", () => {
  const dir = tmp("phanthy-env-")
  try {
    const exeA = path.join(dir, "PhanthyWork.exe")
    const exeB = path.join(dir, "custom", "Other.exe")
    fs.mkdirSync(path.dirname(exeB), { recursive: true })
    fs.writeFileSync(exeA, fakePe("9.8.7"))
    fs.writeFileSync(exeB, fakePe("9.7.6"))

    const candidates = clientInstallCandidates(
      { [CLIENT_INSTALL_DIR_ENV]: dir, [CLIENT_EXE_ENV]: exeB },
      "win32",
    )
    assert.equal(candidates[0], exeB)
    assert.ok(candidates.includes(exeA), "install dir 下的 PhanthyWork.exe 也要入候选")

    resetLocalVersionCache()
    const t0 = 1_000_000
    const fromDir = resolveClientVersion({
      env: { [CLIENT_INSTALL_DIR_ENV]: dir },
      platform: "win32",
      now: () => t0,
    })
    assert.deepEqual(fromDir, { version: "9.8.7", source: "local" }, "只换 env 不手动清缓存也必须重新探测")

    const fromExe = resolveClientVersion({
      env: { [CLIENT_EXE_ENV]: exeB },
      platform: "win32",
      now: () => t0,
    })
    assert.deepEqual(fromExe, { version: "9.7.6", source: "local" })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    resetLocalVersionCache()
  }
})

const LOCAL_ROOT = "D:\\PhanthyWork"
const LOCAL_CLIENT = path.join(LOCAL_ROOT, "PhanthyWork.exe")
const LOCAL_SIDECAR = path.join(LOCAL_ROOT, "claude-sidecar.exe")
const LOCAL_CODEX = path.join(LOCAL_ROOT, "phanthy-codeo.exe")
const hasLocalBinaries = [LOCAL_CLIENT, LOCAL_SIDECAR, LOCAL_CODEX].every((file) => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
})

test("本机真实 PE / 二进制只读断言：版本与 SDK 常量全部来自 local", { skip: !hasLocalBinaries }, () => {
  resetLocalVersionCache()
  resetSdkConstantsCache()
  try {
    assert.deepEqual(resolveClientVersion(), { version: "2.56.3", source: "local" })
    assert.ok(clientInstallCandidates().includes(LOCAL_CLIENT))
    const sidecars = sidecarCandidates()
    assert.ok(sidecars.includes(LOCAL_SIDECAR))
    assert.ok(sidecars.includes(LOCAL_CODEX))

    const sdk = resolveSdkConstants()
    assert.equal(sdk.sdkVersion, "0.80.0")
    assert.equal(sdk.runtimeVersion, "v24.3.0")
    assert.equal(sdk.claudeCliVersion, "2.1.92")
    assert.equal(sdk.inferenceUa, "claude-cli/2.1.92 (external, cli)")
    assert.equal(sdk.codeoUa, "phanthy-codeo/0.2.23")
    assert.equal(sdk.source, "local")
    assert.deepEqual(sdk.sources, {
      sdkVersion: "local",
      runtimeVersion: "local",
      claudeCliVersion: "local",
      inferenceUa: "local",
      codeoUa: "local",
    })
  } finally {
    resetLocalVersionCache()
    resetSdkConstantsCache()
  }
})
