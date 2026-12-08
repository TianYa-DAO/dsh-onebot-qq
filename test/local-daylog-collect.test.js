/** test/local-daylog-collect.test.js — 每日状态日志采集（本地、幂等） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectDay, saveDay, readRecentDays, dayKeyOf } from '../plugins/daylog/collect.js'

const DAY = '2026-11-14'
const START = new Date(2026, 10, 14, 0, 0, 0, 0).getTime()

function seed({ rhythm, dream, diary, rows = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daylog-'))
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'logs', 'qq_chat'), { recursive: true })
  if (rhythm) fs.writeFileSync(path.join(dataDir, 'state', 'pacing-rhythm.json'), JSON.stringify(rhythm))
  if (dream) fs.writeFileSync(path.join(dataDir, 'state', 'dream.json'), JSON.stringify(dream))
  if (diary) {
    fs.mkdirSync(path.join(dataDir, 'diary'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'diary', 'DIARY.md'), diary)
  }
  for (const [name, list] of Object.entries(rows)) {
    fs.writeFileSync(path.join(dataDir, 'logs', 'qq_chat', name), list.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  return dataDir
}

test('正常一天：睡点/醒点/时长/夜醒 + 说话计数', () => {
  const dataDir = seed({
    rhythm: { day: DAY, bedtime: 150, sleepMin: 510, allNighter: false, nightWakes: 1 },
    rows: {
      'group_100.jsonl': [
        { ts: START + 3600000, dir: 'in', text: '早' },
        { ts: START + 3600000 + 1000, dir: 'out', text: '早呀' },
        { ts: START + 7200000, dir: 'out', text: '在吗', proactive: true },
      ],
      'private_2842425998.jsonl': [{ ts: START + 9000000, dir: 'in', text: '嗯' }],
    },
  })
  const r = collectDay({ dataDir, nowMs: START + 12 * 3600000, dayKey: DAY })
  assert.equal(r.sleep.bedtime, '02:30')
  assert.equal(r.sleep.wake, '11:00')
  assert.equal(r.sleep.hours, 8.5)
  assert.equal(r.sleep.nightWakes, 1)
  assert.equal(r.talk.out, 2)
  assert.equal(r.talk.proactive, 1, '主动开口要单独计数')
  assert.deepEqual(r.talk.groups, ['100'])
  assert.equal(r.talk.private, 1)
})

test('通宵日：allNighter 为真、时长照记（日历显示 ☕）', () => {
  const dataDir = seed({ rhythm: { day: DAY, bedtime: 178, sleepMin: 528, allNighter: true } })
  const r = collectDay({ dataDir, nowMs: START + 3600000, dayKey: DAY })
  assert.equal(r.sleep.allNighter, true)
  assert.equal(r.sleep.hours, 8.8)
})

test('前一天的归档不计入今天', () => {
  const dataDir = seed({
    rows: { 'group_100.jsonl': [
      { ts: START - 3600000, dir: 'in', text: '昨天' },
      { ts: START + 3600000, dir: 'in', text: '今天' },
    ] },
  })
  const r = collectDay({ dataDir, nowMs: START + 7200000, dayKey: DAY })
  assert.equal(r.talk.in, 1)
})

test('梦与日记：都做过才标记 done', () => {
  const dataDir = seed({
    dream: { lastDreamDay: DAY, themes: ['海', '灯'], mood: 1 },
    diary: `# 日记\n\n## ${DAY}\n\n今天风很大，我把窗关紧了。\n\n他说明天来。\n`,
  })
  const r = collectDay({ dataDir, nowMs: START + 3600000, dayKey: DAY })
  assert.equal(r.dream.done, true)
  assert.deepEqual(r.dream.themes, ['海', '灯'])
  assert.equal(r.diary.done, true)
  assert.ok(r.diary.firstLine.includes('今天风很大'))
})

test('梦是昨天的 → 今天标未做', () => {
  const dataDir = seed({ dream: { lastDreamDay: '2026-11-13', themes: ['旧'], mood: 0 } })
  const r = collectDay({ dataDir, nowMs: START + 3600000, dayKey: DAY })
  assert.equal(r.dream.done, false)
  assert.equal(r.dream.mood, 0)
})

test('幂等：同一份数据算两次结果一致（updatedAt 除外）', () => {
  const dataDir = seed({
    rhythm: { day: DAY, bedtime: 150, sleepMin: 510 },
    rows: { 'group_100.jsonl': [{ ts: START + 1000, dir: 'in', text: 'x' }, { ts: START + 2000, dir: 'out', text: 'y' }] },
  })
  const a = collectDay({ dataDir, nowMs: START + 3600000, dayKey: DAY })
  const b = collectDay({ dataDir, nowMs: START + 7200000, dayKey: DAY })
  const { updatedAt: _a, ...ra } = a
  const { updatedAt: _b, ...rb } = b
  assert.deepEqual(ra, rb)
})

test('saveDay 原子写；readRecentDays 缺的天用 empty 占位', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daylog2-'))
  const rec = collectDay({ dataDir, nowMs: START + 3600000, dayKey: DAY })
  assert.equal(saveDay({ dataDir, record: rec }).ok, true)
  assert.ok(fs.existsSync(path.join(dataDir, 'daylog', `${DAY}.json`)))
  const days = readRecentDays({ dataDir, days: 3, nowMs: START + 3600000 })
  assert.equal(days.length, 3)
  assert.equal(days[0].date, DAY)
  assert.equal(days[0].empty, undefined)
  assert.equal(days[1].empty, true)
})

test('空目录也能出一天（不抛）', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daylog3-'))
  const r = collectDay({ dataDir, nowMs: START, dayKey: DAY })
  assert.equal(r.date, DAY)
  assert.equal(r.talk.messages, 0)
  assert.equal(dayKeyOf(START), DAY)
})
