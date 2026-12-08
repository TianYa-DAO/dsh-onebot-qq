/**
 * test/local-forward-complete.test.js — 合并转发必须「整条都能看到」（2026-11-19）
 *
 * 线上反馈：主人转发一份聊天记录给她，她只看到一部分，或者整段看不到。
 *
 * 实测根因（用本机 NapCat 的真实转发取的证，见报告）：
 *   · renderForward 的默认上限 maxItems=30 / perItemChars=80 / totalChars=2000，
 *     而 index.js 的主路径调用时**不传 opts** → 34 条的真实转发只渲染出前 30 条，
 *     最后 4 条（含正文）直接消失。
 *   · 按 totalChars 砍掉时，"还有 N 条未列出"里的 N 只算了 maxItems 之外的，
 *     被字数砍掉的那些**不计入** → 模型被告知"还有 4 条"，实际少了 8 条。
 *   · OneBot/NapCat 某些版本把每条包成 `{type:'node', data:{...}}`，
 *     旧代码不展开 → 每一行都变成 `[?]: [非文字]`（有内容也读不出来）。
 *
 * 真实数据形状（get_msg 内联 content 与 get_forward_msg 的 messages 都是这个）：
 *   { self_id, user_id, message_id, sender:{user_id,nickname,card}, raw_message,
 *     message:[段...], ... }
 * 下面的用例按这个形状构造，不依赖真实 QQ。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { renderForward } from '../kernel/format.js'
import { bootKernel, emitRaw, waitFor, ADMIN_QQ, privateEvent } from './helpers.mjs'

const t = (text) => ({ type: 'text', data: { text } })

/** 一条真实形状的转发节点（照本机 NapCat 返回抄的字段） */
const node = (uid, name, text, extra = []) => ({
  self_id: 843640570,
  user_id: uid,
  time: 1793864754,
  message_id: 1000 + uid,
  message_type: 'group',
  sender: { user_id: uid, nickname: name, card: '' },
  raw_message: text,
  message: text ? [t(text), ...extra] : [...extra],
})

// ── 1. 条数：34 条真实规模的转发，默认参数下一条都不能少 ──────────────
test('默认参数渲染 34 条转发：每条都在，且不该出现「未列出」', () => {
  const messages = Array.from({ length: 34 }, (_, i) => node(10000 + i, '群友' + i, '第' + i + '句'))
  const out = renderForward({ content: messages })

  for (let i = 0; i < 34; i++) {
    assert.ok(out.includes('第' + i + '句'), `第 ${i} 条丢了：\n` + out)
  }
  assert.equal(out.split('\n').length, 34, '34 条就要 34 行，实际：\n' + out)
  assert.doesNotMatch(out, /未列出/, '没超限就不该出现截断提示')
})

// ── 2. 单条长度：一条长消息不能被默认的 80 字砍掉 ────────────────────
test('单条 300 字正文要完整保留（默认 perItemChars 不该是 80）', () => {
  const body = '这是一段比较长的转发正文，'.repeat(24).slice(0, 300) // 300 字
  assert.equal([...body].length, 300)
  const out = renderForward({ messages: [node(1, '甲', body)] })

  assert.ok(out.includes(body), '单条正文被截断了，实际：\n' + out)
  assert.doesNotMatch(out, /未列出/, '只有一条且没超总量，不该有截断提示')
})

// ── 3. 超长转发：必须**准确**告诉模型还剩多少条，且不许切半行 ─────────
test('超长转发：明确标注「还有 N 条未列出，共 M 条」，N 准确、行不被拦腰切', () => {
  const COUNT = 300
  const bodies = Array.from({ length: COUNT }, (_, i) => `第${i}条正文` + '啊'.repeat(180))
  const out = renderForward({ messages: bodies.map((b, i) => node(1000 + i, 'u' + i, b)) })

  const m = out.match(/还有 (\d+) 条未列出，共 (\d+) 条/)
  assert.ok(m, '超长转发必须明确标注截断（不能静默丢）：\n' + out.slice(-120))
  const missing = Number(m[1])
  const total = Number(m[2])
  assert.equal(total, COUNT, '必须给出真实总条数')

  const lines = out.split('\n')
  const noteLine = lines.at(-1)
  const contentLines = lines.slice(0, -1)
  assert.equal(contentLines.length + missing, COUNT, `已渲染 ${contentLines.length} 条 + 未列出 ${missing} 条 ≠ ${COUNT}`)
  assert.ok(noteLine.includes('未列出'), '最后一行应是截断提示')
  assert.ok(out.length < 9000, '总字数要有上界，实际 ' + out.length)

  // 每行正文必须是**完整**的一条（预算只能落在两条之间，不许把一条砍成半截）
  const expected = new Set(bodies)
  for (const line of contentLines) {
    const body = line.slice(line.indexOf(']: ') + 3)
    assert.ok(expected.has(body), '出现了被切半的正文行：' + body.slice(0, 40))
  }
})

// ── 4. node 包裹：{type:'node', data:{...}} 要展开，昵称/正文都要在 ───
test('node 包裹形态（{type:"node",data:{...}}）要展开出昵称与正文', () => {
  const out = renderForward({ messages: [
    { type: 'node', data: { user_id: 10001, nickname: '甲', content: [t('节点里的第一句')] } },
    { type: 'node', data: { user_id: 10002, nickname: '乙', card: '乙的群名片', content: [t('节点里的第二句')] } },
  ] })

  assert.match(out, /\[甲\(QQ:10001\)\]: 节点里的第一句/, out)
  assert.match(out, /\[乙的群名片\(QQ:10002\)\]: 节点里的第二句/, out)
  assert.doesNotMatch(out, /\[非文字\]/, '有正文就不该退化成 [非文字]')
})

// ── 4b. 顶层 { message: [node...] }（OneBot 某些实现/版本）也要能吃 ──
test('顶层 { message: [...] } 形态也能渲染（不是只有 messages/content）', () => {
  const out = renderForward({ message: [
    { type: 'node', data: { user_id: 7, nickname: '丙', content: [t('顶层 message 里的正文')] } },
  ] })
  assert.match(out, /\[丙\(QQ:7\)\]: 顶层 message 里的正文/, out)
})

// ── 5. 图片/表情：转占位符，同条的文字不能被整条吞掉 ────────────────
test('含图片/表情的节点：占位符保留，同一节点里的文字不丢', () => {
  const out = renderForward({ messages: [
    node(1, '甲', '先看这个', [
      { type: 'image', data: { file: 'a.jpg' } },
      { type: 'image', data: { emoji_id: '1', summary: '[动画表情]' } },
    ]),
    node(2, '乙', '图在下面', [{ type: 'image', data: { file: 'b.jpg' } }]),
    { sender: { user_id: 3, nickname: '丙' }, message: [{ type: 'face', data: { id: '1' } }], raw_message: '' },
  ] })

  assert.match(out, /\[甲\(QQ:1\)\]: 先看这个\[图片\]\[表情\]/, out)
  assert.match(out, /\[乙\(QQ:2\)\]: 图在下面\[图片\]/, out)
  assert.match(out, /\[丙\(QQ:3\)\]: \[非文字\]/, '纯表情段（face）才允许降级成 [非文字]')
})

// ── 6. 端到端：私聊收到转发 → prompt 里的条数和正文都对 ─────────────
test('端到端：私聊转发 34 条 → prompt 头部是 34 条且末条正文在', async (t2) => {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: { 'link-parser': { enabled: false } },
    },
  })
  t2.after(() => h.dispose())

  const content = Array.from({ length: 34 }, (_, i) => node(10000 + i, '群友' + i, '第' + i + '句'))
  const ev = privateEvent({ text: '', messageId: 6001, userId: ADMIN_QQ })
  ev.message = [{ type: 'forward', data: { id: 'fwd-34', content } }]
  await emitRaw(h.kernel, ev)
  await waitFor(() => h.ctx._prompts.length > 0, { label: '应起一轮回话' })

  const prompt = JSON.stringify(h.ctx._prompts.at(-1)?.content ?? '')
  assert.match(prompt, /合并转发」发来的聊天记录 · 34 条/, '头部条数必须是真实条数（不是渲染行数）：\n' + prompt)
  assert.ok(prompt.includes('第33句'), '最后一条也要在 prompt 里')
  assert.doesNotMatch(prompt, /未列出/, '34 条没超限，不该标截断')
})
