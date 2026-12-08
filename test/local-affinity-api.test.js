/** test/local-affinity-api.test.js — 好感度读写（面板用）：只改数据，不动行为 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPacing, REPLY_DEFAULTS } from '../kernel/pacing.js'

const DAY = 86400000
const quiet = { info() {}, warn() {}, debug() {} }

function mk(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aff-'))
  fs.writeFileSync(path.join(dir, 'pacing-interests.json'), JSON.stringify(doc))
  const state = { _s: new Map(), get(k) { if (!this._s.has(k)) this._s.set(k, {}); return this._s.get(k) } }
  let t = Date.parse('2026-11-15T12:00:00+08:00')
  const p = createPacing({ log: quiet, state, clock: { now: () => t }, stateDir: dir })
  p.apply({ merge: { enabled: false }, reply: { ...REPLY_DEFAULTS.reply, enabled: false } })
  return { p, dir, set: (ms) => { t = ms } }
}

test('读：同时给存的值和衰减后', () => {
  const { p } = mk({ topics: [], people: [{ qq: '111111', name: '甲', affinity: 80, why: '常聊', at: Date.parse('2026-11-10T12:00:00+08:00') }] })
  const v = p.interestsAdmin()
  const row = v.people.find((x) => x.qq === '111111')
  assert.equal(row.stored, 80, '存的是 80')
  assert.equal(row.current, 70, '5 天 × 每天 2 分 = 70')
  assert.equal(v.decayPerDay, 2)
})

test('改分数：夹 0~100，at 重置（衰减从此刻重算）', () => {
  const { p } = mk({ topics: [], people: [{ qq: '111111', name: '甲', affinity: 10, why: '', at: Date.parse('2026-11-01T12:00:00+08:00') }] })
  const r = p.interestSet({ kind: 'person', key: '111111', value: 500 })
  assert.equal(r.ok, true)
  assert.equal(r.stored, 100, '500 要夹到 100')
  const row = p.interestsAdmin().people.find((x) => x.qq === '111111')
  assert.equal(row.current, 100, '刚改的分不该立刻掉')
})

test('改名字/原因；不存在就新建', () => {
  const { p } = mk({ topics: [], people: [] })
  const r = p.interestSet({ kind: 'person', key: '222222', name: '小默', value: 66, why: '测试' })
  assert.equal(r.ok, true)
  const row = p.interestsAdmin().people.find((x) => x.qq === '222222')
  assert.equal(row.name, '小默')
  assert.equal(row.stored, 66)
  assert.equal(row.why, '测试')
})

test('话题：同名视为修改，不新增', () => {
  const { p } = mk({ topics: [{ name: '瓦夜', score: 40, why: '', at: Date.now() }], people: [] })
  p.interestSet({ kind: 'topic', key: '瓦夜', value: 90 })
  const v = p.interestsAdmin()
  assert.equal(v.topics.filter((t) => t.name === '瓦夜').length, 1)
  assert.equal(v.topics[0].stored, 90)
})

test('删：删掉就没了；删不存在的报错', () => {
  const { p } = mk({ topics: [], people: [{ qq: '333333', name: '丙', affinity: 50, why: '', at: Date.now() }] })
  assert.equal(p.interestDel({ kind: 'person', key: '333333' }).ok, true)
  assert.equal(p.interestsAdmin().people.length, 0)
  assert.equal(p.interestDel({ kind: 'person', key: '333333' }).ok, false)
})

test('不动其它字段：文件的 topics/people 之外的内容原样保留', () => {
  const doc = { topics: [], people: [{ qq: '444444', name: '丁', affinity: 50, why: '', at: Date.now() }], _note: '别丢我' }
  const { p, dir } = mk(doc)
  p.interestSet({ kind: 'person', key: '444444', value: 70 })
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'pacing-interests.json'), 'utf8'))
  assert.equal(after._note, '别丢我', '未知字段要保留')
  assert.equal(after.people[0].affinity, 70)
})
