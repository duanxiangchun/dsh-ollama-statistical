/**
 * dsh-ollama-statistical —— Host 半（Cordis 插件，ESM）。
 *
 * 单一 Loader 行（见 cordis.patch.yml）挂载本模块，职责：
 *  1. 在 webServer 上注册 `/ollama-statistical` 前缀路由，用 Connection RPC 信封
 *     （{type:'client-request', rpcId, method, payload} → {type:'server-response', rpcId, result}）
 *     给浏览器端提供 snapshot / refresh / auth-state / set-key / clear-key 五个端点；
 *     snapshot 走 SWR：有快照（含磁盘 lastSnapshot）立即返回、绝不前台阻塞，过期由后台重采补新；
 *  2. 读取 Ollama API Key：DSH 凭证库 OLLAMA_API_KEY → 环境变量 → ~/.ollama/auth.json
 *     → 插件自己持久化的手动 key（优先级依次降低，见 .dev/protocol.md 第 1 节）；
 *  3. 请求 https://ollama.com/api/balance（5 小时会话限额 + 周限额 / 余额制额度）与
 *     https://ollama.com/api/usage?range=24h|7d|30d（官方请求数分桶；小时/日桶再按
 *     「今天/本周（UTC 周一起）/本月（UTC 1 日起）→ 现在」重过滤后展示，与官方配额周期一致）。官方接口对
 *     legacy 套餐只返回 request_count，没有 token；若将来出现 token/usd 字段则原样透传；
 *  4. 通过 ctx.sessionQuery 读取本机 DSH 会话日志（zstd JSONL 由 Harness 解压），
 *     统计**全部供应商**（不再按 provider 过滤）的 assistant/message 事件 usage，
 *     聚合出最近 30 个本地日的 token / 请求数 / 活跃会话数，并按 provider / model 分类
 *     （tokens.days 全量合计 + tokens.providers[] 分组 + tokens.models[] 全局模型榜）；
 *  5. （v0.8）OpenCode 支持：GET https://opencode.ai/zen/go/v1/usage 读取 OpenCode Go 订阅的
 *     滚动 5 小时 / 周 / 月额度；只读打开本机 opencode.db（node:sqlite，绝不写库），统计
 *     本机 opencode CLI 的 token / USD 用量；OpenCode key 优先级为
 *     手动 key → DSH 凭证 → 环境变量 → opencode CLI 登录文件（与 Ollama 不同，手动最高，
 *     便于覆盖 CLI 里已过期的 key）；
 *  6. 把最后一次成功快照与手动 key 持久化到 `$DSH_HOME/storages/ollama-statistical/`，
 *     并给会话日志建「会话级缓存」、给已删除会话记「墓碑账本」，避免每次刷新重读日志、
 *     也避免删除会话后历史 token 统计缩水。
 *  7. （v0.9，契约 §8）Ollama / OpenCode 的 Key 都是可选项：没有 Key 时 snapshot/refresh
 *     仍返回 ok:true，默认只展示本机 token 统计（按供应商）；限额 / 官方用量 /
 *     本机 OpenCode 用量区由 client 按 key.source 是否配置决定是否渲染。
 *     no-key / no-data 错误码只保留给旧 host / 旧 client 兼容，新 host 不再产生。
 *  8. （v0.9.1，契约 §8.4）页面「移除 Key」：clear-key provider=opencode mode=disable 置
 *     state.opencodeDisabled=true 做插件级停用（不解析任何来源的 OpenCode Key、不请求 usage、
 *     不读 opencode.db，best-effort 删除 DSH 凭证记录）；mode=enable 恢复外部 Key；
 *     粘贴新 Key（set-key）自动恢复。
 *  9. （v0.9.2，契约 §8.5）provider 显示开关：state.visibility = {ollama,opencode}
 *     （默认都 true），snapshot.visibility 始终返回；set-visibility 端点只改开关、
 *     不重新采集数据。
 *
 * 重要坑位（已实测，Open Source 项目请保留说明）：
 *  - balance 的 remaining_percent 是「剩余」百分比，面板要的 usedPercent = 100 - remaining；
 *  - 真实 /api/usage 的 until 是纳秒精度 ISO 字符串（如 2026-10-23T08:08:49.099929399Z），
 *    不要用 new Date() 归一化后再输出，原样透传即可；
 *  - 真实 assistant/message.usage 里 totalTokens 已经等于 input+output+cacheRead
 *    （实测 12372+268+11776=24416），所以有 totalTokens 时直接用，不要再加 cacheRead；
 *  - 会话日志单文件可达几十 MB，readSession 很贵：非 live 会话读一次后必须缓存，
 *    live 会话（ctx.agents.get(sessionId) 有值）每次重读，并受时间/数量预算约束；
 *  - 任何返回浏览器的 JSON 都不允许出现完整 key，只返回 masked（末 4 位）。
 *
 * 本文件顶层只 import node: 内建模块，不 import 任何 @deepseek-ai/* 或浏览器 API，
 * 因此 `node --test test/` 可以在没有 DSH 进程时独立 import 它做纯函数单测。
 */

import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

export const name = 'ollama-statistical'

/**
 * webServer 走硬依赖 inject（路由注册必须在服务就绪后执行）。
 * 不硬依赖 timer / std:timer：DSH 0.4.0-rc.1（@deepseek-ai/cordis-plugin-timer@1.4.0）将服务名由
 * timer 更名为 std:timer，顶层硬依赖 timer 会导致插件在 0.4 上永久 pending；定时器改由
 * scheduleInterval / scheduleTimeout 按 std:timer → timer → ctx 混入 → 原生定时器 依次回退，
 * 一份代码同时兼容 DSH 0.2.x / 0.3.x / 0.4.x。
 */
export const inject = ['webServer']

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const PACKAGE_NAME = 'dsh-ollama-statistical'
const PACKAGE_VERSION = '0.9.6'
const USER_AGENT = PACKAGE_NAME + '/' + PACKAGE_VERSION

const RPC_CHANNEL = '/ollama-statistical'
const BALANCE_URL = 'https://ollama.com/api/balance'
const USAGE_URL = 'https://ollama.com/api/usage'
const KEY_REF = 'OLLAMA_API_KEY'

/**
 * OpenCode Go 额度接口（v0.8 增量，契约 §7.1）。
 * 该接口只返回滚动 5 小时 / 周 / 月三个窗口的已用百分比 + 重置时间，
 * 不消耗 Go 套餐额度（纯账户状态读取）。
 */
const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
/** OpenCode key 的 DSH 凭证引用名：OPENCODE_API_KEY 优先，其次 OPENCODE_GO_API_KEY。 */
const OPENCODE_KEY_REFS = ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY']
/** 本机 opencode.db 单次最多读取的消息行数：超过则截断并在 scan.truncated 标记。 */
const OPENCODE_MAX_MESSAGES = 200000
/** OpenCode 本机 CLI 用量窗口：最近 30 个本地日（与 DSH token 统计同口径）。 */
const OPENCODE_WINDOW_DAYS = 30
/** 200 但没有任何 Go 订阅窗口时的说明（Zen 按量计费没有官方额度接口）。 */
const OPENCODE_EMPTY_USAGE_NOTE = '该 Key 未返回 OpenCode Go 订阅窗口（Zen 按量计费无官方额度接口）'

/** 官方 API 单次请求超时（契约要求 20s）。 */
const FETCH_TIMEOUT_MS = 20000
/** 整包快照缓存 60s：官方限流 10 请求/分钟，且浏览器 60s 轮询一次。
 * 超过 60s 后 snapshot 不再前台阻塞重采，而是走 SWR：立即返回旧快照 + 后台重采。 */
const CACHE_TTL_MS = 60 * 1000
/** 429 缺少 Retry-After 时的默认冷却时长（契约的“60s 限流保护”）。 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60 * 1000
/** refresh 的最小间隔（契约：15s 内重复刷新直接回缓存，避免 10 请求/分钟限流被打爆）。 */
const REFRESH_MIN_INTERVAL_MS = 15000
/** 启动后预热快照的延迟：8s 后无条件后台重采一次（磁盘上已有 lastSnapshot 也刷），
 * 不拖慢 DSH 启动，又让用户打开面板时总是命中新鲜缓存。 */
const WARMUP_DELAY_MS = 8 * 1000
/** 后台保活快照间隔：让 lastSnapshot 不会因为长时间没开面板而变得太旧。 */
const AUTO_SNAPSHOT_MS = 5 * 60 * 1000

/** RPC 请求体上限（信封很小，64KB 足够）。 */
const MAX_BODY_BYTES = 64 * 1024

/** token 统计窗口：最近 30 个本地日。 */
const WINDOW_DAYS = 30
/**
 * 候选会话额外回看天数：createdAt >= windowStart - 30 天（契约第 3 节）。
 * 之所以回看这么长：归档/长期运行的会话可能几十天前创建、但今天仍在写入，
 * 按 createdAt 粗筛时回看不足会把它们漏掉（实测有 5 个这样的会话）。
 * 扫描成本由会话级缓存 + 后台 warm 吸收，只在首次冷重建时体现。
 */
const CANDIDATE_LOOKBACK_DAYS = 30
/**
 * 前台扫描预算（契约第 3 节「响应性」）：
 * snapshot / refresh 最多阻塞 8s；到点立刻返回当前聚合结果（scan.partial = true），
 * 剩余会话交给后台补齐，用户不再等 25s+。
 */
const FOREGROUND_SCAN_MS = 8000
const MAX_SCAN_SESSIONS = 400
/** 后台补齐：每片最多 1.5s，片间用 ctx.timeout 让出事件循环。 */
const WARM_SLICE_MS = 1500
/** 片间让出事件循环的延迟（ms）。 */
const WARM_YIELD_MS = 16
/** 后台补齐总预算：超过 180s 就停，等下一次前台快照再续。 */
const MAX_WARM_MS = 180000
/**
 * 会话读取失败的记忆 TTL：6 小时内不再重复 readSession（直接计入 scan.failed），
 * 过期后重试一次——归档/格式迁移后旧格式会话可能就能读了。
 */
const FAILURE_TTL_MS = 6 * 60 * 60 * 1000

/** token 统计不再按 provider 过滤：provider/model 缺失时统一归到 (未知)。 */
const UNKNOWN_LABEL = '(未知)'
/** 模型 / 供应商分布最多 10 条，其余合并。 */
const MAX_MODELS = 10
const REST_MODEL_LABEL = '(其余)'
const REST_PROVIDER_LABEL = '(其余)'

const STORAGE_DIRNAME = 'ollama-statistical'
const STATE_FILE = 'state.json'
const TOKEN_CACHE_FILE = 'token-cache.json'
/** 墓碑账本：known（曾统计过的会话）+ retired（已从 listSessions 消失、但保留 fold 的会话）。 */
const LEDGER_FILE = 'ledger.json'
/** ledger v3：fold 升级为 v4 形状（额外 perHour / perHourProvider），旧版本直接丢弃。 */
const LEDGER_VERSION = 3
/**
 * token-cache.json 结构版本：v4 起 fold 额外含 perHour / perHourProvider（本地小时桶），
 * 支持「今天」按 24 小时分布聚合；更旧版本在 loadPersisted 直接丢弃并冷重建（warm 自动补齐）。
 */
const TOKEN_CACHE_VERSION = 4

/* ------------------------------------------------------------------ *
 * 通用小工具
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 读取有限数字；数字字符串也接受（官方接口历史上出现过字符串数值）。 */
function readFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** token 计数：缺失/负数/非数字一律归 0，保证聚合结果单调非负。 */
function tokenCount(value) {
  const parsed = readFiniteNumber(value)
  if (parsed === null || parsed < 0) return 0
  return Math.floor(parsed)
}

/** token 计数，但「缺失」保留 null（用于区分 totalTokens 未提供 vs 0）。 */
function tokenCountOrNull(value) {
  const parsed = readFiniteNumber(value)
  if (parsed === null || parsed < 0) return null
  return Math.floor(parsed)
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** 百分比保留 2 位小数：官方 remaining_percent 本身是 2 位（72.39），
 *  契约示例 usedPercent=25.64 也对应 2 位，因此不做 1 位截断以免丢精度。 */
function roundPercent(value) {
  return Math.round(clamp(value, 0, 100) * 100) / 100
}

function describeError(error) {
  if (error && typeof error.message === 'string') return error.message
  return String(error)
}

/**
 * 定时器兼容封装（同时适配 DSH 0.2.x/0.3.x 的 `timer` 与 DSH 0.4.x 的 `std:timer`）：
 * 优先走 Cordis 定时器服务，其次走 ctx.interval 混入，最后退化为原生 setInterval。
 * 返回清理函数，供 ctx.effect 在 dispose / HMR 时释放。
 */
function scheduleInterval(ctx, fn, ms) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const timerSvc = ctx.get('std:timer') || ctx.get('timer')
      if (timerSvc && typeof timerSvc.interval === 'function') {
        const dispose = timerSvc.interval(fn, ms)
        if (typeof dispose === 'function') return dispose
      }
    }
    if (ctx && typeof ctx.interval === 'function') {
      const dispose = ctx.interval(fn, ms)
      if (typeof dispose === 'function') return dispose
    }
  } catch {
    /* fall through to native setInterval */
  }
  const id = setInterval(fn, ms)
  return () => {
    clearInterval(id)
  }
}

/**
 * 一次性定时器兼容封装（std:timer → timer → ctx.timeout → 原生 setTimeout）。
 * 返回清理函数，供 ctx.effect / cancelWarm 取消挂起回调。
 */
function scheduleTimeout(ctx, fn, ms) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const timerSvc = ctx.get('std:timer') || ctx.get('timer')
      if (timerSvc && typeof timerSvc.timeout === 'function') {
        const dispose = timerSvc.timeout(fn, ms)
        if (typeof dispose === 'function') return dispose
      }
    }
    if (ctx && typeof ctx.timeout === 'function') {
      const dispose = ctx.timeout(fn, ms)
      if (typeof dispose === 'function') return dispose
    }
  } catch {
    /* fall through to native setTimeout */
  }
  const id = setTimeout(fn, ms)
  return () => {
    clearTimeout(id)
  }
}

/** Retry-After 既可能是秒数，也可能是 HTTP 日期；统一换算成毫秒。 */
export function parseRetryAfterMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const seconds = Number(value.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const timestamp = Date.parse(value)
  if (!Number.isNaN(timestamp)) return Math.max(0, timestamp - Date.now())
  return null
}

/** Host 进程本地时区（Windows 上通常是 Asia/Shanghai），用于界面注明数据日界。 */
function hostTimeZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === 'string' && zone.trim() !== '') return zone
  } catch {
    /* 某些精简运行时没有 Intl 时区数据 */
  }
  return 'UTC'
}

/* ------------------------------------------------------------------ *
 * 时间 / 本地日历纯函数
 * ------------------------------------------------------------------ */

/** 本地日键 YYYY-MM-DD（Host 本地时区，不用 UTC，也不接受浏览器时区）。 */
export function localDayKey(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('localDayKey: invalid date')
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return year + '-' + month + '-' + day
}

/**
 * 本地小时键 YYYY-MM-DDTHH（Host 本地时区）：
 * 「今天」的 24 小时图用，例如 2026-10-23T14 表示本地 14:00–14:59。
 */
export function localHourKey(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('localHourKey: invalid date')
  return localDayKey(date) + 'T' + String(date.getHours()).padStart(2, '0')
}

/** 按「本地日历日」平移，避免用毫秒加减在夏令时时区错位。 */
export function shiftLocalDays(input, delta) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('shiftLocalDays: invalid date')
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + Number(delta))
}

/** YYYY-MM-DD → 本地 00:00 的 Date。 */
export function dayKeyToLocalDate(dayKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey))
  if (!match) throw new TypeError('dayKeyToLocalDate: invalid day key ' + String(dayKey))
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

/** 本周周一（ISO 周一，周日属于上一周）的本地日键。 */
export function weekStartDate(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('weekStartDate: invalid date')
  const weekday = date.getDay() // 0 = 周日, 1 = 周一 ... 6 = 周六
  const offset = weekday === 0 ? -6 : 1 - weekday
  return localDayKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset))
}

/** UTC 日键 YYYY-MM-DD——官方 /api/usage 的日桶就是 UTC 日界。 */
export function utcDayKey(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('utcDayKey: invalid date')
  return date.toISOString().slice(0, 10)
}

/**
 * 官方周窗口起点：UTC 周一 00:00 的日键。官方周限额 resets_at 就是 UTC 周一 00:00
 * （实测 2026-10-26T00:00:00Z），「本周请求数」与官方配额周期严格一致。
 */
export function utcWeekStartDate(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('utcWeekStartDate: invalid date')
  const weekday = date.getUTCDay() // 0 = 周日, 1 = 周一 ... 6 = 周六
  const offset = weekday === 0 ? -6 : 1 - weekday
  return utcDayKey(new Date(date.getTime() + offset * 86400000))
}

/** 官方月窗口起点：UTC 1 日的日键。 */
export function utcMonthStartDate(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(date.getTime())) throw new TypeError('utcMonthStartDate: invalid date')
  return date.toISOString().slice(0, 7) + '-01'
}

/**
 * [startKey..todayKey] 的连续 UTC 日键（升序）。用于官方 7d/30d 日桶的
 * 「本周 / 本月」窗口过滤；起点晚于今天或非法输入返回 []（调用方回退全量窗口）。
 * UTC 无夏令时，直接按 86400s 步进。
 */
export function utcDateKeysFrom(startKey, todayKey) {
  const pattern = /^(\d{4})-(\d{2})-(\d{2})$/
  if (!pattern.test(String(startKey)) || !pattern.test(String(todayKey))) return []
  const startMs = Date.parse(startKey + 'T00:00:00Z')
  const todayMs = Date.parse(todayKey + 'T00:00:00Z')
  if (!Number.isFinite(startMs) || !Number.isFinite(todayMs) || startMs > todayMs) return []
  const keys = []
  for (let time = startMs; time <= todayMs; time += 86400000) {
    // 防御：周/月窗口最多 31 天，异常输入不至于无限循环。
    if (keys.length > 62) return []
    keys.push(new Date(time).toISOString().slice(0, 10))
  }
  return keys
}

/** 最近 windowDays 个本地日（升序，末位是今天）。 */
export function tokenWindowDates(todayInput = Date.now(), windowDays = WINDOW_DAYS) {
  const today = typeof todayInput === 'string' ? dayKeyToLocalDate(todayInput) : new Date(todayInput)
  if (Number.isNaN(today.getTime())) throw new TypeError('tokenWindowDates: invalid date')
  const dates = []
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    dates.push(localDayKey(shiftLocalDays(today, -offset)))
  }
  return dates
}

/* ------------------------------------------------------------------ *
 * Key 脱敏 / 四级来源解析
 * ------------------------------------------------------------------ */

/**
 * 脱敏：只露出末 4 位（契约承诺「仅末 4 位」）。
 *  - 以 sk- 开头的 key 保留厂商前缀：'sk-****1fdd'；
 *  - 其他 key（如 Ollama 的随机串）不露任何前缀：'****cWjS'；
 *  - 长度 <= 4 一律 '****'。
 * 任何返回浏览器的 key 字段都必须经过它。
 */
export function maskKey(key) {
  if (typeof key !== 'string') return null
  const trimmed = key.trim()
  if (trimmed === '') return null
  if (trimmed.length <= 4) return '****'
  const prefix = trimmed.startsWith('sk-') ? 'sk-' : ''
  return prefix + '****' + trimmed.slice(-4)
}

function normalizeKey(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * 按契约优先级解析 key：credentials → env → local-cli → manual。
 *
 * sources 是注入点（单测用 stub 覆盖，不读真实凭证）：
 *  - resolveCredential: async () => string | { value } | null   （DSH 凭证库）
 *  - env: string | () => string|null                            （process.env.OLLAMA_API_KEY）
 *  - readLocalToken: () => string|null                          （~/.ollama/auth.json 的 token）
 *  - readManualKey: () => string|null                           （插件持久化的手动 key）
 *
 * 返回 { key, source, sources }：key 为 null 时 source = 'none'；sources 记录四个来源
 * 是否存在（auth-state 需要展示“还有哪些来源可用”）。
 * 每个来源单独 try/catch：某个来源抛错不会阻断后面的来源。
 */
export async function resolveApiKey(sources = {}) {
  const entries = [
    ['credentials', 'credentials', sources.resolveCredential],
    ['env', 'env', sources.env],
    ['local-cli', 'localCli', sources.readLocalToken],
    ['manual', 'manual', sources.readManualKey],
  ]
  const presence = { credentials: false, env: false, localCli: false, manual: false }
  let chosen = null
  for (const [source, presenceKey, producer] of entries) {
    let raw = null
    try {
      raw = typeof producer === 'function' ? await producer() : producer
    } catch {
      raw = null
    }
    // 凭证服务返回 { value }，其余来源返回字符串；两种都接受。
    const candidate = normalizeKey(isPlainObject(raw) ? raw.value : raw)
    if (candidate === null) continue
    presence[presenceKey] = true
    if (chosen === null) chosen = { key: candidate, source }
  }
  if (chosen === null) return { key: null, source: 'none', sources: presence }
  return { key: chosen.key, source: chosen.source, sources: presence }
}

/* ------------------------------------------------------------------ *
 * /api/balance 解析
 * ------------------------------------------------------------------ */

function parseLimitWindow(raw) {
  const remaining = readFiniteNumber(raw.remaining_percent)
  return {
    usedPercent: remaining === null ? null : roundPercent(100 - remaining),
    remainingPercent: remaining === null ? null : roundPercent(remaining),
    resetsAt: typeof raw.resets_at === 'string' && raw.resets_at.trim() !== '' ? raw.resets_at : null,
  }
}

/** 空 limits（所有数据源失败时的降级值，字段形状仍满足契约）。 */
export function emptyLimits() {
  return { kind: 'none', session: null, weekly: null, credits: null, purchasedUsd: null }
}

/**
 * 解析 GET /api/balance。
 *  - legacy 套餐：included.session / included.weekly = { remaining_percent, resets_at }
 *  - 余额制套餐：included.balance_usd / allowance_usd / period{from,until}
 *  - included 什么都没有 → kind='none'
 * 解析失败（非 JSON / 非对象）抛错，由调用方转成 errors[] 里的 internal。
 */
export function parseBalance(body) {
  let json = body
  if (typeof body === 'string') {
    try {
      json = JSON.parse(body)
    } catch {
      throw new Error('balance 响应不是合法 JSON')
    }
  }
  if (!isPlainObject(json)) throw new Error('balance 响应格式异常（不是 JSON 对象）')

  const included = isPlainObject(json.included) ? json.included : {}
  const session = isPlainObject(included.session) ? included.session : null
  const weekly = isPlainObject(included.weekly) ? included.weekly : null
  const hasCreditsFields =
    readFiniteNumber(included.balance_usd) !== null ||
    readFiniteNumber(included.allowance_usd) !== null ||
    isPlainObject(included.period)
  const kind = session || weekly ? 'legacy' : hasCreditsFields ? 'credits' : 'none'
  const purchased = isPlainObject(json.purchased) ? json.purchased : null

  let credits = null
  if (kind === 'credits') {
    const period = isPlainObject(included.period) ? included.period : null
    credits = {
      remainingUsd: readFiniteNumber(included.balance_usd),
      allowanceUsd: readFiniteNumber(included.allowance_usd),
      periodFrom: period && typeof period.from === 'string' ? period.from : null,
      periodUntil: period && typeof period.until === 'string' ? period.until : null,
    }
  }

  return {
    kind,
    session: session ? parseLimitWindow(session) : null,
    weekly: weekly ? parseLimitWindow(weekly) : null,
    credits,
    purchasedUsd: purchased ? readFiniteNumber(purchased.balance_usd) : null,
  }
}

/* ------------------------------------------------------------------ *
 * /api/usage 官方用量解析
 * ------------------------------------------------------------------ */

/**
 * 官方 bucket/totals 里的 token 字段：legacy 套餐没有，将来新套餐若出现
 * （input_tokens / cached_input_tokens / output_tokens / usage_usd 等）就如实透传。
 * 一个都没有时返回 null（契约要求 tokens: null）。
 */
function extractOfficialTokens(raw) {
  if (!isPlainObject(raw)) return null
  const input = readFiniteNumber(raw.input_tokens !== undefined ? raw.input_tokens : raw.inputTokens)
  const cachedInput = readFiniteNumber(
    raw.cached_input_tokens !== undefined
      ? raw.cached_input_tokens
      : raw.cachedInputTokens !== undefined
        ? raw.cachedInputTokens
        : raw.cache_read_tokens,
  )
  const output = readFiniteNumber(raw.output_tokens !== undefined ? raw.output_tokens : raw.outputTokens)
  const usd = readFiniteNumber(
    raw.usage_usd !== undefined ? raw.usage_usd : raw.usd !== undefined ? raw.usd : raw.cost_usd,
  )
  if (input === null && cachedInput === null && output === null && usd === null) return null
  return { input, cachedInput, output, usd }
}

function readRequestCount(raw) {
  const value = readFiniteNumber(raw && raw.request_count !== undefined ? raw.request_count : raw && raw.requestCount)
  return value === null || value < 0 ? 0 : Math.floor(value)
}

/** 窗口过滤后的 token 合计：所有桶都没有 token → null，否则各字段求和（缺省按 0）。 */
function sumOfficialTokens(buckets) {
  const parts = buckets.map((bucket) => bucket.tokens).filter((tokens) => tokens !== null)
  if (parts.length === 0) return null
  const sum = { input: 0, cachedInput: 0, output: 0, usd: 0 }
  for (const part of parts) {
    sum.input += readFiniteNumber(part.input) ?? 0
    sum.cachedInput += readFiniteNumber(part.cachedInput) ?? 0
    sum.output += readFiniteNumber(part.output) ?? 0
    sum.usd += readFiniteNumber(part.usd) ?? 0
  }
  return sum
}

/**
 * 把 /api/usage 的响应归一化成契约里的 official range 形状：
 * { range, granularity, from, until, requestCount, tokens, buckets:[{from,until,requestCount,partial,tokens}] }
 * from/until 原样透传（实测 until 是纳秒精度 ISO 字符串）。
 *
 * windowDates（可选，UTC 日键 Set）：官方只有滚动 24h/7d/30d 桶，但「今天（UTC 00:00→现在）」
 * 必在 24h 小时桶内、「本周（UTC 周一→今天，≤7 天）」必在 7d 桶内、「本月（UTC 1 日→今天，
 * ≤31 天）」必在 30d 桶内——按 UTC 日期集合重过滤后，requestCount/tokens/from/until/buckets
 * 均为窗口内重聚合值（窗口与官方 UTC 桶边界严格对齐，且与官方周限额 UTC 周一重置周期一致）；
 * 无命中桶时回退全量（保持原行为）。
 */
export function aggregateOfficialUsage(input, range, windowDates = null) {
  let json = input
  if (typeof input === 'string') {
    try {
      json = JSON.parse(input)
    } catch {
      throw new Error('usage 响应不是合法 JSON')
    }
  }
  if (!isPlainObject(json)) throw new Error('usage 响应格式异常（不是 JSON 对象）')

  const buckets = (Array.isArray(json.buckets) ? json.buckets : [])
    .filter(isPlainObject)
    .map((bucket) => ({
      from: typeof bucket.from === 'string' ? bucket.from : null,
      until: typeof bucket.until === 'string' ? bucket.until : null,
      requestCount: readRequestCount(bucket),
      partial: bucket.partial === true,
      tokens: extractOfficialTokens(bucket),
    }))

  const totals = isPlainObject(json.totals) ? json.totals : {}
  const totalFromApi = readRequestCount(totals)

  // 「本周 / 本月」窗口重过滤：按桶的 UTC 日期（from 前 10 位）对本地日期集合过滤。
  let keptBuckets = buckets
  let windowed = false
  if (windowDates instanceof Set && windowDates.size > 0) {
    const filtered = buckets.filter(
      (bucket) => typeof bucket.from === 'string' && windowDates.has(bucket.from.slice(0, 10)),
    )
    if (filtered.length > 0) {
      keptBuckets = filtered
      windowed = true
    }
  }

  const requestCount = windowed
    ? keptBuckets.reduce((sum, bucket) => sum + bucket.requestCount, 0)
    : readFiniteNumber(totals.request_count !== undefined ? totals.request_count : totals.requestCount) ===
        null
      ? buckets.reduce((sum, bucket) => sum + bucket.requestCount, 0)
      : totalFromApi

  return {
    range: typeof json.range === 'string' ? json.range : typeof range === 'string' ? range : null,
    granularity:
      typeof json.granularity === 'string' ? json.granularity : range === '24h' ? 'hour' : 'day',
    from: windowed ? keptBuckets[0].from : typeof json.from === 'string' ? json.from : null,
    until: windowed ? keptBuckets[keptBuckets.length - 1].until : typeof json.until === 'string' ? json.until : null,
    requestCount,
    tokens: windowed ? sumOfficialTokens(keptBuckets) : extractOfficialTokens(totals),
    buckets: keptBuckets,
  }
}

/* ------------------------------------------------------------------ *
 * 本机 DSH 会话日志 token 聚合（纯函数）
 * ------------------------------------------------------------------ */

function zeroTokenBucket() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, requests: 0 }
}

function addTokenBucket(target, source) {
  if (!isPlainObject(source)) return target
  target.input += tokenCount(source.input)
  target.output += tokenCount(source.output)
  target.cacheRead += tokenCount(source.cacheRead)
  target.cacheWrite += tokenCount(source.cacheWrite)
  target.reasoning += tokenCount(source.reasoning)
  target.total += tokenCount(source.total)
  target.requests += tokenCount(source.requests)
  return target
}

/**
 * 把一个 assistant/message 事件的 usage 转成 token 桶。
 * total 语义（契约）：有 totalTokens 就用它；否则 input+output。
 * cacheRead/cacheWrite/reasoning 只做展示，不再加到 total 上（totalTokens 已含 cacheRead）。
 */
function bucketFromUsage(usage) {
  const input = tokenCount(usage.inputTokens)
  const output = tokenCount(usage.outputTokens)
  const cacheRead = tokenCount(usage.cacheReadTokens)
  const cacheWrite = tokenCount(usage.cacheWriteTokens)
  const reasoning = tokenCount(usage.reasoningTokens)
  const explicitTotal = tokenCountOrNull(usage.totalTokens)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total: explicitTotal === null ? input + output : explicitTotal,
    requests: 1,
  }
}

/** provider / model 名取事件 source 原样；缺失或空白归到 "(未知)"。 */
function readLabel(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : UNKNOWN_LABEL
}

/**
 * 单会话事件流 → 折叠结构（v3）：
 *  { requests,
 *    perDay:              { day: bucket },
 *    perDayProvider:      { day: { provider: bucket } },
 *    perDayModel:         { day: { model: bucket } },
 *    perDayProviderModel: { day: { provider: { model: bucket } } } }
 *
 * 不再按 provider 过滤：所有 `assistant/message` 且带 usage 的事件都统计，
 * provider / model 取 `data.message.source` 原样（缺失 → "(未知)"）。
 * 折叠维度（全部是「稀疏对象，只写有事件的键」）：
 *   perDay{day}、perDayProvider{day}{provider}、perDayModel{day}{model}、
 *   perDayProviderModel{day}{provider}{model}、perHour{YYYY-MM-DDTHH}、
 *   perHourProvider{YYYY-MM-DDTHH}{provider}。
 * 「日」维度用于 30 天窗口；「小时」维度（v4 新增）只用于今天的 24 小时图。
 * 为什么要按日/小时折叠：会话可能横跨窗口之外，聚合时只取需要的日期/小时，
 * 才能保证 days / hours / providers / models 全部同口径。
 * 结果形状稳定，可直接进会话级缓存（token-cache v4）跨刷新复用。
 */
export function aggregateSessionEvents(events) {
  const perDay = {}
  const perDayProvider = {}
  const perDayModel = {}
  const perDayProviderModel = {}
  const perHour = {}
  const perHourProvider = {}
  let requests = 0
  if (!Array.isArray(events)) {
    return { requests, perDay, perDayProvider, perDayModel, perDayProviderModel, perHour, perHourProvider }
  }

  for (const event of events) {
    if (!isPlainObject(event) || event.type !== 'assistant/message') continue
    const data = isPlainObject(event.data) ? event.data : null
    if (!data) continue
    const usage = isPlainObject(data.usage) ? data.usage : null
    if (!usage) continue
    const message = isPlainObject(data.message) ? data.message : null
    const source = message && isPlainObject(message.source) ? message.source : null

    let dayKey
    let hourKey
    try {
      const time = typeof event.time === 'number' ? event.time : Date.now()
      dayKey = localDayKey(time)
      hourKey = localHourKey(time)
    } catch {
      continue
    }
    const bucket = bucketFromUsage(usage)
    const provider = readLabel(source && source.provider)
    const model = readLabel(source && source.model)

    addTokenBucket(perDay[dayKey] || (perDay[dayKey] = zeroTokenBucket()), bucket)
    const dayProviders = perDayProvider[dayKey] || (perDayProvider[dayKey] = {})
    addTokenBucket(dayProviders[provider] || (dayProviders[provider] = zeroTokenBucket()), bucket)
    const dayModels = perDayModel[dayKey] || (perDayModel[dayKey] = {})
    addTokenBucket(dayModels[model] || (dayModels[model] = zeroTokenBucket()), bucket)
    const dayProviderModels = perDayProviderModel[dayKey] || (perDayProviderModel[dayKey] = {})
    const providerModels = dayProviderModels[provider] || (dayProviderModels[provider] = {})
    addTokenBucket(providerModels[model] || (providerModels[model] = zeroTokenBucket()), bucket)

    // 小时桶（稀疏：无事件的钟点不写键）
    addTokenBucket(perHour[hourKey] || (perHour[hourKey] = zeroTokenBucket()), bucket)
    const hourProviders = perHourProvider[hourKey] || (perHourProvider[hourKey] = {})
    addTokenBucket(hourProviders[provider] || (hourProviders[provider] = zeroTokenBucket()), bucket)
    requests += 1
  }
  return { requests, perDay, perDayProvider, perDayModel, perDayProviderModel, perHour, perHourProvider }
}

/**
 * 把稀疏的日桶补成固定 windowDays 条升序数组（不足的天补 0），
 * 这样浏览器端可以直接按 tokens.today / tokens.weekStart 切片。
 * dayMap 支持 Map 或普通对象；每项可带 sessions 字段。
 */
export function fillTokenDays(dayMap, todayInput = Date.now(), windowDays = WINDOW_DAYS) {
  const dates = tokenWindowDates(todayInput, windowDays)
  return dates.map((date) => {
    const source = dayMap instanceof Map ? dayMap.get(date) : isPlainObject(dayMap) ? dayMap[date] : null
    const bucket = isPlainObject(source) ? source : null
    return {
      date,
      input: bucket ? tokenCount(bucket.input) : 0,
      output: bucket ? tokenCount(bucket.output) : 0,
      cacheRead: bucket ? tokenCount(bucket.cacheRead) : 0,
      cacheWrite: bucket ? tokenCount(bucket.cacheWrite) : 0,
      reasoning: bucket ? tokenCount(bucket.reasoning) : 0,
      total: bucket ? tokenCount(bucket.total) : 0,
      requests: bucket ? tokenCount(bucket.requests) : 0,
      sessions: bucket ? tokenCount(bucket.sessions) : 0,
    }
  })
}

/**
 * provider 日桶：完整桶（与 tokens.days 同长同序、缺日补 0），
 * sessions = 该供应商当天有调用的去重会话数（与 provider.sessions / day.sessions 同口径）。
 */
function fillProviderDays(providerDaily, providerDaySessions, dates) {
  return dates.map((date) => {
    const bucket = providerDaily instanceof Map ? providerDaily.get(date) : null
    const sessions = providerDaySessions instanceof Map ? providerDaySessions.get(date) : null
    return {
      date,
      input: isPlainObject(bucket) ? tokenCount(bucket.input) : 0,
      output: isPlainObject(bucket) ? tokenCount(bucket.output) : 0,
      cacheRead: isPlainObject(bucket) ? tokenCount(bucket.cacheRead) : 0,
      cacheWrite: isPlainObject(bucket) ? tokenCount(bucket.cacheWrite) : 0,
      reasoning: isPlainObject(bucket) ? tokenCount(bucket.reasoning) : 0,
      total: isPlainObject(bucket) ? tokenCount(bucket.total) : 0,
      requests: isPlainObject(bucket) ? tokenCount(bucket.requests) : 0,
      sessions: sessions instanceof Set ? sessions.size : 0,
    }
  })
}

/** 模型日桶：与 tokens.days 同长同序、缺日补 0，仅图表需要的 {date,total,requests}。 */
function fillModelDays(dayMap, dates) {
  return dates.map((date) => {
    const bucket = dayMap instanceof Map ? dayMap.get(date) : null
    return {
      date,
      total: isPlainObject(bucket) ? tokenCount(bucket.total) : 0,
      requests: isPlainObject(bucket) ? tokenCount(bucket.requests) : 0,
    }
  })
}

/**
 * 今天的 24 小时桶（"00".."23" 升序、缺小时补 0）：
 * 与 providers[].days[] 同字段的完整桶（多序列趋势图需要每小时的 input/output/cache...）；
 * sessions = 该小时有任意供应商调用的去重会话数（provider.hours 时就是该供应商的去重会话数）。
 */
function fillHours(hourTotals, hourSessions) {
  return Array.from({ length: 24 }, (_, index) => {
    const hour = String(index).padStart(2, '0')
    const bucket = hourTotals instanceof Map ? hourTotals.get(hour) : null
    const sessions = hourSessions instanceof Map ? hourSessions.get(hour) : null
    return {
      hour,
      input: isPlainObject(bucket) ? tokenCount(bucket.input) : 0,
      output: isPlainObject(bucket) ? tokenCount(bucket.output) : 0,
      cacheRead: isPlainObject(bucket) ? tokenCount(bucket.cacheRead) : 0,
      cacheWrite: isPlainObject(bucket) ? tokenCount(bucket.cacheWrite) : 0,
      reasoning: isPlainObject(bucket) ? tokenCount(bucket.reasoning) : 0,
      total: isPlainObject(bucket) ? tokenCount(bucket.total) : 0,
      requests: isPlainObject(bucket) ? tokenCount(bucket.requests) : 0,
      sessions: sessions instanceof Set ? sessions.size : 0,
    }
  })
}

/** 往「日 → {total,requests}」Map 里累加一个桶（模型日桶聚合用）。 */
function addDayPoint(dayMap, date, bucket) {
  if (!(dayMap instanceof Map)) return
  const target = dayMap.get(date) || { total: 0, requests: 0 }
  target.total += isPlainObject(bucket) ? tokenCount(bucket.total) : 0
  target.requests += isPlainObject(bucket) ? tokenCount(bucket.requests) : 0
  dayMap.set(date, target)
}

/** 合并两个「日 → {total,requests}」Map（(其余) 合并时用）。 */
function mergeDayMaps(target, source) {
  if (!(source instanceof Map) || !(target instanceof Map)) return target
  for (const [date, bucket] of source) addDayPoint(target, date, bucket)
  return target
}

/**
 * 单个供应商的模型榜：按 total 降序，最多 10 条；其余合并成 model:"(其余)"。
 * 每条都带与 tokens.days 对齐的 days 数组；(其余) 的 days 由被合并模型逐日相加。
 */
function rankProviderModels(entries, dates) {
  const rows = [...entries.entries()].map(([model, entry]) => ({
    model,
    bucket: isPlainObject(entry && entry.bucket) ? entry.bucket : zeroTokenBucket(),
    daysMap: entry && entry.days instanceof Map ? entry.days : new Map(),
  }))
  rows.sort((left, right) => {
    if (tokenCount(right.bucket.total) !== tokenCount(left.bucket.total)) {
      return tokenCount(right.bucket.total) - tokenCount(left.bucket.total)
    }
    if (tokenCount(right.bucket.requests) !== tokenCount(left.bucket.requests)) {
      return tokenCount(right.bucket.requests) - tokenCount(left.bucket.requests)
    }
    return left.model < right.model ? -1 : left.model > right.model ? 1 : 0
  })
  const toRow = (row) => ({ model: row.model, ...row.bucket, days: fillModelDays(row.daysMap, dates) })
  if (rows.length <= MAX_MODELS) return rows.map(toRow)
  const top = rows.slice(0, MAX_MODELS).map(toRow)
  const rest = zeroTokenBucket()
  const restDays = new Map()
  for (const row of rows.slice(MAX_MODELS)) {
    addTokenBucket(rest, row.bucket)
    mergeDayMaps(restDays, row.daysMap)
  }
  top.push({ model: REST_MODEL_LABEL, ...rest, days: fillModelDays(restDays, dates) })
  return top
}

/**
 * 全供应商合并模型榜：按 total 降序，最多 10 条；其余合并成 {provider:"(其余)",model:"(其余)"}。
 * 每条都带与 tokens.days 对齐的 days 数组；(其余) 的 days 由被合并条目逐日相加。
 */
function rankGlobalModels(entries, dates) {
  const rows = [...entries.values()].map((entry) => ({
    provider: entry.provider,
    model: entry.model,
    bucket: isPlainObject(entry.bucket) ? entry.bucket : zeroTokenBucket(),
    daysMap: entry.days instanceof Map ? entry.days : new Map(),
  }))
  rows.sort((left, right) => {
    if (tokenCount(right.bucket.total) !== tokenCount(left.bucket.total)) {
      return tokenCount(right.bucket.total) - tokenCount(left.bucket.total)
    }
    if (tokenCount(right.bucket.requests) !== tokenCount(left.bucket.requests)) {
      return tokenCount(right.bucket.requests) - tokenCount(left.bucket.requests)
    }
    if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1
    return left.model < right.model ? -1 : left.model > right.model ? 1 : 0
  })
  const toRow = (row) => ({
    provider: row.provider,
    model: row.model,
    ...row.bucket,
    days: fillModelDays(row.daysMap, dates),
  })
  if (rows.length <= MAX_MODELS) return rows.map(toRow)
  const top = rows.slice(0, MAX_MODELS).map(toRow)
  const rest = zeroTokenBucket()
  const restDays = new Map()
  for (const row of rows.slice(MAX_MODELS)) {
    addTokenBucket(rest, row.bucket)
    mergeDayMaps(restDays, row.daysMap)
  }
  top.push({
    provider: REST_PROVIDER_LABEL,
    model: REST_MODEL_LABEL,
    ...rest,
    days: fillModelDays(restDays, dates),
  })
  return top
}

/**
 * 多会话折叠结果 → { days, providers, models, hours }（契约第 3 节 tokens 的核心数据）：
 *  - days：全部供应商合计的固定 windowDays 条日桶（sessions = 当天有任意供应商调用的去重会话数）；
 *  - hours：**本地今天**的 24 个小时桶（hour "00".."23"，缺小时补 0；历史日期不输出）；
 *  - providers：按 total 降序，每项含窗口 totals、模型榜（每条带日桶）、与 days 对齐的完整日桶、
 *    与 hours 对齐的今日小时桶；
 *  - models：全供应商合并模型榜（top10 + 一条 (其余)，每条带日桶），每条带 provider。
 * 所有求和都只取 windowKeys 内日期 / today 内小时，保证：
 *   sum(providers[].days[].total) === providers[].total；
 *   sum(models[].days[].total) === models[].total；
 *   sum(tokens.days[].total) === sum(models[].total)；
 *   sum(tokens.hours[].total) === tokens.days[last].total（今天）；
 *   sum(providers[].hours[].total) === providers[].days[last].total。
 */
export function aggregateTokenStats(sessions, options = {}) {
  const todayKey =
    typeof options.today === 'string' && options.today !== '' ? options.today : localDayKey(Date.now())
  const windowDays =
    typeof options.windowDays === 'number' && options.windowDays > 0
      ? Math.floor(options.windowDays)
      : WINDOW_DAYS
  const dates = tokenWindowDates(todayKey, windowDays)
  const windowKeys = new Set(dates)
  const todayPrefix = todayKey + 'T'

  const daily = new Map()
  const daySessions = new Map()
  const hourTotals = new Map() // hour("00".."23") → bucket（仅今天）
  const hourSessions = new Map() // hour → Set(sessionId)
  const providerTotals = new Map()
  const providerSessions = new Map()
  const providerDaily = new Map() // provider → Map(day → 完整 bucket)
  const providerDaySessions = new Map() // provider → Map(day → Set(sessionId))
  const providerHourTotals = new Map() // provider → Map(hour → bucket)
  const providerHourSessions = new Map() // provider → Map(hour → Set(sessionId))
  const providerModels = new Map() // provider → Map(model → { bucket, days: Map })
  const globalModels = new Map() // "provider\u0000model" → { provider, model, bucket, days }

  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!isPlainObject(session) || !isPlainObject(session.fold)) continue
    const sessionId = typeof session.id === 'string' ? session.id : null
    const fold = session.fold

    // 全部供应商合计日桶 + 当天去重会话数
    const perDay = isPlainObject(fold.perDay) ? fold.perDay : {}
    for (const [date, bucket] of Object.entries(perDay)) {
      if (!windowKeys.has(date) || !isPlainObject(bucket)) continue
      const target = daily.get(date) || zeroTokenBucket()
      addTokenBucket(target, bucket)
      daily.set(date, target)
      if (tokenCount(bucket.requests) > 0 && sessionId !== null) {
        const set = daySessions.get(date) || new Set()
        set.add(sessionId)
        daySessions.set(date, set)
      }
    }

    // 供应商合计 + 供应商完整日桶 + 供应商去重会话数（窗口内）
    const perDayProvider = isPlainObject(fold.perDayProvider) ? fold.perDayProvider : {}
    for (const [date, providers] of Object.entries(perDayProvider)) {
      if (!windowKeys.has(date) || !isPlainObject(providers)) continue
      for (const [provider, bucket] of Object.entries(providers)) {
        if (!isPlainObject(bucket)) continue
        const target = providerTotals.get(provider) || zeroTokenBucket()
        addTokenBucket(target, bucket)
        providerTotals.set(provider, target)

        let dayMap = providerDaily.get(provider)
        if (!dayMap) {
          dayMap = new Map()
          providerDaily.set(provider, dayMap)
        }
        const dayBucket = dayMap.get(date) || zeroTokenBucket()
        addTokenBucket(dayBucket, bucket)
        dayMap.set(date, dayBucket)

        if (sessionId !== null && tokenCount(bucket.requests) > 0) {
          const set = providerSessions.get(provider) || new Set()
          set.add(sessionId)
          providerSessions.set(provider, set)
          let sessionDayMap = providerDaySessions.get(provider)
          if (!sessionDayMap) {
            sessionDayMap = new Map()
            providerDaySessions.set(provider, sessionDayMap)
          }
          const daySet = sessionDayMap.get(date) || new Set()
          daySet.add(sessionId)
          sessionDayMap.set(date, daySet)
        }
      }
    }

    // 今天的小时桶（只有 todayKey 当天；稀疏 fold 里其它日期的小时直接忽略）
    const perHour = isPlainObject(fold.perHour) ? fold.perHour : {}
    for (const [hourKey, bucket] of Object.entries(perHour)) {
      if (!hourKey.startsWith(todayPrefix) || !isPlainObject(bucket)) continue
      const hour = hourKey.slice(todayPrefix.length)
      if (!/^\d{2}$/.test(hour) || Number(hour) > 23) continue
      const target = hourTotals.get(hour) || zeroTokenBucket()
      addTokenBucket(target, bucket)
      hourTotals.set(hour, target)
      if (tokenCount(bucket.requests) > 0 && sessionId !== null) {
        const set = hourSessions.get(hour) || new Set()
        set.add(sessionId)
        hourSessions.set(hour, set)
      }
    }

    // 供应商小时桶（同样只取今天）
    const perHourProvider = isPlainObject(fold.perHourProvider) ? fold.perHourProvider : {}
    for (const [hourKey, providers] of Object.entries(perHourProvider)) {
      if (!hourKey.startsWith(todayPrefix) || !isPlainObject(providers)) continue
      const hour = hourKey.slice(todayPrefix.length)
      if (!/^\d{2}$/.test(hour) || Number(hour) > 23) continue
      for (const [provider, bucket] of Object.entries(providers)) {
        if (!isPlainObject(bucket)) continue
        let hourMap = providerHourTotals.get(provider)
        if (!hourMap) {
          hourMap = new Map()
          providerHourTotals.set(provider, hourMap)
        }
        const hourBucket = hourMap.get(hour) || zeroTokenBucket()
        addTokenBucket(hourBucket, bucket)
        hourMap.set(hour, hourBucket)

        if (tokenCount(bucket.requests) > 0 && sessionId !== null) {
          let sessionHourMap = providerHourSessions.get(provider)
          if (!sessionHourMap) {
            sessionHourMap = new Map()
            providerHourSessions.set(provider, sessionHourMap)
          }
          const hourSet = sessionHourMap.get(hour) || new Set()
          hourSet.add(sessionId)
          sessionHourMap.set(hour, hourSet)
        }
      }
    }

    // 供应商模型榜 + 全供应商合并模型榜（都只取窗口内日期；每条带自己的日桶）
    const perDayProviderModel = isPlainObject(fold.perDayProviderModel) ? fold.perDayProviderModel : {}
    for (const [date, providers] of Object.entries(perDayProviderModel)) {
      if (!windowKeys.has(date) || !isPlainObject(providers)) continue
      for (const [provider, models] of Object.entries(providers)) {
        if (!isPlainObject(models)) continue
        let modelMap = providerModels.get(provider)
        if (!modelMap) {
          modelMap = new Map()
          providerModels.set(provider, modelMap)
        }
        for (const [model, bucket] of Object.entries(models)) {
          if (!isPlainObject(bucket)) continue
          let modelEntry = modelMap.get(model)
          if (!modelEntry) {
            modelEntry = { bucket: zeroTokenBucket(), days: new Map() }
            modelMap.set(model, modelEntry)
          }
          addTokenBucket(modelEntry.bucket, bucket)
          addDayPoint(modelEntry.days, date, bucket)

          const globalKey = provider + '\u0000' + model
          let globalEntry = globalModels.get(globalKey)
          if (!globalEntry) {
            globalEntry = { provider, model, bucket: zeroTokenBucket(), days: new Map() }
            globalModels.set(globalKey, globalEntry)
          }
          addTokenBucket(globalEntry.bucket, bucket)
          addDayPoint(globalEntry.days, date, bucket)
        }
      }
    }
  }

  const days = fillTokenDays(daily, todayKey, windowDays).map((day) => ({
    ...day,
    sessions: (daySessions.get(day.date) || new Set()).size,
  }))

  const providers = [...providerTotals.entries()].map(([provider, totals]) => ({
    provider,
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    reasoning: totals.reasoning,
    total: totals.total,
    requests: totals.requests,
    sessions: (providerSessions.get(provider) || new Set()).size,
    models: rankProviderModels(providerModels.get(provider) || new Map(), dates),
    days: fillProviderDays(providerDaily.get(provider), providerDaySessions.get(provider), dates),
    hours: fillHours(providerHourTotals.get(provider), providerHourSessions.get(provider)),
  }))
  providers.sort((left, right) => {
    if (right.total !== left.total) return right.total - left.total
    if (right.requests !== left.requests) return right.requests - left.requests
    return left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : 0
  })

  return {
    days,
    providers,
    models: rankGlobalModels(globalModels, dates),
    hours: fillHours(hourTotals, hourSessions),
  }
}

/** 空 tokens 块：30 天全 0；sessionQuery 不可用或扫描失败时用它兜底。 */
export function emptyTokenStats(now = Date.now()) {
  const today = localDayKey(now)
  return {
    generatedAt: new Date(now).toISOString(),
    timeZone: hostTimeZone(),
    today,
    weekStart: weekStartDate(now),
    windowDays: WINDOW_DAYS,
    scope: 'all-providers',
    days: fillTokenDays(null, today, WINDOW_DAYS),
    // 今天 24 小时（hour:"00".."23"，缺小时补 0）；历史日期不输出小时桶
    hours: fillHours(null, null),
    providers: [],
    models: [],
    scan: {
      sessions: 0,
      candidates: 0,
      scanned: 0,
      fromCache: 0,
      covered: 0,
      failed: 0,
      retired: 0,
      pending: 0,
      elapsedMs: 0,
      partial: false,
    },
  }
}

/* ------------------------------------------------------------------ *
 * snapshot 组装（纯函数）
 * ------------------------------------------------------------------ */

export function emptyOfficial(fetchedAt = new Date().toISOString()) {
  return { fetchedAt, range24h: null, range7d: null, range30d: null }
}

function sanitizeErrors(errors) {
  const list = Array.isArray(errors) ? errors : []
  const result = []
  for (const item of list) {
    if (!isPlainObject(item)) continue
    if (typeof item.source !== 'string' || typeof item.code !== 'string') continue
    result.push({
      source: item.source,
      code: item.code,
      message: typeof item.message === 'string' ? item.message : '',
    })
  }
  return result
}

/** provider 显示开关默认值（v0.9.2，契约 §8.5）：两个 provider 默认都显示。 */
function defaultVisibility() {
  return { ollama: true, opencode: true }
}

/**
 * 归一化显示开关：只有显式 false 才关闭；缺失 / 非布尔（含旧 host 没有该字段）都按
 * true 处理，并保证返回的是布尔值。返回新对象，避免各快照之间共享引用。
 */
function normalizeVisibility(value) {
  const source = isPlainObject(value) ? value : {}
  return { ollama: source.ollama !== false, opencode: source.opencode !== false }
}

/**
 * 组装 snapshot / refresh 的 value（契约第 3 节，version 1）。
 * 所有子块都有稳定默认值，保证浏览器端永远能按同一形状消费。
 */
export function buildSnapshot(parts = {}) {
  const now = typeof parts.now === 'number' ? parts.now : Date.now()
  const updatedAt = typeof parts.updatedAt === 'string' ? parts.updatedAt : new Date(now).toISOString()
  const key = isPlainObject(parts.key) ? parts.key : {}
  return {
    version: 1,
    updatedAt,
    cached: parts.cached === true,
    key: {
      source: typeof key.source === 'string' ? key.source : 'none',
      masked: typeof key.masked === 'string' ? key.masked : null,
    },
    limits: isPlainObject(parts.limits) ? parts.limits : emptyLimits(),
    official: isPlainObject(parts.official) ? parts.official : emptyOfficial(updatedAt),
    tokens: isPlainObject(parts.tokens) ? parts.tokens : emptyTokenStats(now),
    // v0.8 增量：OpenCode 块始终存在（旧 client 忽略未知字段；新 client 兼容旧 host 缺字段）。
    // 契约 §7.3：无 key / 失败时 fetchedAt 必须是 null（不同于 emptyOfficial 的 updatedAt 兜底）。
    opencode: isPlainObject(parts.opencode) ? parts.opencode : emptyOpenCode(),
    // v0.9.2 增量：provider 显示开关始终存在（旧 host 缺字段 → client 视为都 true）。
    visibility: normalizeVisibility(parts.visibility),
    errors: sanitizeErrors(parts.errors),
  }
}

/* ------------------------------------------------------------------ *
 * 持久化（$DSH_HOME/storages/ollama-statistical/）
 * ------------------------------------------------------------------ */

/** 与旧插件不同，这里不依赖 @deepseek-ai/dsh-home-paths，只用 DSH_HOME / homedir。 */
function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

function storageDir() {
  return join(resolveDshHome(), 'storages', STORAGE_DIRNAME)
}

function statePath() {
  return join(storageDir(), STATE_FILE)
}

function tokenCachePath() {
  return join(storageDir(), TOKEN_CACHE_FILE)
}

function ledgerPath() {
  return join(storageDir(), LEDGER_FILE)
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 把文件权限收紧到「仅当前用户可读写」。
 *
 * 平台差异（实测）：
 *  - POSIX：chmodSync(0o600) 就是契约承诺的 0600；
 *  - Windows：Node 的 fs mode 会被忽略，普通继承 ACL 下实测仍是 0666，
 *    因此额外 best-effort 调 `icacls /inheritance:r /grant:r <user>:(R,W)`
 *    去掉继承、只授权当前用户。失败静默（例如 icacls 不存在 / 路径被占用），
 *    不影响写盘本身；README 里已注明这是「尽力收紧」而非严格 0600。
 */
function tightenFilePermissions(filePath) {
  try {
    chmodSync(filePath, 0o600)
  } catch {
    /* Windows / 特殊文件系统上 chmod 可能无效，交给下面的 icacls */
  }
  if (process.platform !== 'win32') return
  const user = typeof process.env.USERNAME === 'string' ? process.env.USERNAME.trim() : ''
  if (user === '') return
  try {
    spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', user + ':(R,W)'], {
      windowsHide: true,
      timeout: 5000,
      stdio: 'ignore',
    })
  } catch {
    /* best effort：权限收紧失败不影响功能 */
  }
}

/**
 * 原子写：先写同目录临时文件再 rename，避免进程被杀时留下半截 JSON；
 * 写盘后尽力把权限收紧到 0600（POSIX chmod / Windows icacls）。
 * 返回 true 表示写盘成功；任何异常返回 false（调用方静默降级）。
 * 导出供单测直接验证成功/失败分支。
 */
export function writeJsonAtomic(filePath, value) {
  let tempPath = null
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    // 临时文件与目标同目录，rename 保持原子性；先收紧临时文件权限，
    // Windows rename 会保留文件自身的安全描述符，目标文件因此一起被收紧。
    tempPath = filePath + '.tmp-' + process.pid + '-' + Date.now()
    writeFileSync(tempPath, JSON.stringify(value), { mode: 0o600 })
    tightenFilePermissions(tempPath)
    renameSync(tempPath, filePath)
    return true
  } catch {
    if (tempPath !== null) {
      try {
        unlinkSync(tempPath)
      } catch {
        /* 清理失败无所谓，下次覆盖 */
      }
    }
    return false
  }
}

function createRuntime(ctx) {
  return {
    ctx,
    /**
     * 磁盘状态：{ version:1, manualKey?, opencodeManualKey?, opencodeDisabled?,
     *             visibility?, lastSnapshot?, lastSnapshotAt? }
     * visibility（v0.9.2）= provider 显示开关 { ollama:boolean, opencode:boolean }（默认都 true）
     * opencodeDisabled（v0.9.1）= 用户在页面上「移除 Key」后插件级停用 OpenCode：
     * 不解析任何来源的 OpenCode Key、不请求 usage、不读 opencode.db。
     */
    state: {
      version: 1,
      manualKey: null,
      opencodeManualKey: null,
      opencodeDisabled: false,
      visibility: defaultVisibility(),
      lastSnapshot: null,
      lastSnapshotAt: null,
    },
    /** 会话级 token 缓存：sessionId → { createdAt, fold }（内存 Map + 磁盘 token-cache.json） */
    tokenCache: new Map(),
    /** 最近一次采集结果：{ value, fetchedAt }（60s TTL） */
    snapshotCache: null,
    /** 采集去重：并发 snapshot 共享同一次采集 */
    inflight: null,
    /** 最近一次「成功完成采集」的时间（ms）：refresh 的 15s 最小间隔保护用 */
    lastCollectAt: 0,
    /**
     * 读取失败的会话记忆：sessionId → { at, message }（内存 + token-cache.json failures 字段）。
     * FAILURE_TTL_MS 内不再 readSession，直接计入 scan.failed；过期后重试一次。
     */
    scanFailures: new Map(),
    /**
     * 墓碑账本（内存 Map + 磁盘 ledger.json）：
     *  - known:   sessionId → { createdAt }，曾经成功统计过的会话，用于检测「消失」；
     *  - retired: sessionId → { createdAt, fold }，已从 listSessions 消失的会话墓碑，
     *             保留 fold 原样继续计入聚合（删除会话后 token 统计不缩水）。
     * token-cache 只是加速缓存，账本是事实来源，两者互不依赖。
     */
    ledger: { known: new Map(), retired: new Map() },
    ledgerDirty: false,
    /** 官方 429 冷却截止时间 */
    rateLimitedUntil: 0,
    cacheDirty: false,
    /**
     * 后台补齐状态：{ running, cancelled, plan, disposers:Set, yieldFinish }
     * plan = { sessionQuery, isLive, todayKey, sessionsTotal, candidateCount,
     *          coveredIds:Set, pending:[record], fromCache, scanned, failures, startedAt, deadlineAt }
     */
    warm: {
      running: false,
      cancelled: false,
      plan: null,
      disposers: new Set(),
      yieldFinish: null,
    },
  }
}

/** 载入 state/token-cache/ledger；导出供单测验证「旧版本缓存/账本被丢弃」。 */
export function loadPersisted(rt) {
  const state = readJsonFile(statePath())
  if (state && state.version === 1) {
    if (typeof state.manualKey === 'string' && state.manualKey.trim() !== '') {
      rt.state.manualKey = state.manualKey.trim()
    }
    // v0.8：OpenCode 手动 key 与 Ollama 手动 key 分开持久化（state.version 仍为 1）。
    if (typeof state.opencodeManualKey === 'string' && state.opencodeManualKey.trim() !== '') {
      rt.state.opencodeManualKey = state.opencodeManualKey.trim()
    }
    // v0.9.1：页面「移除 Key」的插件级停用标志（state.version 仍为 1）。
    if (state.opencodeDisabled === true) rt.state.opencodeDisabled = true
    // v0.9.2：provider 显示开关（旧 state 没有该字段 → 都 true）。
    rt.state.visibility = normalizeVisibility(state.visibility)
    if (isPlainObject(state.lastSnapshot) && state.lastSnapshot.version === 1) {
      rt.state.lastSnapshot = state.lastSnapshot
      // 显示开关是「当前设置」而不是历史采集数据：以 state.visibility 为准。
      rt.state.lastSnapshot.visibility = normalizeVisibility(rt.state.visibility)
      rt.state.lastSnapshotAt =
        typeof state.lastSnapshotAt === 'string'
          ? state.lastSnapshotAt
          : typeof state.lastSnapshot.updatedAt === 'string'
            ? state.lastSnapshot.updatedAt
            : null
    }
  }

  // token-cache v2 起 fold 用 perDayModel；旧版本直接丢弃，避免旧 fold（perModel）误用。
  const cache = readJsonFile(tokenCachePath())
  if (cache && cache.version === TOKEN_CACHE_VERSION && isPlainObject(cache.sessions)) {
    for (const [sessionId, entry] of Object.entries(cache.sessions)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (!isPlainObject(entry) || typeof entry.createdAt !== 'number' || !isPlainObject(entry.fold)) continue
      rt.tokenCache.set(sessionId, { createdAt: entry.createdAt, fold: entry.fold })
    }
  }
  // 读取失败记忆随缓存一起持久化（可选字段；旧文件没有也能正常加载）。
  if (cache && isPlainObject(cache.failures)) {
    const now = Date.now()
    for (const [sessionId, entry] of Object.entries(cache.failures)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (!isPlainObject(entry) || typeof entry.at !== 'number') continue
      if (now - entry.at >= FAILURE_TTL_MS) continue // 过期的不加载，下次自然重试
      rt.scanFailures.set(sessionId, {
        at: entry.at,
        message: typeof entry.message === 'string' ? entry.message : '会话日志读取失败',
      })
    }
  }

  // 墓碑账本与 token-cache 互不依赖：cache 是加速，ledger 是「删除会话后仍保留 token 贡献」的账。
  loadLedger(rt)
}

/** 清掉超过 FAILURE_TTL_MS 的失败记忆，避免 map / 磁盘无限增长。 */
function pruneScanFailures(rt, now = Date.now()) {
  let removed = 0
  for (const [sessionId, entry] of rt.scanFailures) {
    if (!isPlainObject(entry) || typeof entry.at !== 'number' || now - entry.at >= FAILURE_TTL_MS) {
      rt.scanFailures.delete(sessionId)
      removed += 1
    }
  }
  if (removed > 0) rt.cacheDirty = true
}

function persistState(rt) {
  writeJsonAtomic(statePath(), {
    version: 1,
    manualKey: rt.state.manualKey || undefined,
    opencodeManualKey: rt.state.opencodeManualKey || undefined,
    opencodeDisabled: rt.state.opencodeDisabled === true ? true : undefined,
    visibility: normalizeVisibility(rt.state.visibility),
    lastSnapshot: rt.state.lastSnapshot || undefined,
    lastSnapshotAt: rt.state.lastSnapshotAt || undefined,
  })
}

function persistTokenCache(rt) {
  pruneScanFailures(rt)
  if (!rt.cacheDirty) return
  const sessions = {}
  for (const [sessionId, entry] of rt.tokenCache) {
    sessions[sessionId] = { createdAt: entry.createdAt, fold: entry.fold }
  }
  const failures = {}
  for (const [sessionId, entry] of rt.scanFailures) {
    if (isPlainObject(entry)) failures[sessionId] = { at: entry.at, message: entry.message }
  }
  const written = writeJsonAtomic(tokenCachePath(), {
    version: TOKEN_CACHE_VERSION,
    updatedAt: new Date().toISOString(),
    sessions,
    failures,
  })
  if (written) rt.cacheDirty = false
}

/* ------------------------------------------------------------------ *
 * 墓碑账本（ledger.json）：
 * 会话日志被删除后，它贡献的 per-day token 不能从「今天/本周/自定义」里消失。
 * 账本记录 known（曾统计过的会话）与 retired（已从 listSessions 消失的会话 fold 墓碑），
 * 聚合时把 retired 的 fold 一起并入（aggregateTokenStats 仍按 30 天窗口过滤）。
 * ------------------------------------------------------------------ */

/** 读取账本；文件缺失/损坏/版本不符 → 当作空账本继续（不报错）。导出供单测。 */
export function loadLedger(rt) {
  const raw = readJsonFile(ledgerPath())
  if (!raw || raw.version !== LEDGER_VERSION) return { loaded: false, known: 0, retired: 0 }
  let knownCount = 0
  let retiredCount = 0
  if (isPlainObject(raw.known)) {
    for (const [sessionId, entry] of Object.entries(raw.known)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (!isPlainObject(entry) || typeof entry.createdAt !== 'number') continue
      rt.ledger.known.set(sessionId, { createdAt: entry.createdAt })
      knownCount += 1
    }
  }
  if (isPlainObject(raw.retired)) {
    for (const [sessionId, entry] of Object.entries(raw.retired)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (!isPlainObject(entry) || typeof entry.createdAt !== 'number' || !isPlainObject(entry.fold)) continue
      rt.ledger.retired.set(sessionId, { createdAt: entry.createdAt, fold: entry.fold })
      retiredCount += 1
    }
  }
  return { loaded: true, known: knownCount, retired: retiredCount }
}

/** 账本按需落盘（只在有变更时写）；写失败静默（writeJsonAtomic 返回 false），不影响主流程。导出供单测。 */
export function persistLedger(rt) {
  if (!rt || !rt.ledgerDirty) return false
  const known = {}
  for (const [sessionId, entry] of rt.ledger.known) {
    if (isPlainObject(entry)) known[sessionId] = { createdAt: entry.createdAt }
  }
  const retired = {}
  for (const [sessionId, entry] of rt.ledger.retired) {
    if (isPlainObject(entry)) retired[sessionId] = { createdAt: entry.createdAt, fold: entry.fold }
  }
  const written = writeJsonAtomic(ledgerPath(), { version: LEDGER_VERSION, known, retired })
  if (written) rt.ledgerDirty = false
  return written
}

/** retired 的 fold 是否还有窗口内的日期（没有就剪掉，避免窗口滚动后账本永久残留）。 */
function foldTouchesWindow(fold, windowKeys) {
  if (!(windowKeys instanceof Set)) return true // 无法判定时保守保留
  if (!isPlainObject(fold)) return false
  const perDay = isPlainObject(fold.perDay) ? fold.perDay : {}
  for (const date of Object.keys(perDay)) {
    if (windowKeys.has(date)) return true
  }
  return false
}

/**
 * 维护墓碑账本（纯函数，导出供单测）：
 *  1. 本次 covered 的会话写入 known；若它曾退休（会话恢复/回收站还原）→ 删 retired，避免双计；
 *  2. 会话重新出现在 listSessions.currentIds（即使本次还没扫到）→ 删 retired（不再算删除）；
 *  3. known 里已从 listSessions 消失的会话 → fold 取 tokenCache，其次已有 retired fold，
 *     有则移入 retired（保留 createdAt）并从 known / tokenCache 删除；
 *  4. 修剪：createdAt < candidateMinMs 的 known/retired；retired 的 fold 无窗口内日期也删。
 *
 * options: { known, retired, tokenCache: Map, currentIds: Set, covered: [{id,createdAt}],
 *            candidateMinMs, windowKeys: Set }
 * 返回 { changed, retiredFolds: [{id, fold}], retiredCount }
 */
export function reconcileLedger(options = {}) {
  const known = options.known instanceof Map ? options.known : new Map()
  const retired = options.retired instanceof Map ? options.retired : new Map()
  const tokenCache = options.tokenCache instanceof Map ? options.tokenCache : new Map()
  const currentIds = options.currentIds instanceof Set ? options.currentIds : new Set()
  const covered = Array.isArray(options.covered) ? options.covered : []
  const candidateMinMs = readFiniteNumber(options.candidateMinMs)
  const windowKeys = options.windowKeys instanceof Set ? options.windowKeys : null
  let changed = false

  // 1) 本次 covered：写 known；曾退休的会话恢复 → 删墓碑
  for (const item of covered) {
    if (!isPlainObject(item) || typeof item.id !== 'string') continue
    if (typeof item.createdAt === 'number') {
      const existing = known.get(item.id)
      if (!isPlainObject(existing) || existing.createdAt !== item.createdAt) changed = true
      known.set(item.id, { createdAt: item.createdAt })
    }
    if (retired.delete(item.id)) changed = true
  }

  // 2) 会话重新出现在 listSessions（即使还没扫到）→ 不再算删除
  for (const sessionId of [...retired.keys()]) {
    if (currentIds.has(sessionId)) {
      retired.delete(sessionId)
      changed = true
    }
  }

  // 3) known 里已消失的会话 → 移入 retired（保留 fold，token 贡献不缩水）
  for (const [sessionId, entry] of [...known]) {
    if (currentIds.has(sessionId)) continue
    const cached = tokenCache.get(sessionId)
    const fold = cached && isPlainObject(cached.fold) ? cached.fold : retired.get(sessionId)?.fold ?? null
    if (isPlainObject(fold)) retired.set(sessionId, { createdAt: entry.createdAt, fold })
    known.delete(sessionId)
    tokenCache.delete(sessionId)
    changed = true
  }

  // 4) 修剪：窗口外 createdAt；retired 的 fold 无窗口内日期
  if (candidateMinMs !== null) {
    for (const [sessionId, entry] of [...known]) {
      if (!isPlainObject(entry) || !(entry.createdAt >= candidateMinMs)) {
        known.delete(sessionId)
        changed = true
      }
    }
    for (const [sessionId, entry] of [...retired]) {
      if (
        !isPlainObject(entry) ||
        !(entry.createdAt >= candidateMinMs) ||
        !foldTouchesWindow(entry.fold, windowKeys)
      ) {
        retired.delete(sessionId)
        changed = true
      }
    }
  }

  const retiredFolds = []
  for (const [id, entry] of retired) {
    if (isPlainObject(entry) && isPlainObject(entry.fold)) retiredFolds.push({ id, fold: entry.fold })
  }
  return { changed, retiredFolds, retiredCount: retiredFolds.length }
}

/* ------------------------------------------------------------------ *
 * key 的真实来源（注入给 resolveApiKey）
 * ------------------------------------------------------------------ */

function readLocalCliToken() {
  const filePath = join(homedir(), '.ollama', 'auth.json')
  const parsed = readJsonFile(filePath)
  if (parsed && typeof parsed.token === 'string' && parsed.token.trim() !== '') {
    return parsed.token.trim()
  }
  return null
}

function runtimeKeySources(rt) {
  return {
    resolveCredential: async () => {
      const ctx = rt.ctx
      if (!ctx || typeof ctx.get !== 'function') return null
      const service = ctx.get('credentials')
      if (!service || typeof service.resolve !== 'function') return null
      const resolved = await service.resolve(KEY_REF)
      return resolved && typeof resolved.value === 'string' ? resolved.value : null
    },
    env: () => process.env.OLLAMA_API_KEY,
    readLocalToken: () => readLocalCliToken(),
    readManualKey: () => rt.state.manualKey,
  }
}

/* ------------------------------------------------------------------ *
 * OpenCode key 来源（v0.8 增量，契约 §7.1）
 * ------------------------------------------------------------------ */

/**
 * OpenCode 数据文件候选路径（按契约顺序、去重）：
 *  显式 env（OPENCODE_AUTH_PATH / OPENCODE_DB_PATH）
 *  → $XDG_DATA_HOME/opencode/<file>
 *  → ~/.local/share/opencode/<file>
 *  → %LOCALAPPDATA%/opencode/<file>
 * 空字符串一律忽略（不把空值当路径，也不把空 HOME 拼成相对路径）。
 */
function openCodeFileCandidates(env, home, explicitName, fileName) {
  const environment = isPlainObject(env) ? env : process.env
  const homeDir = normalizeKey(home) === null ? homedir() : String(home).trim()
  const candidates = []
  const push = (value) => {
    const normalized = normalizeKey(value)
    if (normalized === null || candidates.includes(normalized)) return
    candidates.push(normalized)
  }
  push(environment[explicitName])
  const xdgDataHome = normalizeKey(environment.XDG_DATA_HOME)
  if (xdgDataHome !== null) push(join(xdgDataHome, 'opencode', fileName))
  push(join(homeDir, '.local', 'share', 'opencode', fileName))
  const localAppData = normalizeKey(environment.LOCALAPPDATA)
  if (localAppData !== null) push(join(localAppData, 'opencode', fileName))
  return candidates
}

/** OpenCode CLI 登录文件（auth.json）候选路径；导出供单测校验路径顺序。 */
export function resolveOpenCodeAuthPaths(env = process.env, home = homedir()) {
  return openCodeFileCandidates(env, home, 'OPENCODE_AUTH_PATH', 'auth.json')
}

/**
 * auth.json 里的 OpenCode key：opencode-go.key 优先，其次 opencode.key。
 * entry 支持 { type:'api', key }（类型不强制，只看 key 字段）或裸字符串。
 */
function extractOpenCodeAuthKey(parsed) {
  if (!isPlainObject(parsed)) return null
  for (const ref of ['opencode-go', 'opencode']) {
    const entry = parsed[ref]
    const candidate = isPlainObject(entry) ? normalizeKey(entry.key) : normalizeKey(entry)
    if (candidate !== null) return candidate
  }
  return null
}

/**
 * 读取 opencode CLI 登录文件里的 key（只读，不发网络）。
 * options: { env?, home? } 仅供单测注入临时目录；默认读真实 process.env / homedir()。
 * 文件缺失 / 损坏 / 没有 opencode(-go) key → null。
 */
export function readOpenCodeAuthToken(options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env
  const home = normalizeKey(options.home) === null ? homedir() : String(options.home).trim()
  for (const filePath of resolveOpenCodeAuthPaths(env, home)) {
    const parsed = readJsonFile(filePath)
    if (!isPlainObject(parsed)) continue
    const key = extractOpenCodeAuthKey(parsed)
    if (key !== null) return key
  }
  return null
}

/**
 * 按契约优先级解析 OpenCode key：manual → credentials → env → local-cli。
 * 与 Ollama 不同：**manual 最高**，方便用手动 Key 覆盖 opencode CLI 里已过期的 key；
 * 清除手动 Key 后自动回退到其余来源。
 *
 * sources 是注入点（单测用 stub 覆盖，不读真实凭证）：
 *  - readManualKey: () => string|null                    （state.opencodeManualKey）
 *  - resolveCredential: async () => string|{value}|null  （DSH 凭证库）
 *  - env: string | () => string|null                     （OPENCODE_GO_API_KEY / OPENCODE_API_KEY）
 *  - readLocalToken: () => string|null                   （~/.local/share/opencode/auth.json）
 * 每个来源单独 try/catch：某个来源抛错不会阻断后面的来源；trim 后为空视为不存在。
 */
export async function resolveOpenCodeKey(sources = {}) {
  const entries = [
    ['manual', 'manual', sources.readManualKey],
    ['credentials', 'credentials', sources.resolveCredential],
    ['env', 'env', sources.env],
    ['local-cli', 'localCli', sources.readLocalToken],
  ]
  const presence = { credentials: false, env: false, localCli: false, manual: false }
  let chosen = null
  for (const [source, presenceKey, producer] of entries) {
    let raw = null
    try {
      raw = typeof producer === 'function' ? await producer() : producer
    } catch {
      raw = null
    }
    // 凭证服务返回 { value }，其余来源返回字符串；两种都接受。
    const candidate = normalizeKey(isPlainObject(raw) ? raw.value : raw)
    if (candidate === null) continue
    presence[presenceKey] = true
    if (chosen === null) chosen = { key: candidate, source }
  }
  if (chosen === null) return { key: null, source: 'none', sources: presence }
  return { key: chosen.key, source: chosen.source, sources: presence }
}

/**
 * 运行时的 OpenCode key 来源（注入给 resolveOpenCodeKey）：
 *  - credentials：ctx.get('credentials').resolve('OPENCODE_API_KEY') → ('OPENCODE_GO_API_KEY')；
 *  - env：OPENCODE_GO_API_KEY，其次 OPENCODE_API_KEY；
 *  - local-cli：opencode CLI 登录文件；
 *  - manual：state.opencodeManualKey（最高优先）。
 */
function runtimeOpenCodeKeySources(rt) {
  return {
    resolveCredential: async () => {
      const ctx = rt.ctx
      if (!ctx || typeof ctx.get !== 'function') return null
      const service = ctx.get('credentials')
      if (!service || typeof service.resolve !== 'function') return null
      for (const ref of OPENCODE_KEY_REFS) {
        try {
          const resolved = await service.resolve(ref)
          const value = resolved && typeof resolved.value === 'string' ? resolved.value : null
          if (normalizeKey(value) !== null) return value
        } catch {
          /* 某个凭据不存在 / 凭证服务异常 → 继续尝试下一个引用 */
        }
      }
      return null
    },
    env: () => process.env.OPENCODE_GO_API_KEY || process.env.OPENCODE_API_KEY,
    readLocalToken: () => readOpenCodeAuthToken(),
    readManualKey: () => rt.state.opencodeManualKey,
  }
}

/**
 * best-effort 删除 DSH 凭证库里的 OpenCode Key 记录（v0.9.1 页面「移除 Key」）。
 * 只删 DSH 凭证记录，环境变量 / opencode CLI 登录文件不删除——它们由
 * state.opencodeDisabled 标志阻断。
 *  - DSH 0.4.x 起 CredentialProvider 区分 CredentialRef（unset）与 CredentialKey（deleteRecord），
 *    因此优先调用 service.unset(ref)；
 *  - 兼容旧版 DSH：若不存在 unset，则退回 service.deleteRecord(ref)。
 * 两者都不存在或调用抛错时静默忽略（不能影响 clear-key 的成功语义）。
 */
async function deleteOpenCodeCredentialRecords(rt) {
  const ctx = rt && rt.ctx
  if (!ctx || typeof ctx.get !== 'function') return
  let service = null
  try {
    service = ctx.get('credentials')
  } catch {
    service = null
  }
  if (!service) return
  const removeFn =
    typeof service.unset === 'function'
      ? (ref) => service.unset(ref)
      : typeof service.deleteRecord === 'function'
        ? (ref) => service.deleteRecord(ref)
        : null
  if (removeFn === null) return
  for (const ref of OPENCODE_KEY_REFS) {
    try {
      await removeFn(ref)
    } catch {
      /* best effort：某个记录删除失败不影响「已移除」状态 */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 官方 HTTP 请求（20s 超时 + 错误分类）
 * ------------------------------------------------------------------ */

/**
 * GET 一个 Ollama 官方接口。
 * 成功 → { ok:true, json }
 * 失败 → { ok:false, code, message, status, retryAfterMs? }，code 与契约错误码一致：
 *   unauthorized / rate-limit / network / http / internal。
 * 导出供单测用 stub fetch 覆盖 429/超时/非 JSON 等分支。
 */
export async function requestJson(url, key) {
  let response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + key,
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (error) {
    const errorName = error && error.name
    const message =
      errorName === 'TimeoutError' || errorName === 'AbortError'
        ? '请求 Ollama 超时（' + FETCH_TIMEOUT_MS + 'ms）'
        : '请求 Ollama 失败：' + describeError(error)
    return { ok: false, code: 'network', message, status: null }
  }

  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
  let text
  try {
    text = await response.text()
  } catch (error) {
    return {
      ok: false,
      code: 'network',
      message: '读取 Ollama 响应失败：' + describeError(error),
      status: response.status,
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'unauthorized',
      message: 'Ollama 拒绝了该 API Key（HTTP ' + response.status + '），请检查 OLLAMA_API_KEY 是否有效。',
      status: response.status,
    }
  }
  if (response.status === 429) {
    const seconds = retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000)
    return {
      ok: false,
      code: 'rate-limit',
      message:
        'Ollama 接口限流（HTTP 429）' + (seconds === null ? '' : '，请等待约 ' + seconds + ' 秒'),
      status: 429,
      retryAfterMs: retryAfterMs === null ? DEFAULT_RATE_LIMIT_COOLDOWN_MS : retryAfterMs,
    }
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      code: 'http',
      message: 'Ollama 接口返回 HTTP ' + response.status,
      status: response.status,
    }
  }

  try {
    return { ok: true, json: JSON.parse(text), status: response.status }
  } catch {
    return { ok: false, code: 'internal', message: 'Ollama 返回的不是合法 JSON', status: response.status }
  }
}

/* ------------------------------------------------------------------ *
 * 采集：官方数据 + 本机 token
 * ------------------------------------------------------------------ */

/** 导出供单测（stub fetch 验证 429 冷却窗口）。now 可注入时钟以固定今天/周/月窗口。 */
export async function collectOfficial(rt, key, now = Date.now()) {
  // 「今天 / 本周 / 本月」展示窗口（UTC 日期）：官方只有滚动 24h/7d/30d 桶，但今天（UTC
  // 00:00→现在，≤24 个小时桶）必在 24h 桶内、本周（UTC 周一→今天，≤7 天）必在 7d 桶内、
  // 本月（UTC 1 日→今天，≤31 天）必在 30d 桶内，重过滤即可，无需多发请求。
  // 用 UTC 日界是因为官方小时/日桶就是 UTC 界（窗口与桶边界严格对齐，不差天），且官方
  // 周限额 resets_at 也在 UTC 周一 00:00 ——「本周请求数」即当前官方配额周期内的请求数。
  const nowDate = now instanceof Date ? now : new Date(now)
  const todayUtcKey = utcDayKey(nowDate)
  const rangeWindows = {
    '24h': new Set([todayUtcKey]),
    '7d': new Set(utcDateKeysFrom(utcWeekStartDate(nowDate), todayUtcKey)),
    '30d': new Set(utcDateKeysFrom(utcMonthStartDate(nowDate), todayUtcKey)),
  }
  // balance 与 24h/7d/30d usage 并行发（契约要求），4 个请求远低于 10/分钟限流。
  const [balance, usage24h, usage7d, usage30d] = await Promise.all([
    requestJson(BALANCE_URL, key),
    requestJson(USAGE_URL + '?range=24h', key),
    requestJson(USAGE_URL + '?range=7d', key),
    requestJson(USAGE_URL + '?range=30d', key),
  ])

  const errors = []
  let maxRetryAfterMs = 0
  const noteFailure = (source, failure) => {
    errors.push({ source, code: failure.code, message: failure.message })
    if (typeof failure.retryAfterMs === 'number' && failure.retryAfterMs > maxRetryAfterMs) {
      maxRetryAfterMs = failure.retryAfterMs
    }
  }

  let limits = emptyLimits()
  if (balance.ok) {
    try {
      limits = parseBalance(balance.json)
    } catch (error) {
      errors.push({ source: 'balance', code: 'internal', message: describeError(error) })
    }
  } else {
    noteFailure('balance', balance)
  }

  const official = emptyOfficial(new Date().toISOString())
  const ranges = [
    ['range24h', usage24h, 'usage24h', '24h'],
    ['range7d', usage7d, 'usage7d', '7d'],
    ['range30d', usage30d, 'usage30d', '30d'],
  ]
  for (const [slot, result, source, range] of ranges) {
    if (!result.ok) {
      noteFailure(source, result)
      continue
    }
    try {
      official[slot] = aggregateOfficialUsage(result.json, range, rangeWindows[range] || null)
    } catch (error) {
      errors.push({ source, code: 'internal', message: describeError(error) })
    }
  }

  // 命中 429 时记下冷却窗口，后续 snapshot 在冷却期内直接走缓存，避免继续打官方接口。
  if (maxRetryAfterMs > 0) {
    rt.rateLimitedUntil = Math.max(rt.rateLimitedUntil, Date.now() + maxRetryAfterMs)
  }

  // 四个官方请求全部因为网络异常失败 → 视为“无网络”，交给调用方回退到 lastSnapshot
  // （契约第 3 节：snapshot 无网络时返回 lastSnapshot + cached:true + errors 说明）。
  const allNetworkFailed =
    balance.ok === false &&
    balance.code === 'network' &&
    usage24h.ok === false &&
    usage24h.code === 'network' &&
    usage7d.ok === false &&
    usage7d.code === 'network' &&
    usage30d.ok === false &&
    usage30d.code === 'network'

  return { limits, official, errors, allNetworkFailed }
}

/* ------------------------------------------------------------------ *
 * OpenCode：Go 额度解析 / 请求 + 本机 opencode CLI 用量（v0.8 增量，契约 §7）
 * ------------------------------------------------------------------ */

/** OpenCode Go 的三个额度窗口（顺序即契约顺序）。 */
const OPENCODE_WINDOW_NAMES = ['rolling', 'weekly', 'monthly']

/** 可注入的时钟：Date / 毫秒数 / 数字字符串；非法值退回当前时间。 */
function readNowMs(input) {
  const value = input instanceof Date ? input.getTime() : readFiniteNumber(input)
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now()
}

function readWindowDays(input) {
  const value = readFiniteNumber(input)
  return value === null ? OPENCODE_WINDOW_DAYS : Math.max(1, Math.floor(value))
}

/** USD 金额四舍五入到 6 位小数（契约 §7.3 costUsd）。 */
function roundUsd(value) {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 1e6) / 1e6
}

/**
 * 无 OpenCode 数据时的稳定形状（契约 §7.3，字段始终存在）。
 * fetchedAt 与 emptyOfficial 的语义一致：调用方可传入本次快照时间作为兜底；
 * 采集结果里的「无 key / 失败」由调用方保持 null（契约要求）。
 */
export function emptyOpenCode(fetchedAt = null) {
  return {
    configured: false,
    key: { source: 'none', masked: null },
    kind: 'none',
    fetchedAt: typeof fetchedAt === 'string' && fetchedAt.trim() !== '' ? fetchedAt : null,
    note: null,
    usage: null,
    local: null,
    // v0.9.1（契约 §8.4）：true = 用户在页面上移除了 OpenCode Key（插件级停用）。
    disabled: false,
  }
}

/** 单个窗口：percent 是「已用百分比」（0..100，不是 0..1 分数）。 */
function parseOpenCodeWindow(raw, nowMs) {
  if (!isPlainObject(raw)) return null
  const hasPercent = raw.percent !== undefined || raw.usagePercent !== undefined
  const hasStatus = raw.status !== undefined
  const hasReset = raw.resetsAt !== undefined || raw.resetInSec !== undefined
  // 空对象 / 完全没有可用字段 → 视为没有该窗口（契约：三个都 null 时 kind=none）。
  if (!hasPercent && !hasStatus && !hasReset) return null
  const percent = readFiniteNumber(hasPercent ? (raw.percent !== undefined ? raw.percent : raw.usagePercent) : null)
  const usedPercent = percent === null ? null : roundPercent(percent)
  const status = typeof raw.status === 'string' && raw.status.trim() !== '' ? raw.status.trim() : null
  const resetsAt = parseOpenCodeResetAt(raw, nowMs)
  // 字段全空（例如 { percent:null }）也算没有该窗口。
  if (status === null && usedPercent === null && resetsAt === null) return null
  return {
    status,
    usedPercent,
    remainingPercent: usedPercent === null ? null : roundPercent(100 - usedPercent),
    resetsAt,
  }
}

/** 重置时间：优先原样透传 resetsAt（ISO 字符串）；其次 resetInSec 换算成 fetchedAt + N 秒。 */
function parseOpenCodeResetAt(raw, nowMs) {
  if (typeof raw.resetsAt === 'string' && raw.resetsAt.trim() !== '') return raw.resetsAt
  const resetInSec = readFiniteNumber(raw.resetInSec)
  if (resetInSec !== null && resetInSec >= 0) return new Date(nowMs + resetInSec * 1000).toISOString()
  return null
}

/**
 * 解析 GET https://opencode.ai/zen/go/v1/usage（契约 §7.1）。
 *  - 新形状 { usage: { rolling, weekly, monthly } }；
 *  - 旧形状 { windows: [{ name, status, percent|usagePercent, resetsAt|resetInSec }] }；
 * 返回 { kind:'go'|'none', usage:{rolling,weekly,monthly}|null, note:string|null }：
 *  - 至少一个非空窗口 → kind='go'（percent clamp 0..100 并保留 2 位小数；
 *    缺 percent 时两个 percent 为 null，但保留 status / resetsAt）；
 *  - 200 但没有任何窗口 → kind='none' + note（Zen 按量计费没有官方额度接口）。
 * 非对象 / 非法 JSON 抛错，由调用方转成 errors[] 的 internal。
 */
export function parseOpenCodeUsage(body, now = Date.now()) {
  const nowMs = readNowMs(now)
  let json = body
  if (typeof body === 'string') {
    try {
      json = JSON.parse(body)
    } catch {
      throw new Error('OpenCode usage 响应不是合法 JSON')
    }
  }
  if (!isPlainObject(json)) throw new Error('OpenCode usage 响应格式异常（不是 JSON 对象）')

  const windows = { rolling: null, weekly: null, monthly: null }
  if (isPlainObject(json.usage)) {
    for (const name of OPENCODE_WINDOW_NAMES) {
      windows[name] = parseOpenCodeWindow(json.usage[name], nowMs)
    }
  }
  // 旧形状兼容：windows 数组里的条目只在对应窗口还没被新形状填充时生效。
  if (Array.isArray(json.windows)) {
    for (const item of json.windows) {
      if (!isPlainObject(item)) continue
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!OPENCODE_WINDOW_NAMES.includes(name)) continue
      if (windows[name] !== null) continue
      windows[name] = parseOpenCodeWindow(item, nowMs)
    }
  }

  const present = OPENCODE_WINDOW_NAMES.some((name) => windows[name] !== null)
  if (!present) return { kind: 'none', usage: null, note: OPENCODE_EMPTY_USAGE_NOTE }
  return { kind: 'go', usage: windows, note: null }
}

/** 401/403 的错误体：优先取 { error:{ message } }，没有则给中文兜底。 */
function readOpenCodeUpstreamMessage(text) {
  if (typeof text === 'string' && text.trim() !== '') {
    try {
      const parsed = JSON.parse(text)
      if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
        const message = parsed.error.message
        if (typeof message === 'string' && message.trim() !== '') return message.trim()
      }
    } catch {
      /* 非 JSON 错误体：忽略，用下面的兜底文案 */
    }
  }
  return '无上游错误说明'
}

/**
 * GET OpenCode Go 额度接口（Bearer，20s 超时）。
 * 成功 → { ok:true, json, status }
 * 失败 → { ok:false, code, message, status, retryAfterMs? }，错误码与契约一致：
 *   unauthorized / rate-limit / network / http / internal。
 * 401/403 追加中文操作提示（实测过期 key 的 code 是 api_key_expired）；
 * 429 解析 Retry-After；其它非 2xx → http；非 JSON → internal；网络/超时 → network。
 * 导出供单测 stub fetch 覆盖各分支。
 */
export async function requestOpenCodeUsage(key) {
  let response
  try {
    response = await fetch(OPENCODE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + key,
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (error) {
    const errorName = error && error.name
    const message =
      errorName === 'TimeoutError' || errorName === 'AbortError'
        ? '请求 OpenCode 超时（' + FETCH_TIMEOUT_MS + 'ms）'
        : '请求 OpenCode 失败：' + describeError(error)
    return { ok: false, code: 'network', message, status: null }
  }

  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
  let text
  try {
    text = await response.text()
  } catch (error) {
    return {
      ok: false,
      code: 'network',
      message: '读取 OpenCode 响应失败：' + describeError(error),
      status: response.status,
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'unauthorized',
      message:
        'OpenCode API Key 已失效或被拒绝（HTTP ' +
        response.status +
        '）：' +
        readOpenCodeUpstreamMessage(text) +
        '；请在 OpenCode Console 重新创建 Key。',
      status: response.status,
    }
  }
  if (response.status === 429) {
    const seconds = retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000)
    return {
      ok: false,
      code: 'rate-limit',
      message:
        'OpenCode 接口限流（HTTP 429）' + (seconds === null ? '' : '，请等待约 ' + seconds + ' 秒'),
      status: 429,
      retryAfterMs: retryAfterMs === null ? DEFAULT_RATE_LIMIT_COOLDOWN_MS : retryAfterMs,
    }
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      code: 'http',
      message: 'OpenCode 接口返回 HTTP ' + response.status,
      status: response.status,
    }
  }

  try {
    return { ok: true, json: JSON.parse(text), status: response.status }
  } catch {
    return { ok: false, code: 'internal', message: 'OpenCode 返回的不是合法 JSON', status: response.status }
  }
}

/**
 * 本机 opencode.db 路径：$OPENCODE_DB_PATH → $XDG_DATA_HOME/opencode/opencode.db
 * → ~/.local/share/opencode/opencode.db → %LOCALAPPDATA%/opencode/opencode.db。
 * 返回第一个存在的路径，否则 null（DB 不存在不算错误）。
 */
export function resolveOpenCodeDbPath(env = process.env, home = homedir()) {
  for (const candidate of openCodeFileCandidates(env, home, 'OPENCODE_DB_PATH', 'opencode.db')) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* 路径不可访问：继续尝试下一个候选 */
    }
  }
  return null
}

/** 消息行的 data 字段：对象 / JSON 字符串 / BLOB（Uint8Array）都接受，非法返回 null。 */
function readOpenCodeMessageData(row) {
  if (!isPlainObject(row)) return null
  const raw = row.data
  if (isPlainObject(raw)) return raw
  const parseText = (text) => {
    if (typeof text !== 'string' || text.trim() === '') return null
    try {
      const parsed = JSON.parse(text)
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  if (typeof raw === 'string') return parseText(raw)
  if (raw instanceof Uint8Array) {
    try {
      return parseText(new TextDecoder().decode(raw))
    } catch {
      return null
    }
  }
  return null
}

/**
 * opencode 消息里的 token 口径（契约 §7.1）：
 *  - input/output/cacheRead/cacheWrite/reasoning 缺失或负数按 0；
 *  - total = tokens.total（存在且 >= 0），否则 input+output+cacheRead+cacheWrite，
 *    **不加 reasoning**（opencode 的 reasoning 已含在 output 里，避免重复）。
 */
function readOpenCodeTokens(data) {
  const tokens = isPlainObject(data && data.tokens) ? data.tokens : {}
  const cache = isPlainObject(tokens.cache) ? tokens.cache : {}
  const input = tokenCount(tokens.input)
  const output = tokenCount(tokens.output)
  const cacheRead = tokenCount(cache.read !== undefined ? cache.read : tokens.cacheRead)
  const cacheWrite = tokenCount(cache.write !== undefined ? cache.write : tokens.cacheWrite)
  const reasoning = tokenCount(tokens.reasoning)
  const declared = readFiniteNumber(tokens.total)
  const total =
    declared === null || declared < 0 ? input + output + cacheRead + cacheWrite : tokenCount(declared)
  return { input, output, cacheRead, cacheWrite, reasoning, total }
}

function readOpenCodeLabel(value) {
  const label = normalizeKey(value)
  return label === null ? UNKNOWN_LABEL : label
}

/** 本机用量日桶（costUsd 内部保留原始精度，输出时统一四舍五入 6 位）。 */
function createOpenCodeDayBucket(date) {
  return {
    date,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    requests: 0,
    sessions: 0,
    costUsd: 0,
  }
}

/** 本机用量小时桶（v0.9.3，契约 §8.6；costUsd 内部原始精度，输出四舍五入 6 位）。 */
function createOpenCodeHourBucket(hour) {
  return {
    hour,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    requests: 0,
    costUsd: 0,
  }
}

/**
 * 聚合本机 opencode CLI 的消息（纯函数，契约 §7.3 local 形状）：
 *  - rows: [{ sessionId, timeCreated, data }]（data 可为对象或 JSON 字符串）；
 *  - 只统计 data.role === 'assistant'；
 *  - 日界 = Host 本地时区（localDayKey），周一开始（weekStartDate），月从 1 日；
 *  - days 固定输出 windowDays 条升序完整桶（末日 = today），窗口外的行忽略；
 *  - hours（v0.9.3，契约 §8.6）固定输出今天本地 00..23 共 24 条完整小时桶（zero-filled）；
 *  - totals.today/week/month 是窗口内对应日历区间的合计（sessions 为窗口内去重会话数）；
 *  - models 按 providerID/modelID 分组、total 降序 top10（不合并「其余」）；
 *  - scan.messages = 传入行数，scan.matched = 计入的 assistant 行数。
 * 非法 / 缺失行一律忽略，绝不抛错。
 */
export function aggregateOpenCodeMessages(rows, now = Date.now(), windowDays = OPENCODE_WINDOW_DAYS) {
  const nowMs = readNowMs(now)
  const spanDays = readWindowDays(windowDays)
  const dates = tokenWindowDates(nowMs, spanDays)
  const dateSet = new Set(dates)
  const today = dates[dates.length - 1]
  const nowDate = new Date(nowMs)
  const weekStart = weekStartDate(nowMs)
  const monthStart = localDayKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1))

  const dayMap = new Map()
  for (const date of dates) dayMap.set(date, createOpenCodeDayBucket(date))
  // v0.9.3：今天的小时桶（24 条，先全部 zero-filled）。
  const hourMap = new Map()
  for (let index = 0; index < 24; index += 1) {
    const hour = String(index).padStart(2, '0')
    hourMap.set(hour, createOpenCodeHourBucket(hour))
  }
  const daySessions = new Map()
  const modelMap = new Map()
  const list = Array.isArray(rows) ? rows : []
  let matched = 0

  for (const row of list) {
    const data = readOpenCodeMessageData(row)
    if (data === null || data.role !== 'assistant') continue
    const timeCreated = readFiniteNumber(
      row.timeCreated !== undefined ? row.timeCreated : row.time_created,
    )
    if (timeCreated === null) continue
    const createdAt = new Date(timeCreated)
    let date
    try {
      date = localDayKey(createdAt)
    } catch {
      continue
    }
    const bucket = dayMap.get(date)
    if (bucket === undefined || !dateSet.has(date)) continue

    const tokens = readOpenCodeTokens(data)
    bucket.input += tokens.input
    bucket.output += tokens.output
    bucket.cacheRead += tokens.cacheRead
    bucket.cacheWrite += tokens.cacheWrite
    bucket.reasoning += tokens.reasoning
    bucket.total += tokens.total
    bucket.requests += 1
    const cost = readFiniteNumber(data.cost)
    const costValue = cost === null || cost < 0 ? 0 : cost
    bucket.costUsd += costValue

    // v0.9.3：今天的小时桶（local.hours）——与 days 同口径，同一条消息只累加一次。
    if (date === today) {
      const hourKey = String(createdAt.getHours()).padStart(2, '0')
      const hourBucket = hourMap.get(hourKey)
      if (hourBucket !== undefined) {
        hourBucket.input += tokens.input
        hourBucket.output += tokens.output
        hourBucket.cacheRead += tokens.cacheRead
        hourBucket.cacheWrite += tokens.cacheWrite
        hourBucket.reasoning += tokens.reasoning
        hourBucket.total += tokens.total
        hourBucket.requests += 1
        hourBucket.costUsd += costValue
      }
    }

    const sessionId = normalizeKey(row.sessionId !== undefined ? row.sessionId : row.session_id)
    if (sessionId !== null) {
      let sessions = daySessions.get(date)
      if (!(sessions instanceof Set)) {
        sessions = new Set()
        daySessions.set(date, sessions)
      }
      sessions.add(sessionId)
    }

    const provider = readOpenCodeLabel(data.providerID !== undefined ? data.providerID : data.provider)
    const model = readOpenCodeLabel(data.modelID !== undefined ? data.modelID : data.model)
    const modelKey = provider + '\u0000' + model
    let entry = modelMap.get(modelKey)
    if (entry === undefined) {
      entry = { provider, model, total: 0, requests: 0, costUsd: 0 }
      modelMap.set(modelKey, entry)
    }
    entry.total += tokens.total
    entry.requests += 1
    entry.costUsd += costValue
    matched += 1
  }

  const days = dates.map((date) => {
    const bucket = dayMap.get(date)
    const sessions = daySessions.get(date)
    return {
      date,
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      reasoning: bucket.reasoning,
      total: bucket.total,
      requests: bucket.requests,
      sessions: sessions instanceof Set ? sessions.size : 0,
      costUsd: roundUsd(bucket.costUsd),
    }
  })

  // v0.9.3（契约 §8.6）：今天本地 00..23 点共 24 条完整小时桶（zero-filled），供 client 画 sparkline。
  const hours = []
  for (let index = 0; index < 24; index += 1) {
    const hourKey = String(index).padStart(2, '0')
    const bucket = hourMap.get(hourKey)
    hours.push({
      hour: hourKey,
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      reasoning: bucket.reasoning,
      total: bucket.total,
      requests: bucket.requests,
      costUsd: roundUsd(bucket.costUsd),
    })
  }

  const totalsFor = (dateKeys) => {
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, requests: 0, costUsd: 0 }
    const sessions = new Set()
    for (const date of dateKeys) {
      const bucket = dayMap.get(date)
      if (bucket === undefined) continue
      totals.input += bucket.input
      totals.output += bucket.output
      totals.cacheRead += bucket.cacheRead
      totals.cacheWrite += bucket.cacheWrite
      totals.reasoning += bucket.reasoning
      totals.total += bucket.total
      totals.requests += bucket.requests
      totals.costUsd += bucket.costUsd
      const daySet = daySessions.get(date)
      if (daySet instanceof Set) {
        for (const sessionId of daySet) sessions.add(sessionId)
      }
    }
    return {
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      reasoning: totals.reasoning,
      total: totals.total,
      requests: totals.requests,
      sessions: sessions.size,
      costUsd: roundUsd(totals.costUsd),
    }
  }

  const weekDates = dates.filter((date) => date >= weekStart && date <= today)
  const monthDates = dates.filter((date) => date >= monthStart && date <= today)

  const models = [...modelMap.values()]
    .sort((left, right) => {
      if (right.total !== left.total) return right.total - left.total
      if (right.requests !== left.requests) return right.requests - left.requests
      if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1
      if (left.model === right.model) return 0
      return left.model < right.model ? -1 : 1
    })
    .slice(0, MAX_MODELS)
    .map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      total: entry.total,
      requests: entry.requests,
      costUsd: roundUsd(entry.costUsd),
    }))

  return {
    available: true,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: hostTimeZone(),
    today,
    weekStart,
    monthStart,
    windowDays: spanDays,
    days,
    hours,
    totals: {
      today: totalsFor([today]),
      week: totalsFor(weekDates),
      month: totalsFor(monthDates),
    },
    models,
    scan: {
      messages: list.length,
      matched,
      elapsedMs: 0,
      truncated: false,
    },
  }
}

/** node:sqlite 只动态 import 一次（Node 20 没有该内建 → null，调用方按 no-sqlite 降级）。 */
let openCodeSqliteModule = null
let openCodeSqliteLoaded = false

async function loadOpenCodeSqlite() {
  if (!openCodeSqliteLoaded) {
    openCodeSqliteLoaded = true
    try {
      const mod = await import('node:sqlite')
      openCodeSqliteModule = mod && typeof mod.DatabaseSync === 'function' ? mod : null
    } catch {
      openCodeSqliteModule = null
    }
  }
  return openCodeSqliteModule
}

/**
 * 读取本机 opencode.db（只读打开，绝不写库）并聚合最近 windowDays 天的消息。
 * options: { dbPath?, now?, windowDays?, maxMessages?, sqlite? }
 *  - sqlite 仅供单测注入（null = 模拟 Node 20 没有 node:sqlite）；
 * 返回 { local, error, reason }：
 *  - DB 不存在 → { local:null, error:null, reason:'no-db' }；
 *  - node:sqlite 不可用 → { local:null, error:null, reason:'no-sqlite' }；
 *  - 打开/查询异常且 DB 存在 → { local:null, error:{source,code,message}, reason:'read-failed' }；
 *  - 正常 → { local, error:null, reason:null }；超过 maxMessages 行时 scan.truncated = true。
 */
export async function readOpenCodeLocal(options = {}) {
  const startedAt = Date.now()
  const nowMs = readNowMs(options.now)
  const spanDays = readWindowDays(options.windowDays)
  const dbPath =
    normalizeKey(options.dbPath) === null ? resolveOpenCodeDbPath() : String(options.dbPath).trim()
  if (dbPath === null) return { local: null, error: null, reason: 'no-db' }
  try {
    if (!existsSync(dbPath)) return { local: null, error: null, reason: 'no-db' }
  } catch {
    return { local: null, error: null, reason: 'no-db' }
  }

  // sqlite 模块：显式注入优先（单测用），否则动态加载并缓存结果。
  const sqlite = Object.prototype.hasOwnProperty.call(options, 'sqlite')
    ? options.sqlite
    : await loadOpenCodeSqlite()
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    return { local: null, error: null, reason: 'no-sqlite' }
  }

  const configuredMax = readFiniteNumber(options.maxMessages)
  const maxMessages = Math.max(
    1,
    Math.floor(configuredMax === null ? OPENCODE_MAX_MESSAGES : configuredMax),
  )
  const windowStartMs = dayKeyToLocalDate(tokenWindowDates(nowMs, spanDays)[0]).getTime()

  let db = null
  let rows = []
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 2000')
    // LIMIT 用已校验的整数拼接（避免不同 SQLite 绑定版本对 LIMIT ? 的差异）；
    // 时间过滤仍用参数绑定，绝无字符串注入面。
    // 截断时保留**最新**的 maxMessages 行（DESC），而不是窗口内最早的行——
    // 否则超出上限的活跃用户会丢掉今天的数据、只剩一个月前的旧数据。
    rows = db
      .prepare(
        'SELECT session_id, time_created, data FROM message WHERE time_created >= ? ORDER BY time_created DESC LIMIT ' +
          (maxMessages + 1),
      )
      .all(windowStartMs)
  } catch (error) {
    return {
      local: null,
      error: {
        source: 'opencode-local',
        code: 'internal',
        message: '读取本机 opencode.db 失败：' + describeError(error),
      },
      reason: 'read-failed',
    }
  } finally {
    if (db !== null) {
      try {
        db.close()
      } catch {
        /* 关闭失败不影响只读结果 */
      }
    }
  }

  const list = Array.isArray(rows) ? rows : []
  const truncated = list.length > maxMessages
  // DESC 取出最新的 N 行，再反转成升序交给聚合函数（保持与 SQL 旧行为一致的输入顺序）。
  const used = truncated ? list.slice(0, maxMessages) : list
  const normalized = used.slice().reverse().map((row) => ({
    sessionId: row ? row.session_id : null,
    timeCreated: row ? row.time_created : null,
    data: row ? row.data : null,
  }))
  const local = aggregateOpenCodeMessages(normalized, nowMs, spanDays)
  local.scan.truncated = truncated
  local.scan.elapsedMs = Math.max(0, Date.now() - startedAt)
  return { local, error: null, reason: null }
}

/**
 * 上次成功采集的 OpenCode Go 额度（仅同一个 key：source + masked 都相同）。
 * API 失败时用它保留旧卡片（契约 §7.3/§7.5「保留旧值」）；换 key 后不复用，
 * 避免把上一个 Key 的额度误显示给新 Key。
 */
function previousOpenCodeUsage(rt, keyInfo) {
  const snapshot = rt && rt.state ? rt.state.lastSnapshot : null
  const previous = isPlainObject(snapshot) && isPlainObject(snapshot.opencode) ? snapshot.opencode : null
  if (previous === null || previous.kind !== 'go' || !isPlainObject(previous.usage)) return null
  const previousKey = isPlainObject(previous.key) ? previous.key : null
  if (previousKey === null) return null
  if (previousKey.source !== keyInfo.source) return null
  if (previousKey.masked !== maskKey(keyInfo.key)) return null
  return {
    kind: 'go',
    usage: previous.usage,
    fetchedAt: typeof previous.fetchedAt === 'string' && previous.fetchedAt !== '' ? previous.fetchedAt : null,
    note: typeof previous.note === 'string' && previous.note !== '' ? previous.note : null,
  }
}

/**
 * 采集 OpenCode：Go 额度（有 key 时）+ 本机 CLI 用量（无论有没有 key 都读 DB）。
 * 返回 { opencode, errors }：两个数据源独立降级，任何异常都只进 errors[]，
 * 绝不让 snapshot 失败（契约 §7.4）。
 *
 * 额度接口失败（401/429/network/解析异常）时，若上一次 snapshot 里还有同一个 key 的
 * 成功 Go 额度，就继续沿用旧 usage/kind/fetchedAt（错误照常进 errors[]），
 * 让 UI 的「已保留上次成功采集的额度」成立。
 */
export async function collectOpenCode(rt, now = Date.now()) {
  // v0.9.1（契约 §8.4）：页面「移除 Key」后插件级停用 OpenCode —— 不解析任何来源的
  // key、不请求 usage、不读 opencode.db（零 fetch / 零 DB），也不产生 errors。
  if (rt && rt.state && rt.state.opencodeDisabled === true) {
    return { opencode: { ...emptyOpenCode(), disabled: true }, errors: [] }
  }
  const nowMs = readNowMs(now)
  const errors = []
  let keyInfo = { key: null, source: 'none', sources: {} }
  try {
    keyInfo = await resolveOpenCodeKey(runtimeOpenCodeKeySources(rt))
  } catch {
    keyInfo = { key: null, source: 'none', sources: {} }
  }

  const opencode = emptyOpenCode()
  opencode.key = { source: keyInfo.source, masked: maskKey(keyInfo.key) }
  opencode.configured = keyInfo.key !== null

  if (keyInfo.key !== null) {
    const keepPrevious = () => {
      const previous = previousOpenCodeUsage(rt, keyInfo)
      if (previous === null) return
      opencode.kind = previous.kind
      opencode.usage = previous.usage
      opencode.fetchedAt = previous.fetchedAt
      opencode.note = previous.note
    }
    try {
      const usage = await requestOpenCodeUsage(keyInfo.key)
      if (!usage.ok) {
        keepPrevious()
        errors.push({ source: 'opencode', code: usage.code, message: usage.message })
      } else {
        // 200 是权威结果（包括「没有 Go 订阅」的 kind=none）：必须覆盖旧 usage，不能沿用。
        const parsed = parseOpenCodeUsage(usage.json, nowMs)
        opencode.kind = parsed.kind
        opencode.usage = parsed.usage
        opencode.note = parsed.note
        opencode.fetchedAt = new Date(nowMs).toISOString()
      }
    } catch (error) {
      keepPrevious()
      errors.push({ source: 'opencode', code: 'internal', message: describeError(error) })
    }
  }

  try {
    const localResult = await readOpenCodeLocal({ dbPath: resolveOpenCodeDbPath(), now: nowMs })
    if (isPlainObject(localResult.local)) {
      opencode.local = localResult.local
    } else if (isPlainObject(localResult.error)) {
      errors.push({
        source: typeof localResult.error.source === 'string' ? localResult.error.source : 'opencode-local',
        code: typeof localResult.error.code === 'string' ? localResult.error.code : 'internal',
        message: typeof localResult.error.message === 'string' ? localResult.error.message : '',
      })
    }
  } catch (error) {
    errors.push({
      source: 'opencode-local',
      code: 'internal',
      message: '读取本机 opencode.db 失败：' + describeError(error),
    })
  }

  return { opencode, errors }
}

function tokenScanError(source, code, message) {
  return { source, code, message }
}

/**
 * 记录一次会话读取失败（FAILURE_TTL_MS 内不再重试）。
 * 若该会话是旧格式（migration-required），message 里补一句可操作提示——
 * formatStatus 只用于提示，不再作为整类跳过候选的依据。
 */
export function noteScanFailure(rt, record, error, now = Date.now()) {
  const header = record && record.header
  if (!rt || !rt.scanFailures || !header || typeof header.id !== 'string') return null
  const rawMessage = typeof error === 'string' ? error : describeError(error)
  const hint =
    record.formatStatus === 'migration-required'
      ? '（旧格式，需在 DSH 中打开一次完成迁移）'
      : ''
  const entry = { at: now, message: rawMessage + hint }
  rt.scanFailures.set(header.id, entry)
  rt.cacheDirty = true
  return entry
}

/** 该会话在 FAILURE_TTL_MS 内读取失败过？命中时顺手删除过期记录（过期后重试一次）。 */
export function isSessionFailed(rt, sessionId, now = Date.now()) {
  if (!rt || !rt.scanFailures || typeof sessionId !== 'string') return false
  const entry = rt.scanFailures.get(sessionId)
  if (!isPlainObject(entry) || typeof entry.at !== 'number') return false
  if (now - entry.at >= FAILURE_TTL_MS) {
    rt.scanFailures.delete(sessionId)
    rt.cacheDirty = true
    return false
  }
  return true
}

/**
 * token 扫描统计（契约第 3 节 scan 形状，纯函数）。
 *
 * 身份关系：covered + failed + pending === candidates
 *  - covered：已并入本次聚合的会话（fromCache + 成功 scanned）；
 *  - failed ：读取失败且仍在 FAILURE_TTL_MS 记忆内的会话（数据缺失，单独告知，不钉死 partial）；
 *  - retired：已从 listSessions 消失、但账本保留 fold 并继续并入聚合的墓碑会话数（不属于 candidates）；
 *  - pending：尚未处理、交给后台补齐的会话；
 *  - partial = pending > 0（failed 不再让 partial 永久为 true）。
 * 兼容旧参数：未提供 failed 时接受 input.failures（上一版字段名）。
 */
export function summarizeTokenScan(input = {}) {
  const sessions = tokenCount(input.sessions)
  const candidates = tokenCount(input.candidates)
  const covered = Math.min(candidates, tokenCount(input.covered))
  const failed = Math.min(candidates - covered, tokenCount(input.failed !== undefined ? input.failed : input.failures))
  const pending = Math.max(0, candidates - covered - failed)
  return {
    sessions,
    candidates,
    scanned: tokenCount(input.scanned),
    fromCache: tokenCount(input.fromCache),
    covered,
    failed,
    retired: tokenCount(input.retired),
    pending,
    elapsedMs: tokenCount(input.elapsedMs),
    partial: pending > 0,
  }
}

/**
 * 前台扫描核心（纯逻辑 + 注入依赖，便于单测预算切片）：
 *
 *  1. 第一遍「缓存优先」：非 live 且 tokenCache 里有同 createdAt 的 fold → 直接并入聚合，
 *     绝不 readSession（这是 snapshot 快速返回的关键）；
 *  2. 「已知失败」：FAILURE_TTL_MS 内读取失败过的会话不再 readSession，直接计 failed，
 *     避免每次刷新/每轮 warm 都重试读不了的旧格式或损坏会话；
 *  3. 第二遍「增量读」：只对 live / 无缓存 / 非已知失败的会话 readSession，
 *     受 budgetMs（默认 FOREGROUND_SCAN_MS）与 maxSessions 双重预算约束，
 *     预算用尽后剩余候选原样放进 pending，交给后台补齐；读取失败 → onFailure 记录 + 计 failed。
 *
 * 身份关系：covered + failed + pending === candidates；partial = pending > 0。
 *
 * options:
 *  - candidates: [{ header: { id, createdAt }, live?, formatStatus? }]
 *  - isLive(record): boolean
 *  - getCachedFold(sessionId): { createdAt, fold } | null | undefined
 *  - readSession(sessionId): Promise<{ events }>（失败抛错）
 *  - storeFold(record, fold): 成功读取后写缓存
 *  - isKnownFailed(sessionId): boolean（失败记忆 TTL 内 → 跳过读取、计 failed）
 *  - onFailure(record, error): 实际读取失败回调（写 rt.scanFailures）
 *  - clearFailure(sessionId): 读取成功后清除失败记忆
 *  - aggregate(events): 默认 aggregateSessionEvents(events)
 *  - now(): 可注入时钟；budgetMs / maxSessions：预算覆盖
 *
 * 返回 { folds, coveredIds, failedIds, failedRecords, pending, candidates, covered,
 *        failed, pendingCount, scanned, scannedSuccess, fromCache, failures, elapsedMs, partial }
 */
export async function runForegroundScan(options = {}) {
  const candidates = Array.isArray(options.candidates) ? options.candidates : []
  const isLive = typeof options.isLive === 'function' ? options.isLive : () => false
  const readSession = typeof options.readSession === 'function' ? options.readSession : null
  const getCachedFold = typeof options.getCachedFold === 'function' ? options.getCachedFold : () => null
  const storeFold = typeof options.storeFold === 'function' ? options.storeFold : null
  const isKnownFailed = typeof options.isKnownFailed === 'function' ? options.isKnownFailed : () => false
  const onFailure = typeof options.onFailure === 'function' ? options.onFailure : null
  const clearFailure = typeof options.clearFailure === 'function' ? options.clearFailure : null
  const aggregate =
    typeof options.aggregate === 'function'
      ? options.aggregate
      : (events) => aggregateSessionEvents(events)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const budgetMs =
    readFiniteNumber(options.budgetMs) === null ? FOREGROUND_SCAN_MS : Math.max(0, options.budgetMs)
  const maxSessions =
    readFiniteNumber(options.maxSessions) === null
      ? MAX_SCAN_SESSIONS
      : Math.max(0, Math.floor(options.maxSessions))
  const startedAt = now()

  const seen = new Set()
  const folds = []
  const coveredIds = []
  const failedIds = []
  const failedRecords = []
  const needsRead = []
  let fromCache = 0

  // 第一遍：缓存优先（不 readSession）+ 已知失败跳过
  for (const record of candidates) {
    const header = record && record.header
    if (!header || typeof header.id !== 'string') continue
    if (seen.has(header.id)) continue
    seen.add(header.id)
    if (!isLive(record)) {
      const cached = getCachedFold(header.id)
      if (cached && cached.createdAt === header.createdAt && isPlainObject(cached.fold)) {
        folds.push({ id: header.id, fold: cached.fold })
        coveredIds.push(header.id)
        fromCache += 1
        continue
      }
    }
    if (isKnownFailed(header.id)) {
      failedIds.push(header.id)
      failedRecords.push(record)
      continue
    }
    needsRead.push(record)
  }

  // 第二遍：增量读取（前台预算 + 会话数上限）
  const pending = []
  let scanned = 0
  let scannedSuccess = 0
  let failures = 0
  let stopped = false
  for (const record of needsRead) {
    if (stopped) {
      pending.push(record)
      continue
    }
    if (readSession === null || scanned >= maxSessions || now() - startedAt >= budgetMs) {
      stopped = true
      pending.push(record)
      continue
    }
    const header = record.header
    scanned += 1 // 契约：scanned = 本次真正 readSession 的会话数（含读取失败）
    try {
      const session = await readSession(header.id)
      const fold = aggregate(session && session.events)
      folds.push({ id: header.id, fold })
      coveredIds.push(header.id)
      scannedSuccess += 1
      if (storeFold !== null) storeFold(record, fold)
      if (clearFailure !== null) clearFailure(header.id)
    } catch (error) {
      failures += 1
      failedIds.push(header.id)
      failedRecords.push(record)
      if (onFailure !== null) onFailure(record, error)
    }
  }

  return {
    folds,
    coveredIds,
    failedIds,
    failedRecords,
    pending,
    candidates: seen.size,
    covered: coveredIds.length,
    failed: failedIds.length,
    pendingCount: pending.length,
    scanned,
    scannedSuccess,
    fromCache,
    failures,
    elapsedMs: now() - startedAt,
    partial: pending.length > 0,
  }
}

/* ------------------------------------------------------------------ *
 * 后台增量补齐（warm）：
 * 前台 8s 预算用尽后剩下的 pending 会话切片补扫（每片 ≤1.5s），
 * 每片结束把结果写进 tokenCache / 磁盘，并就地刷新 lastSnapshot.tokens 的
 * scan 进度，客户端 60s 轮询就能看到 covered/pending 在收敛。
 * 同一时间只允许一个 warm；插件 dispose 时取消所有定时器。
 * ------------------------------------------------------------------ */

/** 启动（或替换）后台补齐计划；已有 warm 在跑时只替换 plan 并由其循环接管。 */
function scheduleWarm(rt, plan) {
  const warm = rt.warm
  if (!warm || warm.cancelled) return
  warm.plan = plan
  if (warm.running) return
  warm.running = true
  runWarm(rt)
    .catch((error) => {
      console.warn('[ollama-statistical] 后台补齐失败：' + describeError(error))
    })
    .finally(() => {
      warm.running = false
    })
}

async function runWarm(rt) {
  const warm = rt.warm
  while (!warm.cancelled) {
    const plan = warm.plan
    if (!plan) return
    if (plan.pending.length === 0) {
      updateSnapshotTokens(rt, plan)
      return
    }
    if (Date.now() >= plan.deadlineAt) return
    await warmSlice(rt, plan)
    persistTokenCache(rt)
    // 若这一片期间前台又提交了新计划，旧计划的覆盖率已过期，不能拿它回写进度。
    if (warm.plan === plan) updateSnapshotTokens(rt, plan)
    if (warm.cancelled || plan.pending.length === 0) return
    await warmYield(rt)
  }
}

/** 一片：最多 WARM_SLICE_MS 或直到 pending 清空。失败会话从队列移除、计入 failed（不进 pending）。 */
export async function warmSlice(rt, plan) {
  const sliceStartedAt = Date.now()
  const isKnownFailed = typeof plan.isKnownFailed === 'function' ? plan.isKnownFailed : () => false
  const onFailure = typeof plan.onFailure === 'function' ? plan.onFailure : null
  const clearFailure = typeof plan.clearFailure === 'function' ? plan.clearFailure : null
  while (plan.pending.length > 0 && Date.now() - sliceStartedAt < WARM_SLICE_MS && !rt.warm.cancelled) {
    const record = plan.pending[0]
    const header = record && record.header
    if (!header || typeof header.id !== 'string') {
      plan.pending.shift()
      continue
    }
    // 前台快照可能已把该会话折进缓存（非 live），直接标记覆盖，避免重复读
    if (!plan.isLive(record)) {
      const cached = rt.tokenCache.get(header.id)
      if (cached && cached.createdAt === header.createdAt && isPlainObject(cached.fold)) {
        plan.pending.shift()
        plan.coveredIds.add(header.id)
        continue
      }
    }
    // FAILURE_TTL_MS 内的已知失败：不再 readSession，直接计 failed（否则 warm 永远跑不完）
    if (isKnownFailed(header.id)) {
      plan.pending.shift()
      plan.failedIds.add(header.id)
      continue
    }
    plan.pending.shift()
    plan.scanned += 1
    try {
      const session = await plan.sessionQuery.readSession(header.id)
      const fold = aggregateSessionEvents(session && session.events)
      rt.tokenCache.set(header.id, { createdAt: header.createdAt, fold })
      rt.cacheDirty = true
      plan.coveredIds.add(header.id)
      if (clearFailure !== null) clearFailure(header.id)
    } catch (error) {
      // 读取失败：从 pending 队列移除、计入 failed，不阻塞 warm 完成（partial 只看 pending）
      plan.failures += 1
      plan.failedIds.add(header.id)
      if (onFailure !== null) onFailure(record, error)
    }
  }
}

/** 片间让出事件循环：通过 scheduleTimeout 注册（std:timer / timer / 原生回退），dispose 时由 cancelWarm 取消。 */
function warmYield(rt) {
  const warm = rt.warm
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (warm.yieldFinish === finish) warm.yieldFinish = null
      resolve()
    }
    const dispose = scheduleTimeout(
      rt.ctx,
      () => {
        warm.disposers.delete(dispose)
        finish()
      },
      WARM_YIELD_MS,
    )
    warm.disposers.add(dispose)
    warm.yieldFinish = finish
  })
}

/** 取消后台补齐（插件 dispose / HMR 卸载时调用），并让挂起的 yield 立即返回。 */
function cancelWarm(rt) {
  const warm = rt.warm
  if (!warm) return
  warm.cancelled = true
  warm.plan = null
  for (const dispose of warm.disposers) {
    try {
      dispose()
    } catch {
      /* 定时器可能已被宿主清理 */
    }
  }
  warm.disposers.clear()
  if (typeof warm.yieldFinish === 'function') warm.yieldFinish()
}

/** 从 tokenCache 里「只读聚合」当前已覆盖会话（纯求和不涉及 readSession）。 */
export function buildWarmStats(rt, plan) {
  const folds = []
  for (const sessionId of plan.coveredIds) {
    const entry = rt.tokenCache.get(sessionId)
    if (entry && isPlainObject(entry.fold)) folds.push({ id: sessionId, fold: entry.fold })
  }
  // 墓碑会话也要并入，否则 warm 期间「删除会话」的 token 会从数字里掉出去。
  const retiredFolds = Array.isArray(plan.retiredFolds)
    ? plan.retiredFolds.filter((item) => isPlainObject(item) && !plan.coveredIds.has(item.id))
    : []
  for (const item of retiredFolds) folds.push({ id: item.id, fold: item.fold })
  const aggregated = aggregateTokenStats(folds, { today: plan.todayKey, windowDays: WINDOW_DAYS })
  const stats = emptyTokenStats(Date.now())
  stats.today = plan.todayKey
  stats.weekStart = weekStartDate(dayKeyToLocalDate(plan.todayKey))
  stats.days = aggregated.days
  stats.providers = aggregated.providers
  stats.models = aggregated.models
  stats.hours = aggregated.hours
  stats.scan = summarizeTokenScan({
    sessions: plan.sessionsTotal,
    candidates: plan.candidateCount,
    scanned: plan.scanned,
    fromCache: plan.fromCache,
    covered: plan.coveredIds.size,
    failed: plan.failedIds ? plan.failedIds.size : 0,
    retired: retiredFolds.length,
    elapsedMs: Date.now() - plan.startedAt,
  })
  return stats
}

/** 把 tokens 扫描错误替换成当前失败数（不重复堆积）。 */
function mergeTokenScanError(errors, failures) {
  const base = (Array.isArray(errors) ? errors : []).filter(
    (item) => !(isPlainObject(item) && item.source === 'tokens' && item.code === 'internal'),
  )
  if (failures > 0) {
    base.push({
      source: 'tokens',
      code: 'internal',
      message: '有 ' + failures + ' 个 DSH 会话日志读取失败，token 统计可能不完整。',
    })
  }
  return base
}

/**
 * 后台每完成一批：就地更新内存 + 磁盘 lastSnapshot.tokens 的 scan 进度
 * （lastSnapshot 与 snapshotCache.value 通常是同一个对象，客户端 60s 轮询直接读到新进度）。
 */
function updateSnapshotTokens(rt, plan) {
  const snapshot = rt.state.lastSnapshot
  if (!isPlainObject(snapshot)) return
  const stats = buildWarmStats(rt, plan)
  snapshot.tokens = stats
  snapshot.errors = mergeTokenScanError(snapshot.errors, plan.failures)
  persistState(rt)
  const cachedValue = rt.snapshotCache && rt.snapshotCache.value
  if (isPlainObject(cachedValue) && cachedValue !== snapshot) {
    cachedValue.tokens = stats
    cachedValue.errors = snapshot.errors
  }
}

/**
 * 只有「本次真的又尝试读取并失败」的会话才生成 tokens 错误（已知失败跳过不报错，
 * 否则每次刷新都会常驻一个 error 条）；若失败集合里有旧格式会话，补一句可操作提示。
 */
function tokenScanErrorForFailures(failures, failedRecords) {
  if (!(failures > 0)) return null
  const hasMigrationRequired =
    Array.isArray(failedRecords) &&
    failedRecords.some((record) => record && record.formatStatus === 'migration-required')
  return tokenScanError(
    'tokens',
    'internal',
    '有 ' + failures + ' 个 DSH 会话日志读取失败，token 统计可能不完整。' +
      (hasMigrationRequired ? '（其中包含旧格式会话，需在 DSH 中打开一次完成迁移）' : ''),
  )
}

/**
 * 扫描本机 DSH 会话日志，聚合**全部供应商**的 token 使用量（按 provider / model 分类）。
 *
 * 性能策略（契约第 3 节「响应性」+「后台补齐」）：
 *  - 候选会话：窗口内 + createdAt >= 窗口起点 - CANDIDATE_LOOKBACK_DAYS(30 天)；
 *  - 聚合输入全部来自 tokenCache 里已折好的 per-session day/model 表（纯求和）；
 *    只有 live 会话或没有缓存的会话才在前台 readSession；
 *  - 前台预算 FOREGROUND_SCAN_MS / MAX_SCAN_SESSIONS，到点立即返回（partial=true），绝不 25s 阻塞；
 *  - 仍有 pending 时启动后台补齐（warm），每片 ≤1.5s 边补边刷新 scan 进度；
 *  - warm 进行中再次 snapshot/refresh：直接复用 warm 计划从缓存聚合（<200ms），不重复读取；
 *  - sessionQuery 不可用时返回全 0 的 30 天结构 + errors[source=tokens]。
 */
async function collectTokens(rt) {
  const startedAt = Date.now()
  const now = Date.now()
  const todayKey = localDayKey(now)

  const sessionQuery = rt.ctx && typeof rt.ctx.get === 'function' ? rt.ctx.get('sessionQuery') : undefined
  if (
    !sessionQuery ||
    typeof sessionQuery.listSessions !== 'function' ||
    typeof sessionQuery.readSession !== 'function'
  ) {
    const stats = emptyTokenStats(now)
    stats.scan.elapsedMs = Date.now() - startedAt
    return {
      stats,
      error: tokenScanError(
        'tokens',
        'internal',
        '当前 DSH 版本未提供 sessionQuery 服务，无法统计本机 DSH 会话日志。',
      ),
    }
  }

  // 后台补齐进行中：直接复用它的候选/覆盖集合，从缓存聚合（不 listSessions、不 readSession），
  // 保证 warm 期间用户点刷新也是毫秒级返回，而且能看到 covered/pending 进度。
  if (rt.warm && rt.warm.running && rt.warm.plan) {
    return { stats: buildWarmStats(rt, rt.warm.plan), error: tokenScanErrorForFailures(rt.warm.plan.failures) }
  }

  let records
  try {
    records = await sessionQuery.listSessions()
  } catch (error) {
    const stats = emptyTokenStats(now)
    stats.scan.elapsedMs = Date.now() - startedAt
    return {
      stats,
      error: tokenScanError('tokens', 'internal', '枚举 DSH 会话失败：' + describeError(error)),
    }
  }
  if (!Array.isArray(records)) records = []

  // 当前仍存在的全部会话 id（含窗口外的）：账本只把「真的从 listSessions 消失」的会话记为墓碑，
  // 超出窗口但还存在的会话不算消失。
  const currentIds = new Set()
  for (const record of records) {
    const id = record && record.header && record.header.id
    if (typeof id === 'string' && id !== '') currentIds.add(id)
  }
  const windowKeys = new Set(tokenWindowDates(todayKey, WINDOW_DAYS))

  // 窗口起点（本地 00:00）再往前回看 CANDIDATE_LOOKBACK_DAYS（30 天）作为候选阈值：
  // 几十天前创建、仍在写入的长期会话（含归档后又继续使用的）也可能有窗口内用量。
  const windowStart = dayKeyToLocalDate(tokenWindowDates(todayKey, WINDOW_DAYS)[0])
  const candidateMinMs = shiftLocalDays(windowStart, -CANDIDATE_LOOKBACK_DAYS).getTime()
  const agentsService = typeof rt.ctx.get === 'function' ? rt.ctx.get('agents') : undefined

  const isLive = (record) => {
    const header = record && record.header
    if (!header || typeof header.id !== 'string') return false
    try {
      if (agentsService && typeof agentsService.get === 'function' && agentsService.get(header.id)) return true
    } catch {
      /* agents 服务异常时退回 record.live */
    }
    return record.live === true
  }

  // 候选会话：窗口内 + createdAt >= windowStart - CANDIDATE_LOOKBACK_DAYS（已调成 30 天，
  // 覆盖「几十天前创建、仍在写入」的长期会话）。不再按 formatStatus 整类跳过：
  // 归档/旧格式会话大多能被 readSession 正常读取，真正读不了的交给失败记忆 + scan.failed。
  const candidates = records.filter(
    (record) =>
      record &&
      isPlainObject(record.header) &&
      typeof record.header.id === 'string' &&
      typeof record.header.createdAt === 'number' &&
      record.header.createdAt >= candidateMinMs,
  )

  // live 会话优先扫（必须保持最新），其余按创建时间从新到旧，预算用尽时保最新数据。
  candidates.sort((left, right) => {
    const leftLive = isLive(left) ? 0 : 1
    const rightLive = isLive(right) ? 0 : 1
    if (leftLive !== rightLive) return leftLive - rightLive
    return right.header.createdAt - left.header.createdAt
  })

  // 前台扫描：缓存优先 + 短预算增量（预算用尽后剩余候选进 pending，交给后台补齐）。
  // 读取失败（旧格式/损坏）写进 rt.scanFailures（TTL 6h），后续扫描不再重试、计入 scan.failed。
  const result = await runForegroundScan({
    candidates,
    isLive,
    budgetMs: FOREGROUND_SCAN_MS,
    maxSessions: MAX_SCAN_SESSIONS,
    getCachedFold: (sessionId) => rt.tokenCache.get(sessionId),
    readSession: (sessionId) => sessionQuery.readSession(sessionId),
    storeFold: (record, fold) => {
      rt.tokenCache.set(record.header.id, { createdAt: record.header.createdAt, fold })
      rt.cacheDirty = true
    },
    isKnownFailed: (sessionId) => isSessionFailed(rt, sessionId),
    onFailure: (record, error) => {
      noteScanFailure(rt, record, error)
    },
    clearFailure: (sessionId) => {
      if (rt.scanFailures.delete(sessionId)) rt.cacheDirty = true
    },
  })

  // 墓碑账本维护（必须在 tokenCache 修剪之前：消失会话的 fold 还可能在缓存里）：
  //   - covered 的会话写 known；曾退休但再次出现的会话删墓碑（不双计）；
  //   - known 里从 listSessions 消失的会话 → 移入 retired 并保留 fold（删除后 token 不缩水）；
  //   - 修剪窗口外 / 无窗口内日期的账本条目。
  const candidateCreatedAt = new Map()
  for (const record of candidates) candidateCreatedAt.set(record.header.id, record.header.createdAt)
  const coveredEntries = result.coveredIds.map((sessionId) => ({
    id: sessionId,
    createdAt: candidateCreatedAt.has(sessionId)
      ? candidateCreatedAt.get(sessionId)
      : rt.tokenCache.get(sessionId)?.createdAt,
  }))
  const reconciled = reconcileLedger({
    known: rt.ledger.known,
    retired: rt.ledger.retired,
    tokenCache: rt.tokenCache,
    currentIds,
    covered: coveredEntries,
    candidateMinMs,
    windowKeys,
  })
  if (reconciled.changed) rt.ledgerDirty = true
  persistLedger(rt)
  // retired 的 fold 全部并入本次聚合（aggregateTokenStats 仍按窗口过滤）；防御性排除已覆盖 id。
  const coveredSet = new Set(result.coveredIds)
  const retiredFolds = reconciled.retiredFolds.filter((item) => !coveredSet.has(item.id))

  // 修剪缓存：候选窗口之外的会话以后不会再进入候选，直接丢弃，避免缓存无限增长。
  for (const [sessionId, entry] of rt.tokenCache) {
    if (!entry || typeof entry.createdAt !== 'number' || entry.createdAt < candidateMinMs) {
      rt.tokenCache.delete(sessionId)
      rt.cacheDirty = true
    }
  }
  persistTokenCache(rt)

  // 聚合 = 本次 covered 的 fold + 墓碑 retired 的 fold（删除会话的 token 继续计入）。
  const aggregated = aggregateTokenStats(result.folds.concat(retiredFolds), {
    today: todayKey,
    windowDays: WINDOW_DAYS,
  })
  const stats = emptyTokenStats(now)
  stats.days = aggregated.days
  stats.providers = aggregated.providers
  stats.models = aggregated.models
  stats.hours = aggregated.hours
  stats.scan = summarizeTokenScan({
    sessions: records.length,
    candidates: result.candidates,
    scanned: result.scanned,
    fromCache: result.fromCache,
    covered: result.covered,
    failed: result.failed,
    retired: retiredFolds.length,
    elapsedMs: Date.now() - startedAt,
  })

  // 前台预算用尽且仍有 pending：启动后台补齐；已有 warm 在跑时只替换计划，不并发。
  if (result.pendingCount > 0) {
    scheduleWarm(rt, {
      sessionQuery,
      isLive,
      todayKey,
      sessionsTotal: records.length,
      candidateCount: result.candidates,
      coveredIds: new Set(result.coveredIds),
      failedIds: new Set(result.failedIds),
      retiredFolds,
      pending: result.pending.slice(),
      fromCache: result.fromCache,
      scanned: result.scanned,
      failures: result.failures,
      isKnownFailed: (sessionId) => isSessionFailed(rt, sessionId),
      onFailure: (record, error) => {
        noteScanFailure(rt, record, error)
      },
      clearFailure: (sessionId) => {
        if (rt.scanFailures.delete(sessionId)) rt.cacheDirty = true
      },
      startedAt,
      deadlineAt: Date.now() + MAX_WARM_MS,
    })
  }

  return { stats, error: tokenScanErrorForFailures(result.failures, result.failedRecords) }
}

/* ------------------------------------------------------------------ *
 * 快照采集 / 端点实现
 * ------------------------------------------------------------------ */

function mergeErrorList(baseErrors, extraErrors) {
  const merged = []
  const seen = new Set()
  for (const item of [...(Array.isArray(baseErrors) ? baseErrors : []), ...(Array.isArray(extraErrors) ? extraErrors : [])]) {
    if (!isPlainObject(item) || typeof item.source !== 'string' || typeof item.code !== 'string') continue
    const errorKey = item.source + '|' + item.code + '|' + (item.message || '')
    if (seen.has(errorKey)) continue
    seen.add(errorKey)
    merged.push({ source: item.source, code: item.code, message: typeof item.message === 'string' ? item.message : '' })
  }
  return merged
}

/** 有缓存就返回 lastSnapshot（cached:true）+ 本次降级原因，没有就返回 null。 */
function cachedFallback(rt, errorEntries) {
  const value = rt.snapshotCache ? rt.snapshotCache.value : rt.state.lastSnapshot
  if (!isPlainObject(value)) return null
  return {
    ...value,
    cached: true,
    // v0.9.2：SWR / 降级返回的旧快照也必须始终带布尔 visibility。
    visibility: normalizeVisibility(value.visibility),
    errors: mergeErrorList(value.errors, errorEntries),
  }
}

function freshSnapshot(rt, now) {
  if (rt.snapshotCache && now - rt.snapshotCache.fetchedAt < CACHE_TTL_MS) return rt.snapshotCache.value
  return null
}

function rateLimitEntry(rt, now) {
  const remainingMs = Math.max(0, rt.rateLimitedUntil - now)
  return {
    source: 'balance',
    code: 'rate-limit',
    message: 'Ollama 官方接口限流中，请等待约 ' + Math.ceil(remainingMs / 1000) + ' 秒后重试。',
  }
}

async function runCollect(rt, options = {}) {
  // options.allowCachedFallback 自 v0.9 起不再影响主路径（Key 可选，始终返回快照）；
  // 形参保留以兼容既有调用点（triggerBackgroundCollect / resolveSnapshot）。
  const now = Date.now()

  // v0.9（契约 §8）：Key 都不是必填项，Ollama key 只用来决定是否采集官方限额/用量，
  // 解析失败也按「无 key」处理。OpenCode key 由 collectOpenCode 自己解析（usage + 本机 DB）。
  const keyInfo = await resolveApiKey(runtimeKeySources(rt)).catch(() => ({
    key: null,
    source: 'none',
    sources: {},
  }))

  // 两个 key 都没有时不再提前返回 no-key/no-data，而是照常采集本机 token 统计并返回
  // ok:true 快照；限额 / 官方用量 / OpenCode 区由 client 按 key.source 是否配置决定是否渲染。
  try {
    // Ollama 官方数据（无 key 时给空形状、不添 error）、OpenCode（usage + 本机 DB）、
    // 本机日志扫描三者并行；各自独立降级。
    const [official, opencode, tokens] = await Promise.all([
      keyInfo.key === null
        ? Promise.resolve({
            limits: emptyLimits(),
            official: emptyOfficial(new Date(now).toISOString()),
            errors: [],
            allNetworkFailed: false,
          })
        : collectOfficial(rt, keyInfo.key),
      collectOpenCode(rt, now),
      collectTokens(rt),
    ])
    const errors = [...official.errors, ...opencode.errors]
    if (tokens.error) errors.push(tokens.error)
    // 记下「上一次采集完成时间」：refresh 的 15s 最小间隔保护用它（含失败/降级采集，
    // 避免用户连点刷新时反复打官方接口）。
    rt.lastCollectAt = Date.now()

    // 网络整体不可用且磁盘上有上次快照：按契约返回旧数据（cached:true）+ errors。
    if (official.allNetworkFailed) {
      const fallback = cachedFallback(rt, errors)
      if (fallback) return { ok: true, value: fallback }
    }

    const value = buildSnapshot({
      now,
      key: { source: keyInfo.source, masked: maskKey(keyInfo.key) },
      limits: official.limits,
      official: official.official,
      tokens: tokens.stats,
      opencode: opencode.opencode,
      // v0.9.2：新采集的快照也带上当前 provider 显示开关。
      visibility: rt.state.visibility,
      errors,
      cached: false,
    })

    rt.snapshotCache = { value, fetchedAt: Date.now() }
    rt.state.lastSnapshot = value
    rt.state.lastSnapshotAt = value.updatedAt
    persistState(rt)
    return { ok: true, value }
  } catch (error) {
    // 预期之外的异常：有旧快照就降级返回，否则 internal。
    // 注意 protocol 的 errors[].source 只允许 balance|usage24h|usage7d|usage30d|tokens|key|
    // opencode|opencode-local，整体采集异常无法细分来源，统一归到 balance 通道，
    // code 用 internal 表达真实语义。
    rt.lastCollectAt = Date.now()
    const entry = {
      source: 'balance',
      code: 'internal',
      message: '采集 Ollama / OpenCode 统计失败：' + describeError(error),
    }
    const fallback = cachedFallback(rt, [entry])
    if (fallback) return { ok: true, value: fallback }
    return fail('internal', entry.message, {})
  }
}

/**
 * SWR 的后台重采：已有旧快照可立即返回时由 snapshot 触发，绝不阻塞响应。
 * 幂等：限流冷却中 → 不发起；已有 inflight → 复用（也算“重采进行中”）；
 * 60s 内刚采过 → 不发起（freshSnapshot 那层已挡住，这里兜底竞态）。
 * 返回 true = 此刻确有后台重采在跑（新发起或复用 inflight），供响应标注 revalidating。
 */
function triggerBackgroundCollect(rt) {
  const now = Date.now()
  if (rt.rateLimitedUntil > now) return false
  if (rt.inflight) return true
  if (rt.snapshotCache && now - rt.snapshotCache.fetchedAt < CACHE_TTL_MS) return false
  const promise = runCollect(rt, { allowCachedFallback: true })
  rt.inflight = promise
  promise
    .catch(() => {
      /* 后台重采失败静默：旧快照已经返回给调用方，等下一轮轮询/保活再试 */
    })
    .finally(() => {
      if (rt.inflight === promise) rt.inflight = null
    })
  return true
}

/**
 * snapshot 取数策略（stale-while-revalidate，契约 2.1）：
 *  1. 60s 内的新鲜内存缓存 → 直接返回（cached:true）；
 *  2. 手上有任何快照（过期内存缓存 / 磁盘 lastSnapshot，含重启后首次打开）→
 *     同样立即返回（cached:true；若同时发起了后台重采则附 revalidating:true），
 *     重采在后台进行，新数据由浏览器 60s 轮询 / 客户端 ~10s 跟进补上——打开面板永远秒开；
 *  3. 完全没有快照（首次使用）→ 前台采集（网络 + 前台 8s 扫描预算）。
 * force=true（refresh 按钮）不受影响：仍前台强制重采（15s 节流见 handleRefresh）。
 */
async function resolveSnapshot(rt, force) {
  const now = Date.now()
  if (!force) {
    const cached = freshSnapshot(rt, now)
    if (cached) return { ok: true, value: { ...cached, cached: true } }
    const existing = rt.snapshotCache ? rt.snapshotCache.value : rt.state.lastSnapshot
    if (isPlainObject(existing)) {
      const revalidating = triggerBackgroundCollect(rt)
      const value = {
        ...existing,
        cached: true,
        // v0.9.2：旧快照可能没有 visibility，返回前统一归一化。
        visibility: normalizeVisibility(existing.visibility),
      }
      if (revalidating) value.revalidating = true
      return { ok: true, value }
    }
  }
  if (rt.rateLimitedUntil > now) {
    const fallback = cachedFallback(rt, [rateLimitEntry(rt, now)])
    if (fallback) return { ok: true, value: fallback }
    const remainingMs = Math.max(0, rt.rateLimitedUntil - now)
    return fail('rate-limit', 'Ollama 官方接口限流中，请等待约 ' + Math.ceil(remainingMs / 1000) + ' 秒后重试。', {
      retryAfterMs: remainingMs,
    })
  }
  if (rt.inflight) return rt.inflight
  const promise = runCollect(rt, { allowCachedFallback: !force }).finally(() => {
    if (rt.inflight === promise) rt.inflight = null
  })
  rt.inflight = promise
  return promise
}

/** snapshot：SWR——有快照（含磁盘 lastSnapshot）立即返回，过期则后台重采（revalidating:true）；
 * 只有首次完全没有数据时才前台采集。导出供单测覆盖 SWR 分支。 */
export async function handleSnapshot(rt, payload = {}) {
  if (isPlainObject(payload) && payload.force === true) return handleRefresh(rt)
  return resolveSnapshot(rt, false)
}

/**
 * refresh 的 15s 最小间隔判定（纯函数，便于单测）。
 * 「距上次采集 < 15s」→ true；从未采集过（lastCollectAt<=0）→ false。
 */
export function shouldThrottleRefresh(now, lastCollectAt, minIntervalMs = REFRESH_MIN_INTERVAL_MS) {
  const last = readFiniteNumber(lastCollectAt)
  const current = readFiniteNumber(now)
  if (last === null || last <= 0 || current === null) return false
  const diff = current - last
  return diff >= 0 && diff < Math.max(0, minIntervalMs)
}

/**
 * refresh：显式强制重取（cached=false）；但契约的 15s 限流保护优先：
 * 距上次采集 < REFRESH_MIN_INTERVAL_MS 时直接返回 lastSnapshot（cached:true），
 * 并附 [{source:'balance',code:'rate-limit'}] 说明，避免连点刷新撞官方 10 请求/分钟。
 * 首次 refresh / 正常间隔 refresh 不受影响；没有缓存时仍会走正常采集。
 * 导出供单测（间隔内不得进入采集路径）。
 */
export async function handleRefresh(rt) {
  const now = Date.now()
  if (rt && shouldThrottleRefresh(now, rt.lastCollectAt)) {
    const fallback = cachedFallback(rt, [
      {
        source: 'balance',
        code: 'rate-limit',
        message: '刷新过于频繁，已返回缓存（15s 最小间隔）',
      },
    ])
    if (fallback) return { ok: true, value: fallback }
  }
  return resolveSnapshot(rt, true)
}

/** auth-state：只解析 key，不发网络请求（Ollama 与 OpenCode 两个 provider 都解析）。 */
async function handleAuthState(rt) {
  // v0.9.1（契约 §8.4）：OpenCode 被页面停用后不再解析任何外部来源。
  const openCodeDisabled = rt && rt.state && rt.state.opencodeDisabled === true
  const [keyInfo, openCodeKeyInfo] = await Promise.all([
    resolveApiKey(runtimeKeySources(rt)).catch(() => ({ key: null, source: 'none', sources: {} })),
    openCodeDisabled
      ? Promise.resolve({ key: null, source: 'none', sources: {} })
      : resolveOpenCodeKey(runtimeOpenCodeKeySources(rt)).catch(() => ({
          key: null,
          source: 'none',
          sources: {},
        })),
  ])
  const masked = maskKey(keyInfo.key)
  const opencodeMasked = maskKey(openCodeKeyInfo.key)
  const value = {
    hasKey: keyInfo.key !== null,
    // 协议 v1 的规范形状（value.key / value.sources）；顶层 source/masked 是兼容旧探针的冗余字段。
    key: { source: keyInfo.source, masked },
    sources: {
      credentials: keyInfo.sources.credentials === true,
      env: keyInfo.sources.env === true,
      localCli: keyInfo.sources.localCli === true,
      manual: keyInfo.sources.manual === true,
    },
    source: keyInfo.source,
    masked,
    // v0.8 增量：OpenCode 子对象（原有字段继续只表示 Ollama，保持不变）。
    // v0.9.1：disabled=true 表示用户在页面上移除了 OpenCode Key（插件级停用）。
    opencode: {
      hasKey: openCodeKeyInfo.key !== null,
      key: { source: openCodeKeyInfo.source, masked: opencodeMasked },
      sources: {
        credentials: openCodeKeyInfo.sources.credentials === true,
        env: openCodeKeyInfo.sources.env === true,
        localCli: openCodeKeyInfo.sources.localCli === true,
        manual: openCodeKeyInfo.sources.manual === true,
      },
      disabled: openCodeDisabled,
    },
  }
  return { ok: true, value }
}

/** set-key：先校验（Ollama 用 /api/balance，OpenCode 用 /zen/go/v1/usage），成功才持久化手动 key。 */
async function handleSetKey(rt, payload) {
  const provider = isPlainObject(payload) && payload.provider === 'opencode' ? 'opencode' : 'ollama'
  const token = isPlainObject(payload) && typeof payload.token === 'string' ? payload.token.trim() : ''
  if (token === '') {
    return fail('bad-request', '缺少 token：payload.token 必须是非空字符串。', { field: 'token', provider })
  }

  if (provider === 'opencode') {
    const usage = await requestOpenCodeUsage(token)
    if (!usage.ok) {
      return fail(usage.code, usage.message, {
        status: usage.status === undefined ? null : usage.status,
        retryAfterMs: usage.retryAfterMs === undefined ? null : usage.retryAfterMs,
      })
    }
    rt.state.opencodeManualKey = token
    // v0.9.1：粘贴新 Key 自动恢复 —— 清除页面「移除 Key」的停用标志。
    if (rt.state.opencodeDisabled === true) syncOpenCodeDisabledSnapshot(rt, false)
    rt.state.opencodeDisabled = false
    persistState(rt)
    rt.snapshotCache = null
    // OpenCode 的 429 不占用 Ollama 官方接口的冷却窗口（rt.rateLimitedUntil 只属于 Ollama）。
    const masked = maskKey(token)
    return { ok: true, value: { valid: true, key: { source: 'manual', masked } } }
  }

  const balance = await requestJson(BALANCE_URL, token)
  if (!balance.ok) {
    return fail(balance.code, balance.message, {
      status: balance.status === undefined ? null : balance.status,
      retryAfterMs: balance.retryAfterMs === undefined ? null : balance.retryAfterMs,
    })
  }
  rt.state.manualKey = token
  persistState(rt)
  // 手动 key 可能成为生效来源（当其他三个来源都没有时），清掉缓存让下次 snapshot 重采。
  rt.snapshotCache = null
  rt.rateLimitedUntil = 0
  // 协议 v1（Lead 更新后）要求 value = { valid:true, key:{source:'manual',masked} }；
  // 同时保留旧的扁平 source/masked 字段，兼容按初版协议写的浏览器端，多出的字段无害。
  const masked = maskKey(token)
  return { ok: true, value: { valid: true, key: { source: 'manual', masked }, source: 'manual', masked } }
}

/**
 * 把「页面移除 Key」的 disabled 状态同步进当前快照（v0.9.1，契约 §8.4）。
 * clear-key 之后紧接着的 snapshot 会走 SWR（返回 lastSnapshot）或命中 refresh 的 15s
 * 节流，若不同步，客户端会先看到 disabled=false 的旧值、把区域又显示回来。
 * 只改 opencode 块（tokens / official / limits 原样保留），updatedAt 不变。
 * disabled=true：整块替换成停用空形状；disabled=false：仅当旧块处于停用时清标志，
 * 让下一次采集填充 key/usage（不沿用被停用前的旧额度）。
 */
function syncOpenCodeDisabledSnapshot(rt, disabled) {
  const snapshot = rt && rt.state && isPlainObject(rt.state.lastSnapshot) ? rt.state.lastSnapshot : null
  if (snapshot === null) return
  // 停用/恢复时清掉旧的 OpenCode 错误条目：停用后这些错误已无意义，恢复后由下一次采集重新生成；
  // 否则 SWR / 15s 节流返回旧快照时 footer 还会显示已不存在的 opencode-local 错误。
  if (Array.isArray(snapshot.errors)) {
    snapshot.errors = snapshot.errors.filter(
      (entry) => !isPlainObject(entry) || (entry.source !== 'opencode' && entry.source !== 'opencode-local'),
    )
  }
  if (disabled === true) {
    snapshot.opencode = { ...emptyOpenCode(), disabled: true }
    return
  }
  const previous = isPlainObject(snapshot.opencode) ? snapshot.opencode : null
  if (previous === null || previous.disabled !== true) return
  snapshot.opencode = { ...emptyOpenCode(), disabled: false }
}

/**
 * clear-key：删除对应 provider 的插件手动 key。
 * OpenCode 另支持 v0.9.1 的页面「移除 Key」（契约 §8.4）：
 *  - mode 缺省 / 'manual'：只清插件手动 key（旧行为）；
 *  - mode='disable'：清手动 key + state.opencodeDisabled=true（插件级停用），
 *    best-effort 删除 DSH 凭证记录，不删环境变量 / CLI 登录文件；
 *  - mode='enable'：清除停用标志并重新 resolve（恢复外部 Key）。
 */
async function handleClearKey(rt, payload) {
  const provider = isPlainObject(payload) && payload.provider === 'opencode' ? 'opencode' : 'ollama'
  const mode = isPlainObject(payload) && typeof payload.mode === 'string' ? payload.mode.trim() : ''
  rt.snapshotCache = null

  if (provider === 'opencode') {
    if (mode === 'disable') {
      rt.state.opencodeManualKey = null
      rt.state.opencodeDisabled = true
      syncOpenCodeDisabledSnapshot(rt, true)
      persistState(rt)
      await deleteOpenCodeCredentialRecords(rt)
      return {
        ok: true,
        value: { cleared: true, disabled: true, key: { source: 'none', masked: null } },
      }
    }
    if (mode === 'enable') {
      rt.state.opencodeDisabled = false
      syncOpenCodeDisabledSnapshot(rt, false)
      persistState(rt)
      const keyInfo = await resolveOpenCodeKey(runtimeOpenCodeKeySources(rt)).catch(() => ({
        key: null,
        source: 'none',
        sources: {},
      }))
      return {
        ok: true,
        value: {
          enabled: true,
          disabled: false,
          key: { source: keyInfo.source, masked: maskKey(keyInfo.key) },
        },
      }
    }
    // 缺省 / 'manual'：旧行为，只清插件手动 key。
    rt.state.opencodeManualKey = null
    persistState(rt)
    const keyInfo = await resolveOpenCodeKey(runtimeOpenCodeKeySources(rt)).catch(() => ({
      key: null,
      source: 'none',
      sources: {},
    }))
    return {
      ok: true,
      value: {
        cleared: true,
        key: { source: keyInfo.source, masked: maskKey(keyInfo.key) },
      },
    }
  }

  rt.state.manualKey = null
  persistState(rt)
  const keyInfo = await resolveApiKey(runtimeKeySources(rt)).catch(() => ({
    key: null,
    source: 'none',
    sources: {},
  }))
  return {
    ok: true,
    value: {
      cleared: true,
      key: { source: keyInfo.source, masked: maskKey(keyInfo.key) },
    },
  }
}

/**
 * set-visibility：只更新 provider 显示开关（v0.9.2，契约 §8.5），**不重新采集**。
 * payload { ollama?:boolean, opencode?:boolean }：至少提供一个，且已提供的必须是布尔；
 * 否则 bad-request 且 state 不变。成功后同步 state / snapshotCache / lastSnapshot
 * （否则 snapshot 的 SWR / refresh 节流路径会返回旧开关）并持久化。
 */
async function handleSetVisibility(rt, payload) {
  const patch = isPlainObject(payload) ? payload : {}
  const next = normalizeVisibility(rt && rt.state ? rt.state.visibility : null)
  let provided = 0
  for (const provider of ['ollama', 'opencode']) {
    if (patch[provider] === undefined) continue
    if (typeof patch[provider] !== 'boolean') {
      return fail('bad-request', 'visibility.' + provider + ' 必须是布尔值。', {
        field: provider,
        received: typeof patch[provider],
      })
    }
    next[provider] = patch[provider]
    provided += 1
  }
  if (provided === 0) {
    return fail('bad-request', '缺少 visibility：payload.ollama / payload.opencode 至少提供一个布尔值。', {
      fields: ['ollama', 'opencode'],
    })
  }

  if (!isPlainObject(rt.state)) rt.state = {}
  rt.state.visibility = next
  // 数据不变，不重新采集：直接把新开关写进已保存的快照。
  const cached = rt.snapshotCache && isPlainObject(rt.snapshotCache.value) ? rt.snapshotCache.value : null
  if (cached !== null) cached.visibility = { ...next }
  if (isPlainObject(rt.state.lastSnapshot)) rt.state.lastSnapshot.visibility = { ...next }
  persistState(rt)
  return { ok: true, value: { visibility: { ...next } } }
}

/* ------------------------------------------------------------------ *
 * RPC 信封（沿用 0.2.x 已实测协议，勿改）
 * ------------------------------------------------------------------ */

/**
 * Canonical Connection RPC failure result：
 * error.details 必须是对象——浏览器端 parseConnectionResponse 对缺失 details 的失败
 * 会直接 reject（TypeError: connection: invalid server-response failure）。
 */
export function fail(code, message, details) {
  return {
    ok: false,
    error: {
      code: String(code),
      message: String(message),
      details: isPlainObject(details) ? details : {},
    },
  }
}

export function buildServerResponse(rpcId, result) {
  return { type: 'server-response', rpcId: rpcId, result: result }
}

export function buildBadRequestResponse(rpcId, issues) {
  return buildServerResponse(
    typeof rpcId === 'string' && rpcId !== '' ? rpcId : 'invalid-request',
    fail('bad-request', 'invalid client-request message', { issues: Array.isArray(issues) ? issues : [] }),
  )
}

/**
 * 校验 client-request 信封。返回 { ok, rpcId, method, payload } 或 { ok:false, rpcId, issues }。
 * payload 允许缺省（当 {}）；非对象 payload 也宽容成 {}，避免浏览器端小改动直接 500。
 */
export function validateEnvelope(envelope) {
  if (!isPlainObject(envelope)) {
    return { ok: false, rpcId: null, issues: ['envelope must be a JSON object'] }
  }
  const issues = []
  if (envelope.type !== 'client-request') issues.push('type must be "client-request"')
  if (typeof envelope.rpcId !== 'string') issues.push('rpcId must be a string')
  if (typeof envelope.method !== 'string' || envelope.method === '') {
    issues.push('method must be a non-empty string')
  }
  const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : null
  if (issues.length > 0) return { ok: false, rpcId, issues }
  return {
    ok: true,
    rpcId: envelope.rpcId,
    method: envelope.method,
    payload: isPlainObject(envelope.payload) ? envelope.payload : {},
  }
}

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string' || hostname === '') return false
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
    parts[0] === '127'
  )
}

export function isLoopbackHost(rawHost) {
  let host = typeof rawHost === 'string' ? rawHost.trim() : ''
  if (host === '') return false
  if (host.startsWith('[')) {
    const closing = host.indexOf(']')
    if (closing === -1) return false
    host = host.slice(0, closing + 1)
  } else {
    const colon = host.indexOf(':')
    if (colon !== -1) host = host.slice(0, colon)
  }
  return isLoopbackHostname(host)
}

/** '/ollama-statistical/snapshot' → 'snapshot'；空段 / . / .. 一律视为非法。 */
export function endpointFromPath(channel, pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(channel + '/')) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  if (endpoint.length === 0) return undefined
  if (endpoint.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return undefined
  }
  return endpoint
}

/**
 * 信封 + 路由核心（与 HTTP 解耦，便于单测覆盖 404/415/403/bad-request 分支）。
 * 输入 { method, contentType, host, url, body }；输出 { status, json? , text? }。
 * dispatchFn(endpoint, payload) 由调用方注入，返回 RpcResult。
 */
export async function handleBridgeCore(input, dispatchFn) {
  const method = typeof input.method === 'string' ? input.method : ''
  if (method !== 'POST') return { status: 404, text: 'not found' }

  const contentType = (typeof input.contentType === 'string' ? input.contentType : '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase()
  if (contentType !== 'application/json') {
    return { status: 415, text: 'content type must be application/json' }
  }
  if (typeof input.host !== 'string' || !isLoopbackHost(input.host)) {
    return { status: 403, text: 'forbidden' }
  }

  const raw = typeof input.body === 'string' ? input.body : ''
  let envelope
  try {
    envelope = raw.trim() === '' ? {} : JSON.parse(raw)
  } catch {
    return { status: 400, text: 'body is not JSON' }
  }

  const validated = validateEnvelope(envelope)
  if (!validated.ok) {
    return { status: 200, json: buildBadRequestResponse(validated.rpcId, validated.issues) }
  }

  let pathname = '/'
  try {
    pathname = new URL(typeof input.url === 'string' && input.url !== '' ? input.url : '/', 'http://dsh.internal')
      .pathname
  } catch {
    return { status: 200, json: buildBadRequestResponse(validated.rpcId, ['invalid request url']) }
  }
  const endpoint = endpointFromPath(RPC_CHANNEL, pathname)
  if (endpoint === undefined || endpoint !== validated.method) {
    return {
      status: 200,
      json: buildBadRequestResponse(validated.rpcId, ['url endpoint does not match envelope method']),
    }
  }

  const result = await dispatchFn(endpoint, validated.payload)
  return { status: 200, json: buildServerResponse(validated.rpcId, result) }
}

/** 端点分派：未知 endpoint → 200 + bad-request（契约）。 */
export async function dispatch(rt, endpoint, payload = {}) {
  try {
    switch (endpoint) {
      case 'snapshot':
        return await handleSnapshot(rt, payload)
      case 'refresh':
        return await handleRefresh(rt)
      case 'auth-state':
        return await handleAuthState(rt)
      case 'set-key':
        return await handleSetKey(rt, payload)
      case 'clear-key':
        return await handleClearKey(rt, payload)
      case 'set-visibility':
        return await handleSetVisibility(rt, payload)
      default:
        return fail('bad-request', 'unknown endpoint: ' + String(endpoint), { endpoint: String(endpoint) })
    }
  } catch (error) {
    return fail('internal', '插件内部错误：' + describeError(error), {})
  }
}

/* ------------------------------------------------------------------ *
 * HTTP 桥（镜像 Connection RPC 信封协议）
 * ------------------------------------------------------------------ */

/** 读请求体并按上限拒绝（导出供单测覆盖 413 超长 body 分支）。 */
export function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const abort = (error) => {
      if (done) return
      done = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (done) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buffer.length
      if (size > limit) {
        abort(Object.assign(new Error('request body too large'), { code: 'LIMIT' }))
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => abort(error))
  })
}

function sendPlain(res, status, text) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(text)
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

async function handleHttpRequest(rt, req, res) {
  const outcome = await handleBridgeRequest(rt, req)
  if (outcome.json !== undefined) {
    sendJson(res, outcome.status, outcome.json)
  } else {
    sendPlain(res, outcome.status, outcome.text || '')
  }
}

async function handleBridgeRequest(rt, req) {
  const method = typeof req.method === 'string' ? req.method : ''
  const contentType = typeof req.headers === 'object' && req.headers !== null ? req.headers['content-type'] : ''
  const host = typeof req.headers === 'object' && req.headers !== null ? req.headers.host : ''

  // 先做轻量拒绝，避免为明显非法请求读 body。
  if (method !== 'POST') return { status: 404, text: 'not found' }
  const baseType = (typeof contentType === 'string' ? contentType : '').split(';', 1)[0].trim().toLowerCase()
  if (baseType !== 'application/json') return { status: 415, text: 'content type must be application/json' }
  if (typeof host !== 'string' || !isLoopbackHost(host)) return { status: 403, text: 'forbidden' }

  let body
  try {
    body = await readRequestBody(req, MAX_BODY_BYTES)
  } catch (error) {
    if (error && error.code === 'LIMIT') return { status: 413, text: 'request body too large' }
    return { status: 400, text: 'body is not JSON' }
  }

  return handleBridgeCore(
    { method, contentType, host, url: typeof req.url === 'string' ? req.url : '/', body },
    (endpoint, payload) => dispatch(rt, endpoint, payload),
  )
}

/* ------------------------------------------------------------------ *
 * 插件入口
 * ------------------------------------------------------------------ */

export function apply(ctx) {
  const rt = createRuntime(ctx)
  try {
    loadPersisted(rt)
  } catch (error) {
    console.warn('[ollama-statistical] 读取本地状态失败：' + describeError(error))
  }

  // 1) RPC 路由：webServer 已由 inject 保证就绪。
  try {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: RPC_CHANNEL,
          handler: (req, res) => {
            handleHttpRequest(rt, req, res).catch((error) => {
              console.error('[ollama-statistical] 处理 RPC 请求失败：' + describeError(error))
              try {
                sendPlain(res, 500, 'internal error')
              } catch {
                /* 响应可能已写出 */
              }
            })
          },
        }),
      'ollama-statistical: rpc bridge',
    )
    console.log('[ollama-statistical] RPC 路由已注册：' + RPC_CHANNEL)
  } catch (error) {
    console.error('[ollama-statistical] RPC 路由注册失败：' + describeError(error))
  }

  // 2) 后台保活：每 5 分钟后台重采一次（SWR + 60s 缓存，不会打爆官方 10 请求/分钟限流），
  //    让磁盘 lastSnapshot 不会因为长时间没开面板而变得太旧，下次打开秒开且不至于太陈旧。
  try {
    ctx.effect(
      () =>
        scheduleInterval(
          ctx,
          () => {
            resolveSnapshot(rt, false).catch(() => {
              /* 后台失败静默，等下一轮或用户手动刷新 */
            })
          },
          AUTO_SNAPSHOT_MS,
        ),
      'ollama-statistical: auto snapshot',
    )
  } catch (error) {
    console.error('[ollama-statistical] 自动刷新定时器不可用：' + describeError(error))
  }

  // 3) 启动预热：延迟 8s 后台重采一次，无论内存/磁盘是否已有快照——
  //    有旧快照时 SWR 立即返回并触发后台刷新（打开面板命中新鲜缓存）；
  //    全新安装（无任何快照）则提前把首次采集跑完。全部在后台，不拖慢 DSH 启动。
  try {
    ctx.effect(
      () =>
        scheduleTimeout(
          ctx,
          () => {
            resolveSnapshot(rt, false).catch(() => {
              /* 预热失败无所谓，首次打开面板会再采一次 */
            })
          },
          WARMUP_DELAY_MS,
        ),
      'ollama-statistical: warmup',
    )
  } catch (error) {
    console.error('[ollama-statistical] 预热定时器不可用：' + describeError(error))
  }

  // 4) dispose / HMR 卸载：取消后台补齐和片间定时器，避免旧实例继续读会话日志。
  try {
    ctx.effect(
      () => () => {
        cancelWarm(rt)
      },
      'ollama-statistical: warm cleanup',
    )
  } catch (error) {
    console.error('[ollama-statistical] warm 清理钩子注册失败：' + describeError(error))
  }
}
