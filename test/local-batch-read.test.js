/**
 * test/local-batch-read.test.js — 「像真人一样读完再回」（2026-11-21）
 *
 * 症状：消息一多她就一条一条回，顺序看着错乱。
 * 根因：合批上限 6 秒 + 出站一轮要 12~20 秒 → 她忙着的时候还在按 6 秒放批，
 *       后面的批排队依次执行，每批只看到一小段时间的消息。
 * 新行为：她在回话时，消息继续攒不花调用；她空下来一次性读完再决定回哪些。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { buildPromptText } from '../kernel/format.js'
import { createPacing, REPLY_DEFAULTS } from '../kernel/pacing.js'

const quiet = { info() {}, warn() {}, debug() {} }
const GID = '30001'

function mkPacing({ busyRef }) {
  const state = { _s: new Map(), get(k) { if (!this._s.has(k)) this._s.set(k, {}); return this._s.get(k) } }
  const p = createPacing({ log: quiet, state, clock: { now: () => Date.now() }, stateDir: '' })
  p.apply({ merge: { enabled: true, windowMs: 200, windowActiveMs: 200, maxWaitMs: 300, privateWindowMs: 200, activeGapMs: 60000, skipIfSlowMs: 60000 }, reply: { ...REPLY_DEFAULTS.reply, enabled: false } })
  const batches = []
  p.start({
    onProactiveTurn: () => {},
    isBusy: (key) => Boolean(busyRef.value),
  })
  const submit = (ev) => p.submit(ev, (e) => batches.push(e))
  return { p, batches, submit }
}

test('她正在回话时，消息继续攒住不发车（不花调用）', async (t) => {
  const busyRef = { value: true }
  const { p, batches, submit } = mkPacing({ busyRef })
  t.after(() => p.stop?.())
  const ev = (text, ts) => ({ chatKey: `group:${GID}`, isGroup: true, groupId: GID, text, time: ts, sender: { qq: 1, name: '甲' }, hint: [], imageParts: [] })
  submit(ev('第一条', Date.now()))
  submit(ev('第二条', Date.now() + 50))
  submit(ev('第三条', Date.now() + 100))
  await new Promise((r) => setTimeout(r, 900))
  assert.equal(batches.length, 0, '她忙的时候不该发车')
})

test('她空下来后，攒的那批一次性交给模型（含条数与跨度）', async (t) => {
  const busyRef = { value: true }
  const { p, batches, submit } = mkPacing({ busyRef })
  t.after(() => p.stop?.())
  const base = Date.now()
  const ev = (text, ts) => ({ chatKey: `group:${GID}`, isGroup: true, groupId: GID, text, time: ts, sender: { qq: 1, name: '甲' }, hint: [], imageParts: [] })
  submit(ev('甲说的', base))
  submit(ev('乙说的', base + 60000))
  submit(ev('丙说的', base + 120000))
  await new Promise((r) => setTimeout(r, 600))
  assert.equal(batches.length, 0)
  busyRef.value = false
  await new Promise((r) => setTimeout(r, 1800))
  assert.equal(batches.length, 1, `空下来应一次性发车，实际 ${batches.length} 次`)
  const merged = batches[0]
  assert.equal(merged._scratch.mergedCount, 3, '三条要并成一轮')
  assert.ok(merged._scratch.mergedSpanMs >= 120000, '跨度要算出来')
})

test('提示词：攒了一批就告诉它"像刚看完手机那样"，并禁止逐条复读', () => {
  const ev = {
    chatKey: 'group:1', isGroup: true, messageId: 7, text: '最后一句', time: Date.now(),
    hint: [], imageParts: [], sender: { qq: 2, name: '乙' },
    _scratch: { mergedCount: 6, mergedSpanMs: 125000 },
  }
  const p = buildPromptText(ev, {})
  assert.ok(p.includes('陆续来了 6 条'), p.slice(-300))
  assert.ok(p.includes('像刚看完手机那样'))
  assert.ok(p.includes('不要逐条复读'))
})

test('条数不多、跨度不长 → 不加批量提示（别把普通对话弄重）', () => {
  const ev = {
    chatKey: 'private:1', isGroup: false, messageId: 8, text: '在吗', time: Date.now(),
    hint: [], imageParts: [], sender: { qq: 2, name: '他' },
    _scratch: { mergedCount: 2, mergedSpanMs: 3000 },
  }
  const p = buildPromptText(ev, {})
  assert.equal(p.includes('像刚看完手机那样'), false)
})
