/**
 * test/local-proactive-cap.test.js — 主动接话一轮的条数上限（2026-11-15 主人要求取消）
 *
 * 症状：主动接话轮里她想说第 3 句，被内核拦下「主动接话一轮最多 2 条」。
 * 现在：默认 0 = 不限；填正数才拦（配置项 outbound.maxProactiveMessagesPerTurn）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

async function bootWith(outbound) {
  return bootKernel({
    config: {
      adminQq: ADMIN_QQ,
      ...(outbound ? { outbound } : {}),
      pacing: { merge: { enabled: false }, reply: { enabled: false, groups: [GROUP_ID] } },
      pluginConfig: { 'link-parser': { enabled: false }, 'gate-wake': { adminQq: ADMIN_QQ } },
    },
  })
}

test('默认（不配置）→ 主动接话轮可以连发 3 条以上', async (t) => {
  const h = await bootWith(undefined)
  t.after(() => h.dispose())
  const turnCtx = { wakeKind: 'proactive', chatKey: `group:${GROUP_ID}`, triggerMsgId: null, proactiveMessages: 0 }
  for (const text of ['第一句', '第二句', '第三句']) {
    const r = await h.kernel.deliver(`group:${GROUP_ID}`, text, { turnCtx })
    assert.notEqual(r.blocked, true, `「${text}」不该被拦：${r.blockReason || ''}`)
  }
  assert.equal(turnCtx.proactiveMessages, 3)
})

test('显式配置 2 → 第 3 条被拦（想收紧时仍然能收紧）', async (t) => {
  const h = await bootWith({ maxProactiveMessagesPerTurn: 2 })
  t.after(() => h.dispose())
  const turnCtx = { wakeKind: 'proactive', chatKey: `group:${GROUP_ID}`, triggerMsgId: null, proactiveMessages: 0 }
  const r1 = await h.kernel.deliver(`group:${GROUP_ID}`, '第一句', { turnCtx })
  const r2 = await h.kernel.deliver(`group:${GROUP_ID}`, '第二句', { turnCtx })
  assert.notEqual(r1.blocked, true)
  assert.notEqual(r2.blocked, true)
  // 第 3 条会被拦（内核直接抛：这条不发）
  await assert.rejects(
    () => h.kernel.deliver(`group:${GROUP_ID}`, '第三句', { turnCtx }),
    /最多 2 条/,
    '第 3 条应被拦',
  )
})

test('主动接话仍然不 @、不引用（语义约束没被一起取消）', async (t) => {
  const h = await bootWith(undefined)
  t.after(() => h.dispose())
  const turnCtx = { wakeKind: 'proactive', chatKey: `group:${GROUP_ID}`, triggerMsgId: null, proactiveMessages: 0 }
  const r = await h.kernel.deliver(`group:${GROUP_ID}`, '[AT:qq=555555] 随口一句', { replyTo: 9, turnCtx })
  assert.equal(r.ats.length, 0)
  assert.equal(r.replyTo, null)
})
