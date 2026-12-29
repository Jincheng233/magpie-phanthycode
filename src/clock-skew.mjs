/**
 * 服务端给出的时钟偏移（官方 `clockSkewMs`），钳制在 ±5 分钟内，
 * 防止异常值把证明时间戳带偏。api.mjs / production-auth.mjs / phanthy-api.mjs 共享同一口径。
 */
export function clockSkewMsOf({ payload, time } = {}) {
  for (const raw of [
    payload?.clock_skew_ms,
    payload?.clockSkewMs,
    time?.clock_skew_ms,
    time?.clockSkewMs,
  ]) {
    const n = Number(raw)
    if (Number.isFinite(n) && Math.abs(n) <= 300_000) return Math.trunc(n)
  }
  return 0
}
