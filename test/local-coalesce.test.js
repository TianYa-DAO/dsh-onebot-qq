/**
 * test/local-coalesce.test.js — 排队合并（2026-11-22 主人要的语义）
 *
 * 场景：我在回 1 的时候他发 2，2 排队；他又发 3 —— 3 应该并进 2 那一项，
 *       最终队列里只有「2+3 一批」，而不是 2、3 各排一项。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPacing, REPLY_DEFAULTS } from '../kernel/pacing.js'

const quiet = { info() {}, warn() {}, debug() {} }
const KEY = 'private:2842425998'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mk({ busyRef }) {
  const state = { _s: new Map(), get(k) { if (!this._s.has(k)) this._s.set(k, {}); return this._s.get(k) } }
  const p = createPacing({ log: quiet, state, clock: { now: () => Date.now() }, stateDir: '' })
  p.apply({
    merge: { enabled: true, privateWindowMs: 150, windowMs: 150, windowActiveMs: 150, maxWaitMs: 400, activeGapMs: 60000, skipIfSlowMs: 60000, coalesceQuietMs: 300 },
    reply: { ...REPLY_DEFAULTS.reply, enabled: false },
  })
  const batches = []
  p.start({ onProactiveTurn: () => {}, isBusy: () => Boolean(busyRef.value) })
  return { p, batches, submit: (text, ts) => p.submit({ chatKey: KEY, isGroup: false, text, time: ts, sender: { qq: 2842425998, name: '主人' }, hint: [], imageParts: [] }, (ev) => batches.push(ev)) }
}

test('回 1 期间发 2、3 → 只产出一批，且 2+3 在同一批里', async (t) => {
  const busyRef = { value: true }        // 模拟"她正在回消息1"
  const { batches, submit, p } = mk({ busyRef })
  t.after(() => p.stop?.())
  submit('消息2', Date.now())
  await sleep(250)
  submit('消息3', Date.now())
  await sleep(600)
  assert.equal(batches.length, 0, '她在忙，不该发车')
  busyRef.value = false                   // 她回完了
  await sleep(1200)                       // 静默确认 + 发车
  assert.equal(batches.length, 1, `应该只有一批，实际 ${batches.length} 批`)
  const merged = batches[0]
  assert.equal(merged._scratch.mergedCount, 2, '2 和 3 要合并')
  assert.ok(String(merged.text).includes('3'), '最后一条是 3')
})

test('她闲着时连发两条 → 也合并（不会被拆成两轮）', async (t) => {
  const busyRef = { value: false }
  const { batches, submit, p } = mk({ busyRef })
  t.after(() => p.stop?.())
  submit('A', Date.now())
  await sleep(80)
  submit('B', Date.now())
  await sleep(900)
  assert.equal(batches.length, 1, `应合并成一批，实际 ${batches.length}`)
  assert.equal(batches[0]._scratch.mergedCount, 2)
})

test('两条间隔很久 → 分两批（不硬合并）', async (t) => {
  const busyRef = { value: false }
  const { batches, submit, p } = mk({ busyRef })
  t.after(() => p.stop?.())
  submit('第一条', Date.now())
  await sleep(900)
  assert.equal(batches.length, 1, '第一条该先发')
  submit('第二条', Date.now() + 60000)
  await sleep(900)
  assert.equal(batches.length, 2, '隔了一分钟应该另起一批')
})
