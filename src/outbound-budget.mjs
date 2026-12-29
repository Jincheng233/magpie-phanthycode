/**
 * 后台出站预算（2026-12-29 新增）。
 *
 * 官方桌面端只在用户操作与固定心跳时打账号面；插件的 warmDevice / usage 活动行 /
 * 邀请码采集都属于后台自发请求。给每账号加滑动窗口预算，避免长跑时
 * 累积出「真人不会有的后台请求节奏」。只约束后台任务，不约束用户主动对话。
 */

export const DEFAULT_WINDOW_MS = 5 * 60_000
export const DEFAULT_MAX_CALLS = 12

export function createOutboundBudget({ windowMs = DEFAULT_WINDOW_MS, maxCalls = DEFAULT_MAX_CALLS, now = Date.now } = {}) {
  const hits = new Map()
  let lastSweep = Number(now())
  let lastClock = Number(now())

  /**
   * 时钟回拨钳制：系统时间回拨时 clock() 可能返回比已记录时间戳更小的值，
   * 若不钳制，未来时间戳永不过期、预算永不释放。这里把当前时间钳到「不早于上次」，
   * 保证滑动窗口单调推进。
   */
  function clampClock(current) {
    if (current < lastClock) return lastClock
    lastClock = current
    return current
  }

  function sweep(current) {
    if (current - lastSweep < windowMs) return
    for (const [key, times] of hits) {
      const kept = times.filter((at) => current - at < windowMs)
      if (kept.length) hits.set(key, kept)
      else hits.delete(key)
    }
    lastSweep = current
  }

  // 目标 key 的真实滑动窗口裁剪：即使全周期 sweep 尚未到期，也不能拿过期条目占额度。
  function prune(key, current) {
    const times = hits.get(key)
    if (!times) return []
    const kept = times.filter((at) => current - at < windowMs)
    if (kept.length) hits.set(key, kept)
    else hits.delete(key)
    return kept
  }

  return {
    /** 允许一次后台出站则返回 true；超预算返回 false（调用方跳过本次即可） */
    allow(key, { now: clock = now, limit = maxCalls } = {}) {
      const current = clampClock(Number(clock()))
      sweep(current)
      const k = String(key ?? "")
      const times = prune(k, current)
      if (times.length >= limit) return false
      times.push(current)
      hits.set(k, times)
      return true
    },
    remaining(key, { now: clock = now, limit = maxCalls } = {}) {
      const current = clampClock(Number(clock()))
      sweep(current)
      return Math.max(0, limit - prune(String(key ?? ""), current).length)
    },
    clear(key) {
      hits.delete(String(key ?? ""))
    },
    get size() {
      return hits.size
    },
  }
}
