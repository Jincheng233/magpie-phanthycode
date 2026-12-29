/**
 * 有界响应体读取（错误路径与信封读取共用的确定上界）。
 * 从 http.mjs 拆出以消除 api.mjs / status.mjs ↔ http.mjs 的循环依赖；
 * http.mjs 仍原样导出 readPrefix，保持向后兼容。
 */

export const MAX_BODY_PREFIX_BYTES = 64 * 1024

export async function readPrefix(res, limit = MAX_BODY_PREFIX_BYTES, { idleMs = 2000 } = {}) {
  const max = Number(limit)
  if (!res?.body || !Number.isFinite(max) || max <= 0) return ""
  let reader
  try {
    reader = res.body.getReader()
  } catch {
    return ""
  }
  const chunks = []
  let total = 0
  let timer = null
  const wait = Math.max(1, Number(idleMs) || 2000)
  // 空闲看门狗：每轮 read 与一个 idle Promise 竞争，只有真实 chunk 到达才进入下一轮（=续期）。
  // 首字节后 idle 不能让 403 换票探测（或整个推理请求）永久挂死。
  const idle = () => new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), wait)
    if (timer && typeof timer.unref === "function") timer.unref()
  })
  try {
    while (total < max) {
      const raced = await Promise.race([
        reader.read().then((r) => ({ r })),
        idle().then(() => ({ idle: true })),
      ])
      if (timer) { clearTimeout(timer); timer = null }
      if (raced.idle) break
      const { done, value } = raced.r
      if (done) break
      const buf = Buffer.from(value)
      const take = Math.min(buf.length, max - total)
      if (take > 0) chunks.push(buf.subarray(0, take))
      total += take
      if (take < buf.length) break
    }
  } catch {
  } finally {
    if (timer) clearTimeout(timer)
    try {
      void reader.cancel().catch(() => {})
    } catch {}
  }
  return Buffer.concat(chunks).toString("utf8")
}
