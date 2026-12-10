/**
 * test/local-send-dedupe.test.js — 同轮工具发送去重（从上游 YUsaltyfish/dsh-onebot-qq 移植）。
 *
 * 行为：同一轮里模型重复调用 send_message 发同样的话 → 第二次不重复发送，直接返回上一条的
 * messageId；也拦「整句已被之前的分句覆盖」。很短的话（<8 字）不去重，避免把正常寒暄吞掉。
 * 状态按 TurnContext 隔离（WeakMap），不同 target / 不同轮互不影响；撤回后 forget 可重发。
 *
 * 上游还有「拆条批次锁定同轮正文」的用例。本地 deliver 不返回 split/parts/status
 * （见 kernel/state-pipeline.js），kernel/send-dedupe.js 已删掉该分支，所以这里不测拆条。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnSendDedupe } from '../kernel/send-dedupe.js'
import { turnStore } from '../kernel/state-pipeline.js'
import { bootKernel, GROUP_ID } from './helpers.mjs'

const first = '今天准备试做一盘饼干。'
const second = '烤箱需要提前预热十分钟。'

const setup = () => {
  const dedupe = createTurnSendDedupe()
  const turn = {}
  const calls = []
  const send = (text, target = 'group:10001', ctx = turn) => dedupe.send(ctx, target, text, async () => {
    calls.push({ text, target })
    return { target, messageId: calls.length }
  })
  return { dedupe, turn, calls, send }
}

test('去重：同轮两条完全相同的话只发一次，第二次返回 duplicate 且 messageId 相同', async () => {
  const h = setup()
  const r1 = await h.send(first)
  const r2 = await h.send(first)
  assert.equal(h.calls.length, 1, '第二条不该再发')
  assert.equal(r1.duplicate, undefined)
  assert.equal(r2.duplicate, true)
  assert.equal(r2.messageId, r1.messageId)
  assert.equal(r2.target, 'group:10001')
})

test('去重：不同内容两条都发', async () => {
  const h = setup()
  const r1 = await h.send(first)
  const r2 = await h.send(second)
  assert.equal(h.calls.length, 2)
  assert.equal(r1.duplicate, undefined)
  assert.equal(r2.duplicate, undefined)
  assert.notEqual(r2.messageId, r1.messageId)
})

test('去重：很短的话（<8 字）不去重，照常发', async () => {
  const h = setup()
  await h.send('嗯')
  await h.send('嗯')
  await h.send('好呀')
  await h.send('好呀')
  assert.equal(h.calls.length, 4, '短句每次都要发')
})

test('去重：不同 target（群 vs 私聊）各自独立，不互相去重', async () => {
  const h = setup()
  const g1 = await h.send(first, 'group:10001')
  const p1 = await h.send(first, 'private:10002')
  assert.equal(h.calls.length, 2, '群和私聊各发一次')
  const g2 = await h.send(first, 'group:10001')
  const p2 = await h.send(first, 'private:10002')
  assert.equal(h.calls.length, 2, '各自重复的那条被拦')
  assert.equal(g2.messageId, g1.messageId)
  assert.equal(p2.messageId, p1.messageId)
})

test('去重：整句已被之前的分句覆盖 → 第二次被拦', async () => {
  const h = setup()
  await h.send(first + second)
  const r = await h.send(first)
  assert.equal(r.duplicate, true)
  assert.equal(h.calls.length, 1)
})

test('去重：撤回（forget）之后同内容可以再发，其他消息仍去重', async () => {
  const h = setup()
  const sent = await h.send(first)
  await h.send(second)
  h.dedupe.forget(h.turn, sent.messageId)
  assert.equal((await h.send(first)).duplicate, undefined)
  assert.equal((await h.send(second)).duplicate, true)
  assert.equal(h.calls.length, 3)
})

test('去重：失败/没有 messageId 的发送不会被记为已发', async () => {
  const h = setup()
  // 1) deliver 抛错（发送失败/被出站钩子拦下）：不留记录，且队列不被打成 rejected
  const failed = h.dedupe.send(h.turn, 'group:10001', first, async () => { throw new Error('offline') })
  const next = h.send(first)
  await assert.rejects(failed, /offline/)
  assert.equal((await next).duplicate, undefined, '失败后同一轮还能发')
  assert.equal(h.calls.length, 1)
  // 2) deliver 正常返回但没有消息 id（OneBot ok 但 message_id 缺失 / 为 0）：不留记录
  for (const messageId of [null, 0, undefined]) {
    const o = setup()
    await o.dedupe.send(o.turn, 'group:10001', first, async () => ({ target: 'group:10001', messageId }))
    assert.equal((await o.send(first)).duplicate, undefined, `messageId=${messageId} 不该算已发`)
    assert.equal(o.calls.length, 1)
  }
})

test('去重：并发同文只发一次，后续拿到同一个 messageId', async () => {
  const h = setup()
  const results = await Promise.all([h.send(first + second), h.send(first + second), h.send(first)])
  assert.equal(h.calls.length, 1)
  assert.deepEqual(results.map((r) => r.messageId), [1, 1, 1])
  assert.equal(results[1].duplicate, true)
  assert.equal(results[2].duplicate, true)
})

test('去重：turnCtx 为 null（没有活跃回合）时直接放行，不做去重', async () => {
  const dedupe = createTurnSendDedupe()
  let n = 0
  const deliver = async () => ({ target: 'group:10001', messageId: ++n })
  await dedupe.send(null, 'group:10001', first, deliver)
  await dedupe.send(null, 'group:10001', first, deliver)
  assert.equal(n, 2)
})

test('接线：send_message 同轮重复被拦，recall 撤回后可重发', async (t) => {
  const h = await bootKernel({ config: { pluginConfig: { pacing: { enabled: false } } } })
  t.after(async () => { await h.dispose() })
  const send = h.kernel.toolDefs.get('send_message')
  const recall = h.kernel.toolDefs.get('recall')
  const turn = { chatKey: `group:${GROUP_ID}` }
  const run = (def, args) => turnStore.run(turn, () => def.execute(args, { agent: {} }))
  const before = h.sent.length
  const r1 = await run(send, { target: `group:${GROUP_ID}`, text: first })
  assert.equal(r1.duplicate, undefined)
  assert.equal(h.sent.length, before + 1)
  const r2 = await run(send, { target: `group:${GROUP_ID}`, text: first })
  assert.equal(r2.duplicate, true)
  assert.equal(r2.message_id, r1.message_id)
  assert.equal(h.sent.length, before + 1, '重复的那条不再发')
  const rr = await run(recall, { message_id: r1.message_id })
  assert.equal(rr.ok, true)
  const r3 = await run(send, { target: `group:${GROUP_ID}`, text: first })
  assert.equal(r3.duplicate, undefined, '撤回后应能重发')
  assert.equal(h.sent.length, before + 2)
})
