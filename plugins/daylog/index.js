/**
 * plugins/daylog/index.js — 每日状态日志 + 睡前日记（id: 'daylog', order: 95）
 *
 * 两件事：
 *   ① 每天把她的状态汇总成 `daylog/YYYY-MM-DD.json`（0 模型调用，幂等补写）
 *   ② 睡前（她作息里的睡点前 15 分钟）写一篇**清醒的**日记 → `diary/DIARY.md`（1 次直连模型调用）
 *
 * 与已有功能的分工：
 *   · 事实条目 → 04:00 每日沉淀（这里不碰记忆库）
 *   · 潜意识   → 梦境日记 dreams/DREAMS.md（深睡中段，另一个插件）
 *   · 这一篇   → 睡前回顾，只写感受与今天发生的事
 */
import fs from 'node:fs'
import path from 'node:path'
import { collectDay, saveDay, readRecentDays, dayKeyOf } from './collect.js'
import { dreamComplete } from '../dream/llm.js'
import { collectFragments } from '../dream/collect.js'

const TICK_MS = 60 * 1000
const BEDTIME_LEAD_MIN = 15

export default {
  id: 'daylog',
  title: '日志与日记',
  order: 95,

  configSchema: {
    enabled: { type: 'bool', default: true, group: '日志', label: '每日状态日志', hint: '把每天的状态（睡没睡、睡多久、说了多少、做没做梦、写没写日记）汇总成一条记录，面板「日历」页看。不调模型。' },
    diaryEnabled: { type: 'bool', default: true, group: '日志', label: '睡前日记', hint: '睡点前 15 分钟写一篇第一人称日记（每天最多一次，1 次模型调用）。只写感受，不写记忆库。' },
    diaryKeepDays: { type: 'int', default: 180, min: 30, max: 730, step: 30, group: '日志', label: '日记保留', unit: '天', hint: '哦' },
    tomorrowHint: { type: 'bool', default: true, group: '日志', label: '第二天提一句「昨天想做的小事」', hint: '日记里的「明天想做的一件小事」会在第二天第一次开口时作为一句轻提示。' },
  },

  setup(bot) {
    const cfg = () => bot.cfg || {}
    const log = bot.log || console
    const dataDir = () => String(bot.core?.dataDir || '.').trim()
    const daylogDir = () => path.join(dataDir(), 'daylog')
    const diaryFile = () => path.join(dataDir(), 'diary', 'DIARY.md')
    const stateFile = () => path.join(dataDir(), 'state', 'daylog.json')
    const enabled = () => cfg().enabled !== false
    const diaryEnabled = () => cfg().diaryEnabled !== false
    const keepDays = () => Math.max(30, Math.min(730, Math.round(Number(cfg().diaryKeepDays) || 180)))

    let state = { lastDiaryDay: '', lastDiaryError: '', tomorrowWant: { day: '', text: '' }, hintedChats: {} }
    try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) } } catch { /* 首次 */ }
    const saveState = () => {
      try {
        fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
        const tmp = `${stateFile()}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 })
        fs.renameSync(tmp, stateFile())
      } catch (e) { log.warn(`[日志] 状态写入失败: ${e.message}`) }
    }

    // ── ① 每日状态汇总（幂等，可随时补写）───────────────
    function refreshToday(nowMs = Date.now(), dayKey = '') {
      const rec = collectDay({ dataDir: dataDir(), nowMs, dayKey })
      saveDay({ dataDir: dataDir(), record: rec })
      return rec
    }

    // ── ② 睡前日记 ────────────────────────────────────
    let writing = false
    async function writeDiary({ force = false, nowMs = Date.now() } = {}) {
      if (!diaryEnabled()) return { ok: false, reason: 'disabled' }
      if (writing) return { ok: false, reason: 'busy' }
      writing = true
      const day = dayKeyOf(nowMs)
      try {
        if (!force && state.lastDiaryDay === day) return { ok: false, reason: 'already' }

        // 素材：今天 00:00 至今（归档），加上最近两天日记防重复
        const todayStart = new Date(nowMs)
        todayStart.setHours(0, 0, 0, 0)
        const hours = Math.max(1, Math.round((nowMs - todayStart.getTime()) / 3600000))
        const frag = collectFragments({ archiveDir: path.join(dataDir(), 'logs', 'qq_chat'), nowMs, hours, maxItems: 36, maxChars: 5000 })
        const recent = readDiaryEntries(2).map((e) => e.content.slice(0, 120))
        const dream = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir(), 'state', 'dream.json'), 'utf8')) } catch { return null } })()

        const prompt = buildDiaryPrompt({ day, fragments: frag.lines, recentDiaries: recent, dream, rhythm: safeRhythm(nowMs) })
        const complete = typeof cfg().completeText === 'function' ? cfg().completeText : dreamComplete
        const gen = await complete({ prompt })
        if (!gen.ok) {
          state.lastDiaryError = `写日记失败: ${gen.error}`
          saveState()
          log.warn(`[日志] ${state.lastDiaryError}`)
          return { ok: false, reason: 'model-failed', error: gen.error }
        }
        const parsed = parseDiaryOutput(gen.text)
        if (!parsed.content) {
          state.lastDiaryError = '日记输出为空'
          saveState()
          return { ok: false, reason: 'empty-output' }
        }
        const wrote = appendDiary({ file: diaryFile(), day, content: parsed.content, meta: parsed.meta, keepDays: keepDays(), nowMs })
        state.lastDiaryDay = day
        state.lastDiaryError = wrote.ok ? '' : `写入失败: ${wrote.error || '?'}`
        if (parsed.meta?.tomorrowWant) state.tomorrowWant = { day, text: String(parsed.meta.tomorrowWant).slice(0, 40) }
        saveState()
        refreshToday(nowMs)
        log.info(`[日记] ${day} 写了一篇（${parsed.content.length} 字${parsed.degraded ? '，格式降级' : ''}）`
          + `${parsed.meta?.tomorrowWant ? `｜明天想做：${parsed.meta.tomorrowWant}` : ''}`)
        return { ok: true, day, content: parsed.content, meta: parsed.meta, degraded: parsed.degraded }
      } finally { writing = false }
    }

    function safeRhythm(nowMs) {
      try {
        const w = bot.pacing?.quietWindowFor?.(nowMs)
        if (!w) return null
        return { bedtime: w.startMin, sleepMin: w.sleepMin, allNighter: !!w.allNighter }
      } catch { return null }
    }

    function readDiaryEntries(n = 3) {
      let text = ''
      try { text = fs.readFileSync(diaryFile(), 'utf8') } catch { return [] }
      const parts = text.split(/^## /m).slice(1)
      return parts.slice(0, Math.max(1, n)).map((p) => {
        const m = /^(\d{4}-\d{2}-\d{2})[^\n]*\n([\s\S]*)$/.exec(p)
        return { day: m?.[1] || '', content: (m?.[2] || p).trim() }
      })
    }

    // ── 调度 ─────────────────────────────────────────
    let timer = null
    function tick() {
      if (!enabled()) return
      try {
        const now = Date.now()
        // 每天补写当日日志（顺便让日历页的数据是新鲜的）
        refreshToday(now)
        // 睡前日记：到「睡点 - 15 分钟」那一小段里写
        if (!diaryEnabled()) return
        const day = dayKeyOf(now)
        if (state.lastDiaryDay === day) return
        const w = bot.pacing?.quietWindowFor?.(now)
        if (!w || w.allNighter) return
        const bedMin = Number(w.startMin) || 0
        const nowD = new Date(now)
        const nowMin = nowD.getHours() * 60 + nowD.getMinutes()
        let diff = bedMin - BEDTIME_LEAD_MIN - nowMin
        if (diff < -720) diff += 1440
        if (diff < 0 || diff > 10) return        // 只在睡点前 15 分钟起的 10 分钟窗口里写
        writeDiary({ nowMs: now }).catch((e) => log.warn(`[日志] 写日记异常: ${e.message}`))
      } catch (e) { log.debug(`[日志] tick 异常: ${e.message}`) }
    }
    const start = () => { if (!timer) { timer = setInterval(tick, TICK_MS); timer.unref?.() } }
    const stop = () => { if (timer) { clearInterval(timer); timer = null } }
    start()
    try { bot.onDispose?.(stop) } catch { /* 老内核 */ }

    // 启动时先补一次今天的日志（让她刚上线就有记录）
    try { refreshToday() } catch (e) { log.debug(`[日志] 首次汇总失败: ${e.message}`) }

    // ── 第二天提一句「昨天想做的小事」──────────────────
    bot.on('before-turn', (ev) => {
      try {
        if (!enabled() || cfg().tomorrowHint === false) return
        if (!ev?.wake || ev.wake.kind === 'welcome' || ev.wake.kind === 'proactive') return
        const day = dayKeyOf(Date.now())
        const want = state.tomorrowWant || {}
        if (!want.text || want.day === day) return          // 只提"昨天"写的
        const key = String(ev.chatKey || '')
        if (!key || state.hintedChats?.[key] === day) return
        state.hintedChats = { ...(state.hintedChats || {}), [key]: day }
        saveState()
        ev.hint.push(`[你昨天写日记时想做的一件小事：${want.text}。今天想不想做，随你]`)
      } catch { /* 提示失败不影响回话 */ }
    })

    // 暴露给控制台
    bot.shared.daylogRead = ({ days = 30 } = {}) => readRecentDays({ dataDir: dataDir(), days })
    bot.shared.daylogRefresh = () => refreshToday()
    bot.shared.diaryWrite = writeDiary
    bot.shared.diaryRead = ({ days = 3 } = {}) => readDiaryEntries(days)
    bot.shared.daylogStatus = () => ({ ...state, diaryFile: diaryFile() })
    log.info(`[日志] 已就绪：每日日志 ${daylogDir()}｜睡前日记 ${diaryFile()}`)
  },
}

/** 日记提示词：清醒、回顾、不写事实库 */
export function buildDiaryPrompt({ day, fragments = [], recentDiaries = [], dream = null, rhythm = null } = {}) {
  const frag = fragments.length ? fragments.join('\n') : '(今天没留下什么话)'
  const recent = recentDiaries.length ? `\n\n最近两篇你写过（别重复同样的开头和句式）：\n${recentDiaries.map((d) => `- ${d}`).join('\n')}` : ''
  const dreamLine = dream && String(dream.lastDreamDay || '') === day && (dream.themes || []).length
    ? `\n\n昨夜你梦见：${dream.themes.join('、')}（心情 ${dream.mood > 0 ? '亮' : dream.mood < 0 ? '沉' : '平常'}）。`
    : ''
  const bedLine = rhythm && !rhythm.allNighter
    ? `\n\n现在是睡前（你大概 ${String(Math.floor(rhythm.bedtime / 60)).padStart(2, '0')}:${String(rhythm.bedtime % 60).padStart(2, '0')} 睡）。`
    : '\n\n今天你熬着没睡，天快亮了。'
  return `【后台写作任务】这一轮不是聊天：**本会话没有任何 QQ 工具，也不用发消息**。不要在回复里调用工具；你写的字会被存进日记文件。

你是绘梨衣。今天要结束了，你想在睡前写几句。${bedLine}${dreamLine}

【今天发生过的片段】
${frag}${recent}

要求（严格遵守）：
- 第一人称，100~200 字，中文，短句为主
- 不要标题、不要列表、不要 markdown；不要写"今天是几月几号"这种总结陈词
- 只写**感受、画面、和今天真实发生的事**；不要列事实条目，不要写成记忆清单
- 可以写一个人、一句话、一个念头怎么留在你心里的
- 不要提 AI、模型、机器人、程序
- 最后另起一行，输出一行 META JSON（只这一行）：
META: {"mood":-2到2的整数,"keyEvents":["今天发生的事，最多3条，每条不超过15字"],"tomorrowWant":"明天想做的一件小事，一句话；没有就空字符串"}

只输出正文和那一行 META，不要别的话。`
}

/** 解析日记输出（容错：没有 META 也保留正文） */
export function parseDiaryOutput(raw) {
  const text = String(raw || '').trim()
  const fallback = { content: '', meta: { mood: 0, keyEvents: [], tomorrowWant: '' }, degraded: true, reason: 'empty' }
  if (!text) return fallback
  const mi = text.search(/\bMETA\s*[:：]/i)
  const head = mi >= 0 ? text.slice(0, mi) : text
  const metaRaw = mi >= 0 ? text.slice(mi).replace(/^\s*META\s*[:：]\s*/i, '').trim() : ''
  let content = head.replace(/^\s*(DIARY|日记)\s*[:：]\s*/i, '').trim()
  content = content.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim()
  const meta = { mood: 0, keyEvents: [], tomorrowWant: '' }
  let degraded = false
  let reason = ''
  if (!content) { degraded = true; reason = 'no-content' }
  if (metaRaw) {
    let obj = null
    try { obj = JSON.parse(metaRaw.replace(/```[a-z]*/gi, '').replace(/```/g, '').trim()) } catch {
      const m = /\{[\s\S]*\}/.exec(metaRaw)
      if (m) { try { obj = JSON.parse(m[0]) } catch { obj = null } }
    }
    if (obj && typeof obj === 'object') {
      meta.mood = Math.max(-2, Math.min(2, Math.round(Number(obj.mood) || 0)))
      if (Array.isArray(obj.keyEvents)) meta.keyEvents = obj.keyEvents.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3)
      if (obj.tomorrowWant) meta.tomorrowWant = String(obj.tomorrowWant).slice(0, 40)
    } else { degraded = true; reason = 'bad-meta' }
  } else { degraded = true; reason = 'no-meta' }
  return { content, meta, degraded, reason }
}

/** 追加日记（新→旧，按日期倒序，滚动裁剪） */
export function appendDiary({ file, day, content, meta = null, keepDays = 180, nowMs = Date.now() }) {
  const body = String(content || '').trim()
  if (!body || !day) return { ok: false, error: 'empty' }
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { text = '# 日记\n\n她睡前写的。按日期倒序。\n' }
  if (!text.trim()) text = '# 日记\n\n她睡前写的。按日期倒序。\n'
  const head = text.split(/^## /m)[0].trim()
  const parts = text.split(/^## /m).slice(1)
  const entries = []
  for (const p of parts) {
    const m = /^(\d{4}-\d{2}-\d{2})[^\n]*\n([\s\S]*)$/.exec(p)
    if (m) entries.push({ day: m[1], body: m[2].trim() })
  }
  const metaLine = meta && (meta.mood || meta.tomorrowWant)
    ? `\n\n<!-- 心情 ${meta.mood}${meta.tomorrowWant ? ` · 明天想做：${meta.tomorrowWant}` : ''} -->`
    : ''
  const idx = entries.findIndex((e) => e.day === day)
  if (idx >= 0) entries[idx].body = `${body}${metaLine}\n\n${entries[idx].body}`
  else entries.push({ day, body: `${body}${metaLine}` })
  entries.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
  const kept = entries.slice(0, Math.max(1, Number(keepDays) || 180))
  const out = `${head}\n\n${kept.map((e) => `## ${e.day}\n\n${e.body}`).join('\n\n')}\n`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, out, { mode: 0o600 })
    fs.renameSync(tmp, file)
    return { ok: true, bytes: Buffer.byteLength(out, 'utf8') }
  } catch (e) { return { ok: false, error: e.message } }
}
