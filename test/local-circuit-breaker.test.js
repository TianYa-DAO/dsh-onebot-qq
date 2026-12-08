/**
 * test/local-circuit-breaker.test.js — 模型失败熔断器（防"模型持续报错 → 不停重试 → 烧额度"）。
 *
 * 行为规格（kernel/circuit-breaker.js）：
 *   · 每轮按 `turn/end` 的 reason 记账：error +1 / completed 清零 / aborted 不计（按 chatKey，不按 sessionId）；
 *   · 连续失败 ≥ threshold → 熔断：停 cooldownMin 分钟，期间**一次模型都不调**；
 *   · 熔断期间普通消息每个冷却期只回一句固定话术（不走模型），主动接话/续聊静默跳过；
 *   · 冷却结束只放行 1 次探测：成功 → 完全重置；失败 → 冷却翻倍（30→60→120→240 封顶）。
 *
 * 这里全部走 `bootKernel` 的真实装配（只把模型/prompt 换成 mock），用 `kernel.circuitClock` 假时钟
 * 推进冷却，避免真等 30 分钟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootKernel, emitRaw, groupAtEvent, waitFor, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

const CHAT = `group:${GROUP_ID}`
const MIN = 60 * 1000

/** 模拟 DSH 的 turn/end：真实形状是 `{ type, data:{ turn, reason:{ kind, error } } }`。 */
function emitTurn(ctx, sessionId, type, reason) {
  const event = type === 'turn/end' ? { type, data: { turn: 1, reason } } : { type, data: { turn: 1 } }
  ctx.emit('session/event', { id: sessionId }, event)
}

async function boot(t, circuitBreaker = {}) {
  const h = await bootKernel({
    config: {
      // 关合批/主动接话/睡眠门（熔断测试只关心"这条消息有没有走到模型"）
      pacing: { merge: { enabled: false }, reply: { enabled: false, quiet: { enabled: false } } },
      circuitBreaker: { enabled: true, threshold: 2, cooldownMin: 5, notify: true, ...circuitBreaker },
      pluginConfig: { 'link-parser': { enabled: false }, 'gate-wake': { adminQq: ADMIN_QQ } },
    },
  })
  t.after(() => h.dispose())
  const prompts = []
  h.ctx.setPromptHandler(async (req) => { prompts.push(req) })
  // 假时钟：测冷却/探测用（熔断器现读这个对象，测试里直接改 now）
  let fakeNow = Date.now()
  h.kernel.circuitClock.now = () => fakeNow
  return { h, prompts, advance: (ms) => { fakeNow += ms }, now: () => fakeNow }
}

/** 发一条消息 → 等到 prompt 提交 → 让这一轮以指定 reason 结束；返回 sessionId。 */
async function runTurn(c, { text, messageId, reason = 'error', error = 'HTTP 500 provider down' } = {}) {
  // 文案带上 messageId：anti-repeat 插件会把同一个人连发同一句当成刷屏拦掉
  const body = text || `随便说一句 ${messageId ?? ''}`
  const before = c.prompts.length
  await emitRaw(c.h.kernel, groupAtEvent({ text: body, messageId }))
  assert.equal(c.prompts.length, before + 1, '这一轮应该走到模型（prompt 已提交）')
  const sid = c.prompts.at(-1).sessionId
  emitTurn(c.h.ctx, sid, 'turn/start')
  emitTurn(c.h.ctx, sid, 'turn/end',
    reason === 'error' ? { kind: 'error', error: { message: error } }
      : reason === 'aborted' ? { kind: 'aborted', reason: { kind: 'user' } }
        : { kind: reason })
  return sid
}

const statusOf = (h) => h.kernel.circuitStatus()
const chatStatus = (h) => statusOf(h).chats[CHAT]

test('连续失败到阈值 → 熔断 + 私聊告警主人 + 状态可观测', async (t) => {
  const c = await boot(t, { threshold: 2, cooldownMin: 5 })
  const { h } = c

  await runTurn(c, { messageId: 7001 })
  assert.equal(chatStatus(h).fails, 1, '第一次失败只累计，不熔断')
  assert.equal(chatStatus(h).open, false)

  await runTurn(c, { messageId: 7002 })
  const st = chatStatus(h)
  assert.equal(st.fails, 2)
  assert.equal(st.open, true, '连续 2 轮失败应熔断')
  assert.equal(st.cooling, true, '刚熔断应处于冷却中')
  assert.equal(st.cooldownMin, 5, '第一次熔断用配置的默认冷却')
  assert.equal(st.untilAt, c.now() + 5 * MIN, 'untilAt = now + cooldownMin')
  assert.match(st.lastError, /HTTP 500/)

  // 一次性告警：私聊主人
  await waitFor(() => h.sent.some((x) => x.target === `private:${ADMIN_QQ}`), { label: '熔断告警私聊' })
  const alert = h.sent.find((x) => x.target === `private:${ADMIN_QQ}`)
  assert.match(alert.wire, /熔断了/)
  assert.match(alert.wire, /连续 2 轮/)
  assert.match(alert.wire, /停 5 分钟/)
  assert.match(alert.wire, /HTTP 500 provider down/)
  // 同一次熔断只告警一条
  assert.equal(h.sent.filter((x) => x.target === `private:${ADMIN_QQ}`).length, 1)

  // 可观测：bot.shared.circuitStatus()（插件视角）与 kernel.circuitStatus() 同源
  assert.equal(typeof h.kernel.shared.circuitStatus, 'function', 'bot.shared.circuitStatus() 应可读')
  const viaShared = h.kernel.shared.circuitStatus()
  assert.equal(viaShared.openCount, 1)
  assert.equal(viaShared.threshold, 2)
  assert.equal(viaShared.cooldownMin, 5)
  assert.equal(viaShared.chats[CHAT].open, true)
  assert.equal(typeof h.kernel.status().circuit, 'object', 'kernel.status() 也带上熔断状态')
})

test('熔断期间：不建会话、不产生新 prompt；普通消息每个冷却期只回一句固定话术；主动轮静默', async (t) => {
  const c = await boot(t, { threshold: 2, cooldownMin: 30 })
  const { h } = c
  await runTurn(c, { messageId: 7101 })
  await runTurn(c, { messageId: 7102 })
  assert.equal(chatStatus(h).open, true)

  // 监控 ensureSession：熔断闸门必须在它之前返回（省掉建会话开销）
  let ensureCalls = 0
  const origEnsure = h.kernel.dsh.ensureSession
  h.kernel.dsh.ensureSession = async (...args) => { ensureCalls += 1; return origEnsure(...args) }

  const promptsBefore = c.prompts.length
  const sentBefore = h.sent.length
  await emitRaw(h.kernel, groupAtEvent({ text: '在吗', messageId: 7103 }))
  assert.equal(c.prompts.length, promptsBefore, '熔断期间绝不能再产生 prompt（不调模型）')
  assert.equal(ensureCalls, 0, '熔断闸门在 ensureSession 之前，不该建会话')
  const phrases = h.sent.slice(sentBefore).filter((x) => x.target === CHAT && x.wire.includes('不对劲'))
  assert.equal(phrases.length, 1, '每个冷却期只回一句固定话术')

  // 同冷却期第二条：继续不调模型，也不重复刷话术
  await emitRaw(h.kernel, groupAtEvent({ text: '喂喂', messageId: 7104 }))
  assert.equal(c.prompts.length, promptsBefore, '第二条也不能调模型')
  assert.equal(h.sent.filter((x) => x.target === CHAT && x.wire.includes('不对劲')).length, 1,
    '同一冷却期不重复发话术')

  // 主动接话轮：直接静默跳过（没人在等它，不发话术）
  const sentBeforeProactive = h.sent.length
  await h.kernel.runProactiveTurn({ chatKey: CHAT, groupId: GROUP_ID, reason: 'silence', humanMsgs: 0 })
  assert.equal(c.prompts.length, promptsBefore, '主动轮也不能调模型')
  assert.equal(h.sent.length, sentBeforeProactive, '主动轮静默（不发言）')

  // 被挡的消息不留任何"半截"状态：没有待启动回合、没有没消费的引用锚
  assert.equal(h.kernel.pendingTurns.size, 0, '被挡的轮次不该留下待启动回合')
  assert.equal(h.kernel.state.get(CHAT).turnQueue.length, 0, '被挡的轮次不该留下引用锚')
})

test('冷却结束 → 只放行一次探测；探测成功完全重置', async (t) => {
  const c = await boot(t, { threshold: 2, cooldownMin: 5 })
  const { h } = c
  await runTurn(c, { messageId: 7201 })
  await runTurn(c, { messageId: 7202 })
  const promptsAfterTrip = c.prompts.length

  // 冷却中：挡住
  await emitRaw(h.kernel, groupAtEvent({ text: '还在吗', messageId: 7203 }))
  assert.equal(c.prompts.length, promptsAfterTrip, '冷却中不调模型')

  // 冷却结束：放行一次探测
  c.advance(5 * MIN + 1000)
  await emitRaw(h.kernel, groupAtEvent({ text: '现在呢', messageId: 7204 }))
  assert.equal(c.prompts.length, promptsAfterTrip + 1, '冷却结束应放行 1 次探测')
  const probeSid = c.prompts.at(-1).sessionId
  assert.equal(chatStatus(h).probeAllowed, true, '探测放行后标记 probeAllowed')

  // 探测还没结束又来消息 → 不能叠第二次调用
  await emitRaw(h.kernel, groupAtEvent({ text: '再问一次', messageId: 7205 }))
  assert.equal(c.prompts.length, promptsAfterTrip + 1, '探测进行中不重复放行')

  // 探测轮被取消（aborted）→ 不计失败、不解除熔断，但释放探测名额（下一条消息可再探测）
  emitTurn(h.ctx, probeSid, 'turn/start')
  emitTurn(h.ctx, probeSid, 'turn/end', { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(chatStatus(h).open, true, '探测被取消不解除熔断')
  assert.equal(chatStatus(h).probeAllowed, false, '探测被取消应释放探测名额')
  await emitRaw(h.kernel, groupAtEvent({ text: '再探测一次', messageId: 7206 }))
  assert.equal(c.prompts.length, promptsAfterTrip + 2, '释放后下一条消息可再放行一次探测')
  const probeSid2 = c.prompts.at(-1).sessionId

  // 探测成功 → 完全重置
  emitTurn(h.ctx, probeSid2, 'turn/start')
  emitTurn(h.ctx, probeSid2, 'turn/end', { kind: 'completed' })
  assert.equal(statusOf(h).chats[CHAT], undefined, '探测成功应清空该会话的熔断状态')
  assert.equal(statusOf(h).openCount, 0)

  // 重置后恢复正常：下一条消息正常调模型
  await emitRaw(h.kernel, groupAtEvent({ text: '好了吗', messageId: 7207 }))
  assert.equal(c.prompts.length, promptsAfterTrip + 3, '恢复后应正常调用模型')
})

test('探测失败 → 冷却翻倍（封顶 240 分钟），新冷却期可再回一句话术', async (t) => {
  const c = await boot(t, { threshold: 2, cooldownMin: 100 })
  const { h } = c
  await runTurn(c, { messageId: 7301 })
  await runTurn(c, { messageId: 7302 })
  assert.equal(chatStatus(h).cooldownMin, 100)

  // 第一次探测失败：100 → 200
  c.advance(100 * MIN + 1000)
  await emitRaw(h.kernel, groupAtEvent({ text: '探测 1', messageId: 7303 }))
  const probe1 = c.prompts.at(-1).sessionId
  emitTurn(h.ctx, probe1, 'turn/start')
  emitTurn(h.ctx, probe1, 'turn/end', { kind: 'error', error: { message: 'still down' } })
  assert.equal(chatStatus(h).cooldownMin, 200, '探测失败冷却翻倍 100 → 200')
  assert.equal(chatStatus(h).untilAt, c.now() + 200 * MIN)
  assert.equal(chatStatus(h).cooling, true)

  // 新冷却期：普通消息被挡，但可以再回一句话术
  const promptsNow = c.prompts.length
  const sentNow = h.sent.length
  await emitRaw(h.kernel, groupAtEvent({ text: '人呢', messageId: 7304 }))
  assert.equal(c.prompts.length, promptsNow, '翻倍后的冷却期仍不调模型')
  assert.equal(h.sent.slice(sentNow).filter((x) => x.target === CHAT && x.wire.includes('不对劲')).length, 1,
    '新的冷却期允许再回一句固定话术')

  // 第二次探测失败：200 → 240（封顶）
  c.advance(200 * MIN + 1000)
  await emitRaw(h.kernel, groupAtEvent({ text: '探测 2', messageId: 7305 }))
  const probe2 = c.prompts.at(-1).sessionId
  emitTurn(h.ctx, probe2, 'turn/start')
  emitTurn(h.ctx, probe2, 'turn/end', { kind: 'error', error: { message: 'still down' } })
  assert.equal(chatStatus(h).cooldownMin, 240, '冷却封顶 240 分钟')
})

test('aborted 不计入连续失败；completed 清零', async (t) => {
  const c = await boot(t, { threshold: 2 })
  const { h } = c

  await runTurn(c, { messageId: 7401 })
  assert.equal(chatStatus(h).fails, 1)

  // 连续 3 轮 aborted：不算失败也不算成功
  for (const id of [7402, 7403, 7404]) await runTurn(c, { messageId: id, reason: 'aborted' })
  assert.equal(chatStatus(h).fails, 1, 'aborted 不动计数')
  assert.equal(chatStatus(h).open, false, 'aborted 不应触发熔断')

  // 再失败一次才到阈值 2 → 熔断（证明 aborted 没被偷偷计数）
  await runTurn(c, { messageId: 7405 })
  assert.equal(chatStatus(h).open, true, '第 2 次真实失败触发熔断')

  // completed 清零：重置后失败 1 次，再成功 1 轮 → 连续失败归零
  h.kernel.circuit.reset(CHAT)
  await runTurn(c, { messageId: 7406 })
  assert.equal(chatStatus(h).fails, 1)
  await runTurn(c, { messageId: 7407, reason: 'completed' })
  assert.equal(statusOf(h).chats[CHAT], undefined, 'completed 应清空连续失败')
})

test('按 chatKey 计数：会话重建（sessionId 变了）后连续失败仍然累计', async (t) => {
  const c = await boot(t, { threshold: 2, cooldownMin: 5 })
  const { h } = c

  const sid1 = await runTurn(c, { messageId: 7501 })
  assert.equal(chatStatus(h).fails, 1)

  // 模拟会话被彻底清理：删映射，下一条消息会建一个新 session
  h.kernel.dsh.forgetSession(CHAT)
  const sid2 = await runTurn(c, { messageId: 7502 })
  assert.notEqual(sid2, sid1, '第二条应落在新会话上')
  assert.equal(chatStatus(h).fails, 2, '换 sessionId 不重置计数（按 chatKey 计）')
  assert.equal(chatStatus(h).open, true, '跨会话的连续失败同样触发熔断')
})

test('配置现读：阈值热改立即生效；禁用后恢复每轮调用', async (t) => {
  const c = await boot(t, { threshold: 5, cooldownMin: 5 })
  const { h } = c

  await runTurn(c, { messageId: 7601 })
  assert.equal(chatStatus(h).fails, 1)
  assert.equal(chatStatus(h).open, false)

  // 热改阈值：不需要重启/重载，下轮失败就按新阈值判
  h.kernel.runtime.circuitBreaker.threshold = 1
  await runTurn(c, { messageId: 7602 })
  assert.equal(chatStatus(h).open, true, '阈值热改后应立即按新值熔断')
  assert.equal(statusOf(h).threshold, 1)

  // 热关熔断器：闸门放行、状态清空（恢复原来的每轮都试一次）
  h.kernel.runtime.circuitBreaker.enabled = false
  const before = c.prompts.length
  await emitRaw(h.kernel, groupAtEvent({ text: '关掉之后', messageId: 7603 }))
  assert.equal(c.prompts.length, before + 1, '禁用熔断后应恢复调用模型')
  assert.equal(statusOf(h).enabled, false)
  assert.equal(statusOf(h).openCount, 0, '禁用时应清空熔断状态')
})
