/** test/local-daylog-plugin.test.js — 日志插件 + 睡前日记（整链，不碰真网络） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin, { buildDiaryPrompt, parseDiaryOutput, appendDiary } from '../plugins/daylog/index.js'

const NOW = Date.now()
const H = 3600000

function makeBot({ dataDir, cfg = {}, modelText }) {
  const shared = {}
  const stages = []
  const bot = {
    id: 'daylog',
    cfg: {
      enabled: true, diaryEnabled: true, diaryKeepDays: 180, tomorrowHint: true,
      completeText: async () => ({ ok: true, text: modelText ?? 'DIARY: 今天风大，我把窗关紧了，屋里还有一点亮。\nMETA: {"mood":1,"keyEvents":["窗关紧了"],"tomorrowWant":"去看那条街"}' }),
      ...cfg,
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    core: { dataDir },
    pacing: { quietWindowFor: () => ({ startMin: 150, sleepMin: 480, allNighter: false }) },
    state: { get: () => ({}) },
    shared,
    registerTool() {},
    on(stage, fn) { stages.push([stage, fn]) },
  }
  return { bot, shared, stages }
}

function boot(t, opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daylogp-'))
  fs.mkdirSync(path.join(dataDir, 'logs', 'qq_chat'), { recursive: true })
  const rows = []
  // ⚠️ 跨零点容错：把样本钉在"今天之内"（否则 00:0x 跑测试时 NOW-2h 属于昨天，今天的记录当然是 0 条）
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
  const base = Math.max(dayStart.getTime() + 60000, NOW - 2 * H)
  for (let i = 0; i < 4; i += 1) {
    rows.push({ ts: base + i * 60000, dir: 'in', text: `今天第${i}句`, sender: { qq: '2842425998', name: '主人' } })
    rows.push({ ts: base + i * 60000 + 1000, dir: 'out', text: '嗯' })
  }
  fs.writeFileSync(path.join(dataDir, 'logs', 'qq_chat', 'private_2842425998.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const h = makeBot({ dataDir, ...opts })
  plugin.setup(h.bot)
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  return { ...h, dataDir, diary: path.join(dataDir, 'diary', 'DIARY.md') }
}

test('启动就写当天日志（不用等 tick）', async (t) => {
  const h = boot(t)
  // ⚠️ 跨零点容错：23:59 启动写的可能是"昨天"，读"今天"就是空的
  const days = h.shared.daylogRead({ days: 2 })
  const filled = days.filter((d) => !d.empty)
  assert.ok(filled.length >= 1, '启动就该写一份日志（昨天或今天）')
  assert.ok(filled[0].talk.out >= 4, `日志里应有她发的消息：${JSON.stringify(filled[0].talk)}`)
})

test('写睡前日记：落盘 + 状态 + 当天日志标记 done', async (t) => {
  const h = boot(t)
  const r = await h.shared.diaryWrite({ force: true })
  assert.equal(r.ok, true, `应成功：${JSON.stringify(r)}`)
  assert.ok(fs.existsSync(h.diary))
  const text = fs.readFileSync(h.diary, 'utf8')
  assert.ok(text.includes('今天风大'))
  assert.ok(text.includes('明天想做：去看那条街'))
  const st = h.shared.daylogStatus()
  assert.ok(st.lastDiaryDay, '要记下今天写过')
  const today = h.shared.daylogRead({ days: 1 })[0]
  assert.equal(today.diary.done, true)
})

test('幂等：同一天第二次不重复写、不重复调模型', async (t) => {
  const h = boot(t)
  await h.shared.diaryWrite({ force: true })
  let calls = 0
  h.bot.cfg.completeText = async () => { calls += 1; return { ok: true, text: 'DIARY: x\nMETA: {"mood":0,"keyEvents":[],"tomorrowWant":""}' } }
  const r = await h.shared.diaryWrite({})
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'already')
  assert.equal(calls, 0)
})

test('模型失败 → 不写文件、记错误、不抛', async (t) => {
  const h = boot(t, { cfg: { completeText: async () => ({ ok: false, text: '', error: 'provider down' }) } })
  const r = await h.shared.diaryWrite({ force: true })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'model-failed')
  assert.equal(fs.existsSync(h.diary), false)
  assert.ok(String(h.shared.daylogStatus().lastDiaryError).includes('provider down'))
})

test('第二天提示：昨天想做的小事只提一次/每会话', async (t) => {
  const h = boot(t)
  await h.shared.diaryWrite({ force: true })
  // 手工把"昨天"挪到前一天
  const st = h.shared.daylogStatus()
  const day = new Date(NOW); day.setDate(day.getDate() - 1)
  const y = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  h.bot.shared.daylogStatus() // 保持接口存在
  const before = h.stages.find(([s]) => s === 'before-turn')[1]
  // 直接改内部状态文件
  const sf = path.join(h.dataDir, 'state', 'daylog.json')
  const raw = JSON.parse(fs.readFileSync(sf, 'utf8'))
  raw.tomorrowWant = { day: y, text: '去看那条街' }
  raw.lastDiaryDay = y
  fs.writeFileSync(sf, JSON.stringify(raw))
  // 重新 setup 读新状态
  const h2 = makeBot({ dataDir: h.dataDir })
  plugin.setup(h2.bot)
  const b2 = h2.stages.find(([s]) => s === 'before-turn')[1]
  const ev1 = { chatKey: 'private:1', wake: { kind: 'at' }, hint: [] }
  const ev2 = { chatKey: 'private:1', wake: { kind: 'at' }, hint: [] }
  b2(ev1); b2(ev2)
  assert.equal(ev1.hint.length, 1, '昨天写过就该提一句')
  assert.ok(ev1.hint[0].includes('去看那条街'))
  assert.equal(ev2.hint.length, 0, '同会话不重复提')
})

test('解析：正常 / 只有正文 / 垃圾', () => {
  const ok = parseDiaryOutput('DIARY: 今天很好。\nMETA: {"mood":-1,"keyEvents":["a","b","c","d"],"tomorrowWant":"出门"}')
  assert.equal(ok.degraded, false)
  assert.equal(ok.meta.mood, -1)
  assert.equal(ok.meta.keyEvents.length, 3, 'keyEvents 最多 3 条')
  assert.equal(ok.meta.tomorrowWant, '出门')
  const noMeta = parseDiaryOutput('DIARY: 只有正文。')
  assert.equal(noMeta.degraded, true)
  assert.ok(noMeta.content.includes('只有正文'))
  const junk = parseDiaryOutput('???')
  assert.equal(junk.degraded, true)
})

test('日记文件：新→旧排序、同一天合并、裁剪', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'diary-'))
  const file = path.join(d, 'DIARY.md')
  appendDiary({ file, day: '2026-11-14', content: '第一篇', nowMs: NOW })
  appendDiary({ file, day: '2026-11-13', content: '更早的', nowMs: NOW })
  let text = fs.readFileSync(file, 'utf8')
  assert.ok(text.indexOf('2026-11-14') < text.indexOf('2026-11-13'), '新的在上面')
  appendDiary({ file, day: '2026-11-14', content: '同一天补的', nowMs: NOW })
  text = fs.readFileSync(file, 'utf8')
  assert.equal((text.match(/^## /gm) || []).length, 2, '同一天不新增段落')
  assert.ok(text.includes('同一天补的'))
  appendDiary({ file, day: '2026-11-12', content: '第三篇', keepDays: 2, nowMs: NOW })
  text = fs.readFileSync(file, 'utf8')
  assert.equal((text.match(/^## /gm) || []).length, 2, 'keepDays=2 只留两段')
})

test('提示词：带今天素材、要求只写感受、给了 META', () => {
  const p = buildDiaryPrompt({ day: '2026-11-14', fragments: ['20:00 私聊｜主人: 在吗 ／ 我: 在'], dream: { lastDreamDay: '2026-11-14', themes: ['海'], mood: 1 }, rhythm: { bedtime: 150, sleepMin: 480 } })
  assert.ok(p.includes('在吗'))
  assert.ok(p.includes('只写**感受'))
  assert.ok(p.includes('META:'))
  assert.ok(p.includes('海'))
})
