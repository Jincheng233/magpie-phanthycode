import test from "node:test"
import assert from "node:assert/strict"

const guard = await import("./network-guard.mjs")
const http = (await import("node:http")).default
const https = (await import("node:https")).default
const net = (await import("node:net")).default
const { request: namedHttpRequest, get: namedHttpGet } = await import("node:http")
const { connect: namedNetConnect } = await import("node:net")
const wrappedRequest = http.request

test("外部地址被拦截，并计入 blocked", () => {
  const before = guard.blockedCount()
  assert.throws(
    () => globalThis.fetch("https://code.phanthy.com/api/phanthy_code/models"),
    /测试禁止真实网络|测试环境禁止外部出站/,
  )
  assert.equal(guard.blockedCount(), before + 1)
  guard.resetBlocked()
})

test("回环地址放行（不计数）", async () => {
  const before = guard.blockedCount()
  const { createServer } = await import("node:http")
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  try {
    const res = await globalThis.fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(guard.blockedCount(), before, "回环不应计为出站")
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("插件在测试环境里不注入 fetch 也不会打到外部", async () => {
  const before = guard.blockedCount()
  const { PhanthyCodeAuthPlugin } = await import("../../index.mjs")
  const plugin = await PhanthyCodeAuthPlugin({}, {})
  const models = await plugin.provider.models({}, { auth: { type: "oauth", access: "fake", uid: "guard-test" } })
  assert.ok(Object.keys(models).length > 0, "降级成静态表，而不是空表")
  assert.equal(guard.blockedCount(), before, "插件路径上没有发生外部出站")
})

test("node:http(s) 的 request/get 阻断外部地址，放行回环", async () => {
  const before = guard.blockedCount()
  for (const mod of [http, https]) {
    assert.throws(() => mod.request("https://code.phanthy.com/api/x"), /测试禁止真实网络/)
    assert.throws(() => mod.get({ host: "code.phanthy.com", path: "/api/x" }), /测试禁止真实网络/)
  }
  assert.equal(guard.blockedCount(), before + 4)

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  try {
    const body = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
        let text = ""
        res.on("data", (chunk) => { text += chunk })
        res.on("end", () => resolve(text))
      })
      req.on("error", reject)
    })
    assert.equal(body, '{"ok":true}')
    assert.equal(guard.blockedCount(), before + 4, "回环不应计为出站")
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("具名导入的 request/get/connect 同样受守卫", () => {
  const before = guard.blockedCount()
  assert.equal(typeof namedHttpRequest, "function")
  assert.equal(typeof namedHttpGet, "function")
  assert.equal(typeof namedNetConnect, "function")
  assert.throws(() => namedHttpRequest("https://example.com/x"), /测试禁止真实网络/)
  assert.throws(() => namedHttpGet("https://example.com/x"), /测试禁止真实网络/)
  assert.throws(() => namedNetConnect({ host: "example.com", port: 443 }), /测试禁止真实网络/)
  assert.equal(guard.blockedCount(), before + 3)
})

test("node:net 的 connect/createConnection 阻断外部地址，放行回环", async () => {
  const before = guard.blockedCount()
  for (const fn of [net.connect, net.createConnection]) {
    assert.throws(() => fn({ host: "code.phanthy.com", port: 443 }), /测试禁止真实网络/)
    assert.throws(() => fn(443, "code.phanthy.com"), /测试禁止真实网络/)
  }
  assert.equal(guard.blockedCount(), before + 4)

  const server = net.createServer((socket) => socket.end("pong"))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  try {
    const data = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port })
      let text = ""
      socket.on("data", (chunk) => { text += chunk })
      socket.on("end", () => resolve(text))
      socket.on("error", reject)
    })
    assert.equal(data, "pong")
    assert.equal(guard.blockedCount(), before + 4)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("allowNetwork 恢复 fetch 与 http/https/net 原始导出", () => {
  guard.allowNetwork()
  assert.notEqual(http.request, wrappedRequest)
  assert.equal(http.request, guard.guarded.http.request)
  assert.equal(typeof globalThis.fetch, "function")
  // allowNetwork 之后具名导入的转发包装也不再拦截
  const socket = namedNetConnect({ host: "127.0.0.1", port: 1 })
  socket.on("error", () => {})
  socket.destroy()
  guard.resetBlocked()
})
