/**
 * 15 项防封门禁 + 官方常量差分的单一真源（scripts 侧镜像）。
 *
 * src/ 里的运行期常量不允许在本轮修改，因此把官方口径集中在这份文件里，
 * 由 scripts/check.mjs 与 scripts/contract-diff.mjs 共同导入：
 * 改基线只改这一处，避免两份脚本各写一份数字后漂移。
 * 依据：2.56.3 官方安装包明文 JS 与本机 sidecar 自解析（见 CHANGELOG 1.0.8）。
 */
export const OFFICIAL_CONSTANTS = Object.freeze({
  sdk: Object.freeze({
    packageVersion: "0.80.0",
    runtimeVersion: "v24.3.0",
    cliVersion: "2.1.92",
    codeoVersion: "0.2.23",
  }),
  inference: Object.freeze({
    maxRetries: 4,
    cooldownMs: 20_000,
    retryBudgetMs: 45_000,
    replayMs: 3_000,
  }),
  accountHaltMs: 24 * 60 * 60_000,
  maxIpCandidates: 256,
  headerFamilies: Object.freeze({ catalog: 2, signed: 8, data: 5 }),
  codeoDeviceHeaderFields: 12,
  productEvents: Object.freeze([
    ["loginSucceeded", "login_succeeded"],
    ["appDailyActive", "app_daily_active"],
    ["messageSent", "message_sent"],
    ["apiRequestFailed", "api_request_failed"],
  ]),
})

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const OFFICIAL_CONSTANT_BASELINE = Object.freeze([
  {
    key: "sdk",
    name: `SDK ${OFFICIAL_CONSTANTS.sdk.packageVersion}`,
    literal: OFFICIAL_CONSTANTS.sdk.packageVersion,
    literalRe: new RegExp(`["']${esc(OFFICIAL_CONSTANTS.sdk.packageVersion)}["']`),
    exportName: "OFFICIAL_SDK_PACKAGE_VERSION",
    wireRe: /x-stainless-package-version/,
  },
  {
    key: "runtime",
    name: `Runtime ${OFFICIAL_CONSTANTS.sdk.runtimeVersion}`,
    literal: OFFICIAL_CONSTANTS.sdk.runtimeVersion,
    literalRe: new RegExp(`["']${esc(OFFICIAL_CONSTANTS.sdk.runtimeVersion)}["']`),
    exportName: "OFFICIAL_SDK_RUNTIME_VERSION",
    wireRe: /x-stainless-runtime-version/,
  },
  {
    key: "cli",
    name: `CLI ${OFFICIAL_CONSTANTS.sdk.cliVersion}`,
    literal: OFFICIAL_CONSTANTS.sdk.cliVersion,
    literalRe: new RegExp(`["']${esc(OFFICIAL_CONSTANTS.sdk.cliVersion)}["']`),
    exportName: "OFFICIAL_INFERENCE_UA",
    wireRe: new RegExp(`claude-cli/${esc(OFFICIAL_CONSTANTS.sdk.cliVersion)}`),
  },
  {
    key: "codeo",
    name: `codeo ${OFFICIAL_CONSTANTS.sdk.codeoVersion}`,
    literal: OFFICIAL_CONSTANTS.sdk.codeoVersion,
    literalRe: new RegExp(`["'](?:phanthy-codeo/)?${esc(OFFICIAL_CONSTANTS.sdk.codeoVersion)}["']`),
    exportName: "OFFICIAL_CODEX_UA",
    wireRe: new RegExp(`phanthy-codeo/${esc(OFFICIAL_CONSTANTS.sdk.codeoVersion)}`),
  },
])
