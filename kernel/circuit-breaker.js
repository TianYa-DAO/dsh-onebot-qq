/**
 * kernel/circuit-breaker.js — **模型失败熔断器**（按会话/chatKey 计，不按 sessionId）。
 *
 * 为什么需要它：
 *   如果未来换的 provider / 某个词进了长期记忆或人设，模型可能**每轮都报错**。
 *   机器人现在的行为是「出错就发一句 ⚠️ 出错了」，但下一条用户消息照样再调一次模型 ——
 *   每轮 1~6 次调用、额度会被慢慢烧光，而且没有任何"连续失败就停手"的机制。
 *
 * 策略（按会话独立计数）：
 *   · `turn/end` 的 reason 为 `error` → 连续失败 +1；`completed` → 清零；`aborted` → 不计；
 *   · 连续失败 ≥ threshold（默认 4）→ 进入熔断：停 cooldownMin（默认 30）分钟，**一次模型都不调**；
 *   · 熔断期间正常用户消息：每个冷却期只回一句固定话术（不走模型）；主动接话/续聊轮直接静默跳过；
 *   · 冷却结束 → 只放行 **1 次探测**：成功 → 完全重置（fails=0，冷却回默认）；
 *     失败 → 冷却翻倍（30 → 60 → 120 → 240 封顶）。
 *
 * 纪律：
 *   · 阈值/冷却**每次现读**配置（`getConfig()`），支持控制台热改；不在这里算死。
 *   · 计数按 chatKey：会话被重建（sessionId 变了）也还是同一条线。
 *   · 状态全在内存（进程重启即清零，够用）：`status()` 给控制台/自检读。
 *   · 本模块**不碰模型**、不 import DSH：只做状态机，出站/日志由宿主注入。
 */

/** 配置缺省值（与 kernel/config-store.js 的 defaultConfig 保持一致）。 */
export const CIRCUIT_DEFAULTS = Object.freeze({
  enabled: true,
  threshold: 4,
  cooldownMin: 30,
  notify: true,
})

/** 冷却翻倍的上限（分钟）。 */
export const CIRCUIT_MAX_COOLDOWN_MIN = 240

/** 探测轮一直没有 turn/end（提交失败 / 事件丢失）时的兜底：超过这么久按"探测失败"处理。 */
export const CIRCUIT_PROBE_STALE_MS = 10 * 60 * 1000

/** 熔断期间回给普通用户的那句固定话术（不经过模型）。 */
export const CIRCUIT_OPEN_REPLY = '我这会儿有点不对劲，等会儿再跟我说呀'

const MINUTE_MS = 60 * 1000

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

function intInRange(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 归一配置（非法值按默认 + 范围夹取，配置手滑写坏也不会把熔断器搞崩）。 */
export function normalizeCircuitConfig(raw) {
  const cfg = isPlainObject(raw) ? raw : {}
  return {
    enabled: cfg.enabled !== false,
    threshold: intInRange(cfg.threshold, CIRCUIT_DEFAULTS.threshold, 1, 20),
    cooldownMin: intInRange(cfg.cooldownMin, CIRCUIT_DEFAULTS.cooldownMin, 1, 720),
    notify: cfg.notify !== false,
  }
}

/** 把错误文本压成一行摘要（告警/日志用）。 */
export function summarizeError(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * 从 `turn/end` 事件里取本轮结果。
 * 兼容两种形状：
 *   · DSH 真实事件：`{ type:'turn/end', data:{ turn, reason:{ kind:'error'|'completed'|'aborted', error?:{message} } } }`
 *   · 简化/旧形状：`{ type:'turn/end', reason:'error' }`
 * @returns {{kind:'completed'|'error'|'aborted'|string, error:string}}
 */
export function turnEndOutcome(event) {
  const raw = event?.reason ?? event?.data?.reason
  let kind = ''
  let error = ''
  if (typeof raw === 'string') {
    kind = raw
  } else if (isPlainObject(raw)) {
    kind = String(raw.kind || raw.type || '')
    const err = raw.error
    if (isPlainObject(err)) error = String(err.message || err.code || '')
    else if (typeof err === 'string') error = err
    else if (typeof raw.reason === 'string') error = raw.reason
    else if (isPlainObject(raw.reason)) error = String(raw.reason.message || raw.reason.kind || '')
  }
  return { kind: kind.trim().toLowerCase(), error: summarizeError(error) }
}

/**
 * 建一个按 chatKey 计数的熔断器。
 *
 * @param {object} [opts]
 * @param {object} [opts.log]       宿主日志（需有 info/warn/debug）
 * @param {{now:()=>number}} [opts.clock] 时钟（测试注入；默认 Date.now）
 * @param {()=>object} [opts.getConfig] 每次现读配置：`{enabled,threshold,cooldownMin,notify}`
 * @param {(info:{chatKey:string,fails:number,cooldownMin:number,error:string,untilAt:number})=>any} [opts.notifyAdmin]
 *        熔断时私聊主人的告警（由宿主实现；本模块只调用一次，失败只记日志）
 */
export function createCircuitBreaker({ log = console, clock = null, getConfig = () => ({}), notifyAdmin = null } = {}) {
  /** @type {Map<string, object>} chatKey → 熔断状态槽 */
  const slots = new Map()
  const now = () => {
    try {
      const t = Number(clock?.now?.())
      return Number.isFinite(t) ? t : Date.now()
    } catch {
      return Date.now()
    }
  }
  const readConfig = () => normalizeCircuitConfig(typeof getConfig === 'function' ? getConfig() : {})

  function slotOf(chatKey) {
    let slot = slots.get(chatKey)
    if (!slot) {
      slot = {
        fails: 0,          // 连续失败轮数
        open: false,       // 是否处于熔断
        cooldownMin: 0,    // 当前这次熔断的冷却（探测失败会翻倍）
        untilAt: 0,        // 冷却结束时间戳（ms）
        replied: false,    // 本冷却期是否已经回过固定话术
        probeAllowed: false, // 冷却结束后是否已放行探测（一次性）
        probeAt: 0,        // 放行探测的时刻（兜底超时用）
        lastError: '',     // 最近一次错误摘要
        lastFailAt: 0,
        trippedAt: 0,
        trips: 0,          // 累计熔断次数
        notified: false,   // 本次熔断是否已告警过主人
      }
      slots.set(chatKey, slot)
    }
    return slot
  }

  function snapshot(chatKey, slot, t = now()) {
    return {
      chatKey,
      fails: slot.fails,
      open: slot.open,
      cooling: slot.open && t < slot.untilAt,
      cooldownMin: slot.cooldownMin,
      untilAt: slot.untilAt,
      remainingMs: slot.open ? Math.max(0, slot.untilAt - t) : 0,
      probeAllowed: slot.probeAllowed,
      replied: slot.replied,
      trips: slot.trips,
      lastError: slot.lastError,
      lastFailAt: slot.lastFailAt,
      trippedAt: slot.trippedAt,
    }
  }

  /** 冷却翻倍（探测失败/探测超时共用），返回新的冷却分钟数。 */
  function doubleCooldown(chatKey, slot, cfg) {
    const cap = Math.max(CIRCUIT_MAX_COOLDOWN_MIN, cfg.cooldownMin)
    const base = Math.max(slot.cooldownMin, cfg.cooldownMin)
    slot.cooldownMin = Math.min(base * 2, cap)
    slot.untilAt = now() + slot.cooldownMin * MINUTE_MS
    slot.probeAllowed = false
    slot.probeAt = 0
    slot.replied = false   // 新的冷却期：允许再回一句固定话术
    log.warn(`[熔断] ${chatKey} 探测失败 → 冷却翻倍到 ${slot.cooldownMin} 分钟（再停 ${slot.cooldownMin} 分钟不调模型）`)
    return slot.cooldownMin
  }

  /** 进入熔断。 */
  function trip(chatKey, slot, cfg) {
    const t = now()
    slot.open = true
    slot.cooldownMin = cfg.cooldownMin
    slot.untilAt = t + cfg.cooldownMin * MINUTE_MS
    slot.replied = false
    slot.probeAllowed = false
    slot.probeAt = 0
    slot.trippedAt = t
    slot.trips += 1
    slot.notified = false
    log.warn(`[熔断] ${chatKey} 连续 ${slot.fails} 轮失败 → 停 ${cfg.cooldownMin} 分钟不再调用模型`)
    if (cfg.notify && typeof notifyAdmin === 'function' && !slot.notified) {
      slot.notified = true
      // 告警是"锦上添花"：异步发，失败只记日志，绝不反过来影响熔断状态
      Promise.resolve()
        .then(() => notifyAdmin({
          chatKey,
          fails: slot.fails,
          cooldownMin: slot.cooldownMin,
          error: slot.lastError,
          untilAt: slot.untilAt,
        }))
        .catch((e) => log.warn(`[熔断] 告警私聊发送失败 (${chatKey}): ${e?.message || e}`))
    }
  }

  /**
   * 记一轮失败（turn/end reason=error；或探测轮提交失败）。
   * @param {string} chatKey
   * @param {{error?:string, probe?:boolean}} [opts] probe=true 表示这是冷却后放行的那次探测
   */
  function recordFailure(chatKey, { error = '', probe = false } = {}) {
    const cfg = readConfig()
    if (!cfg.enabled) return { action: 'disabled' }
    const slot = slotOf(chatKey)
    const t = now()
    slot.fails += 1
    if (error) slot.lastError = summarizeError(error)
    slot.lastFailAt = t

    if (slot.open) {
      // 冷却已到期（或就是那次探测）再失败 → 探测失败：冷却翻倍
      const isProbeFailure = probe || slot.probeAllowed || t >= slot.untilAt
      if (isProbeFailure) {
        doubleCooldown(chatKey, slot, cfg)
        return { action: 'probe-failed', slot: snapshot(chatKey, slot, t) }
      }
      log.warn(`[熔断] ${chatKey} 冷却期内又结束了一轮失败（不计探测；剩余 ${Math.ceil((slot.untilAt - t) / MINUTE_MS)} 分钟）`)
      return { action: 'failed-during-open', slot: snapshot(chatKey, slot, t) }
    }

    if (slot.fails >= cfg.threshold) {
      trip(chatKey, slot, cfg)
      return { action: 'tripped', slot: snapshot(chatKey, slot, t) }
    }
    log.warn(`[熔断] ${chatKey} 本轮失败（连续 ${slot.fails}/${cfg.threshold}）：${slot.lastError || '无错误信息'}`)
    return { action: 'failed', slot: snapshot(chatKey, slot, t) }
  }

  /** 记一轮成功：完全清零（探测成功即解除熔断；普通成功也清零连续失败）。 */
  function recordSuccess(chatKey) {
    const slot = slots.get(chatKey)
    if (!slot) return { action: 'clean' }
    const wasOpen = slot.open
    const prevFails = slot.fails
    slots.delete(chatKey)
    if (wasOpen) log.info(`[熔断] ${chatKey} 探测成功 → 熔断解除（连续失败 ${prevFails} 次清零，冷却回默认）`)
    else if (prevFails > 0) log.info(`[熔断] ${chatKey} 本轮成功 → 连续失败清零（之前 ${prevFails} 次）`)
    return { action: wasOpen ? 'recovered' : 'reset' }
  }

  /**
   * 一轮结束（`turn/end`）记账。
   * @param {string} chatKey
   * @param {object} event  DSH 的 turn/end 事件（也兼容简化形状）
   * @param {{probe?:boolean}} [opts] 本轮是否是冷却后的探测轮
   */
  function recordTurnEnd(chatKey, event, { probe = false } = {}) {
    const key = String(chatKey || '')
    if (!key) return { action: 'ignored' }
    const cfg = readConfig()
    if (!cfg.enabled) return { action: 'disabled' }
    const { kind, error } = turnEndOutcome(event)
    if (kind === 'completed') return recordSuccess(key)
    if (kind === 'error') return recordFailure(key, { error, probe })
    if (kind === 'aborted') {
      // 取消/中断不算失败也不算成功：不动计数；若恰好是探测轮，释放探测名额（否则会一直卡到超时兜底）
      const slot = slots.get(key)
      if (slot?.probeAllowed) {
        slot.probeAllowed = false
        slot.probeAt = 0
        log.info(`[熔断] ${key} 探测轮被取消（aborted）→ 释放探测名额，下一条消息可再探测一次`)
      }
      log.debug(`[熔断] ${key} 本轮 aborted（不计入连续失败）`)
      return { action: 'ignored' }
    }
    // max-tokens / blocked 等其它 reason：不按失败计（不是 provider 报错），但同样别把探测名额卡死
    const slot = slots.get(key)
    if (slot?.probeAllowed) {
      slot.probeAllowed = false
      slot.probeAt = 0
      log.info(`[熔断] ${key} 探测轮以 reason=${kind || '(空)'} 结束（不计失败）→ 释放探测名额`)
    }
    log.debug(`[熔断] ${key} 本轮 reason=${kind || '(空)'}（不计入连续失败）`)
    return { action: 'ignored' }
  }

  /**
   * 探测轮没跑起来就失败了（prompt 提交失败 / 会话彻底不存在）：
   * 只负责清掉"探测已放行"的挂起状态，**不**把普通轮也计入连续失败（那种情况没调模型，不烧额度）。
   */
  function recordTurnNotStarted(chatKey, { probe = false, error = '' } = {}) {
    const key = String(chatKey || '')
    if (!key) return { action: 'ignored' }
    const cfg = readConfig()
    if (!cfg.enabled) return { action: 'disabled' }
    const slot = slots.get(key)
    if (!slot?.open) return { action: 'ignored' }
    if (!probe && !slot.probeAllowed) return { action: 'ignored' }
    if (error) slot.lastError = summarizeError(error)
    log.warn(`[熔断] ${key} 探测轮没能跑起来（${slot.lastError || '未知原因'}）→ 按探测失败处理`)
    return recordFailure(key, { error, probe: true })
  }

  /**
   * 熔断闸门：`runTurn` 最开头调用（**必须在 ensureSession 之前**，熔断期间一次模型都不调）。
   * @param {string} chatKey
   * @param {{selfInitiated?:boolean}} [opts] selfInitiated = 主动接话/续聊（没人等着，静默跳过）
   * @returns {{allow:boolean, action:string, replyText:string, silent:boolean,
   *   remainingMs?:number, cooldownMin?:number, untilAt?:number, fails?:number}}
   */
  function guard(chatKey, { selfInitiated = false } = {}) {
    const cfg = readConfig()
    if (!cfg.enabled) {
      if (slots.size) {
        slots.clear()
        log.info('[熔断] 已禁用 → 清空全部熔断状态（恢复每轮正常调用模型）')
      }
      return { allow: true, action: 'disabled', replyText: '', silent: false }
    }
    const key = String(chatKey || '')
    if (!key) return { allow: true, action: 'no-chat-key', replyText: '', silent: false }
    const slot = slots.get(key)
    if (!slot?.open) return { allow: true, action: 'closed', replyText: '', silent: false }
    const t = now()

    // 兜底：探测轮迟迟没有 turn/end（提交失败/事件丢失）→ 别永久卡在"探测已放行"
    if (slot.probeAllowed && slot.probeAt > 0 && t - slot.probeAt > CIRCUIT_PROBE_STALE_MS) {
      log.warn(`[熔断] ${key} 探测轮超过 ${Math.round(CIRCUIT_PROBE_STALE_MS / MINUTE_MS)} 分钟没有结束 → 按探测失败处理`)
      slot.probeAllowed = false
      slot.probeAt = 0
      slot.cooldownMin = Math.max(slot.cooldownMin, cfg.cooldownMin)
      slot.untilAt = t + slot.cooldownMin * MINUTE_MS
      slot.replied = false
    }

    if (t < slot.untilAt) {
      // 熔断冷却中：不调模型；普通用户消息每个冷却期只回一句固定话术，主动接话静默
      const replyText = !selfInitiated && !slot.replied ? CIRCUIT_OPEN_REPLY : ''
      if (replyText) slot.replied = true
      return {
        allow: false,
        action: 'open',
        replyText,
        silent: selfInitiated,
        remainingMs: slot.untilAt - t,
        cooldownMin: slot.cooldownMin,
        untilAt: slot.untilAt,
        fails: slot.fails,
      }
    }

    // 冷却结束：只放行一次探测
    if (slot.probeAllowed) {
      // 探测轮已经在跑（还没 turn/end）→ 继续挡，别叠第二次调用
      const replyText = !selfInitiated && !slot.replied ? CIRCUIT_OPEN_REPLY : ''
      if (replyText) slot.replied = true
      return { allow: false, action: 'probe-inflight', replyText, silent: selfInitiated, remainingMs: 0, cooldownMin: slot.cooldownMin, untilAt: slot.untilAt, fails: slot.fails }
    }
    slot.probeAllowed = true
    slot.probeAt = t
    log.info(`[熔断] ${key} 冷却结束 → 放行 1 次探测（失败则冷却翻倍）`)
    return { allow: true, action: 'probe', probe: true, replyText: '', silent: false, cooldownMin: slot.cooldownMin, untilAt: slot.untilAt, fails: slot.fails }
  }

  /** 可观测状态（bot.shared.circuitStatus() / 控制台自检读）。 */
  function status() {
    const cfg = readConfig()
    const t = now()
    const chats = {}
    let openCount = 0
    for (const [key, slot] of slots) {
      chats[key] = snapshot(key, slot, t)
      if (slot.open && t < slot.untilAt) openCount += 1
    }
    return {
      enabled: cfg.enabled,
      threshold: cfg.threshold,
      cooldownMin: cfg.cooldownMin,
      notify: cfg.notify,
      maxCooldownMin: CIRCUIT_MAX_COOLDOWN_MIN,
      openCount,
      chats,
    }
  }

  /** 手动清一条线（控制台/运维用；测试也用它复位）。 */
  function reset(chatKey) {
    const key = String(chatKey || '')
    const had = slots.delete(key)
    if (had) log.info(`[熔断] ${key} 状态已手动清空`)
    return had
  }

  return {
    guard,
    recordTurnEnd,
    recordFailure,
    recordTurnNotStarted,
    recordSuccess,
    status,
    reset,
    config: readConfig,
  }
}
