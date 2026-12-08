/**
 * plugins/daylog/collect.js — 每日状态日志采集（纯本地，0 模型调用）
 *
 * 每天一条 `daylog/YYYY-MM-DD.json`，一天内可多次补写（幂等）：
 *   睡点/醒点/时长/通宵/夜醒  ← state/pacing-rhythm.json + pacing 的运行态
 *   说了多少条 / 主动开口几次  ← logs/qq_chat/*.jsonl
 *   梦（做没做/主题/心情）     ← state/dream.json
 *   日记（写没写/第一句）      ← diary/DIARY.md
 *
 * 纪律：只读文件、只写自己的 json；不调模型、不动别的插件状态。
 */
import fs from 'node:fs'
import path from 'node:path'

const DAY_MS = 86400000

export const dayKeyOf = (ms) => {
  const d = new Date(Number(ms) || Date.now())
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const hhmm = (min) => `${String(Math.floor((Number(min) || 0) / 60) % 24).padStart(2, '0')}:${String(Math.round((Number(min) || 0) % 60)).padStart(2, '0')}`

/** 读一个 json 文件，坏了就当没有 */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/**
 * 统计某个会话归档文件在「当天」的收发条数。
 * @returns {{messages:number, out:number, in:number, proactive:number}}
 */
function countArchive(file, dayStart, dayEnd) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  let out = 0
  let inbound = 0
  let proactive = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let r = null
    try { r = JSON.parse(line) } catch { continue }
    const ts = Number(r?.ts) || 0
    if (ts < dayStart || ts >= dayEnd) continue
    if (r.dir === 'out') {
      out += 1
      if (r.proactive) proactive += 1
    } else if (r.dir === 'in') inbound += 1
  }
  return { messages: out + inbound, out, in: inbound, proactive }
}

/**
 * 生成/更新某一天的日志（幂等：多次调用结果一致，除了 updatedAt）。
 * @param {object} o
 * @param {string} o.dataDir
 * @param {number} [o.nowMs]
 * @param {string} [o.dayKey]
 * @param {object} [o.rhythm]       pacing 的作息（可传可不传；不传就从 state 文件读）
 * @param {object} [o.dreamState]   梦的状态（同上）
 * @returns {object} 当日记录
 */
export function collectDay({ dataDir, nowMs = Date.now(), dayKey = '', rhythm = null, dreamState = null, diaryText = null } = {}) {
  const day = dayKey || dayKeyOf(nowMs)
  const [y, m, d] = day.split('-').map(Number)
  const dayStart = new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime()
  const dayEnd = dayStart + DAY_MS

  // ── 睡眠 ──
  const rh = rhythm || readJson(path.join(dataDir, 'state', 'pacing-rhythm.json')) || {}
  const rhythmForToday = String(rh.day || '') === day ? rh : null
  const sleep = {
    bedtime: rhythmForToday ? hhmm(rhythmForToday.bedtime) : '',
    wake: rhythmForToday ? hhmm(Number(rhythmForToday.bedtime) + Number(rhythmForToday.sleepMin || 0)) : '',
    hours: rhythmForToday ? Math.round((Number(rhythmForToday.sleepMin || 0) / 60) * 10) / 10 : 0,
    allNighter: Boolean(rhythmForToday?.allNighter),
    nightWakes: Number(rhythmForToday?.nightWakes || 0),
  }

  // ── 说话 ──
  const archiveDir = path.join(dataDir, 'logs', 'qq_chat')
  let names = []
  try { names = fs.readdirSync(archiveDir) } catch { names = [] }
  const talk = { messages: 0, out: 0, in: 0, proactive: 0, groups: [], private: 0 }
  for (const name of names) {
    const mm = /^(group|private)_(\d{1,14})\.jsonl$/.exec(name)
    if (!mm) continue
    const c = countArchive(path.join(archiveDir, name), dayStart, dayEnd)
    if (!c || !c.messages) continue
    talk.messages += c.messages
    talk.out += c.out
    talk.in += c.in
    talk.proactive += c.proactive
    if (mm[1] === 'group') talk.groups.push(mm[2])
    else talk.private += 1
  }
  talk.groups = [...new Set(talk.groups)]

  // ── 梦 ──
  const ds = dreamState || readJson(path.join(dataDir, 'state', 'dream.json')) || {}
  const dream = {
    done: String(ds.lastDreamDay || '') === day,
    themes: Array.isArray(ds.themes) ? ds.themes.slice(0, 4) : [],
    mood: Number(ds.mood || 0),
  }

  // ── 日记 ──
  const diary = { done: false, firstLine: '' }
  const dt = diaryText != null ? String(diaryText) : (() => {
    try { return fs.readFileSync(path.join(dataDir, 'diary', 'DIARY.md'), 'utf8') } catch { return '' }
  })()
  if (dt) {
    const idx = dt.indexOf(`## ${day}`)
    if (idx >= 0) {
      const body = dt.slice(idx + day.length + 3).split(/^## /m)[0].trim()
      if (body) {
        diary.done = true
        diary.firstLine = body.replace(/\s+/g, ' ').slice(0, 40)
      }
    }
  }

  const record = {
    date: day,
    sleep,
    talk,
    dream,
    diary,
    updatedAt: nowMs,
  }
  return record
}

/** 写 daylog/YYYY-MM-DD.json（原子写）；返回写入结果 */
export function saveDay({ dataDir, record } = {}) {
  if (!record?.date) return { ok: false, error: 'no-date' }
  const dir = path.join(dataDir, 'daylog')
  const file = path.join(dir, `${record.date}.json`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(record, null, 1), { mode: 0o600 })
    fs.renameSync(tmp, file)
    return { ok: true, file }
  } catch (e) { return { ok: false, error: e.message } }
}

/** 读最近 n 天（新→旧）；没有的天用 null 占位（日历要空格） */
export function readRecentDays({ dataDir, days = 30, nowMs = Date.now() } = {}) {
  const n = Math.max(1, Math.min(366, Number(days) || 30))
  const out = []
  for (let i = 0; i < n; i += 1) {
    const key = dayKeyOf(nowMs - i * DAY_MS)
    const rec = readJson(path.join(dataDir, 'daylog', `${key}.json`))
    out.push(rec ? { ...rec, date: rec.date || key } : { date: key, empty: true })
  }
  return out
}
