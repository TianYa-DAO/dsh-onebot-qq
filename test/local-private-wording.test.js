/** test/local-private-wording.test.js — 私聊提示词里绝不出现"群"字（2026-11-15 线上 bug） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPromptText } from '../kernel/format.js'

const base = (over = {}) => ({
  chatKey: 'private:2842425998', isGroup: false, messageId: null,
  sender: { qq: 0, name: '', card: null, isMaster: false },
  text: '', time: Date.now(), hint: [], imageParts: [], ...over,
})

test('私聊主动轮：不带「群」字', () => {
  const ev = base({ wake: { kind: 'proactive', reason: 'private-silence' } })
  const p = buildPromptText(ev, {})
  assert.ok(p.includes('你和这个人有一阵没说话了'), '要有私聊措辞')
  assert.equal(/群里|这个群/.test(p), false, `私聊里不该出现"群"字样：${p}`)
})

test('群聊主动轮：仍然用「群里正聊着」', () => {
  const ev = base({ chatKey: 'group:100', isGroup: true, wake: { kind: 'proactive', reason: 'silence' } })
  const p = buildPromptText(ev, {})
  assert.ok(p.includes('群里') || p.includes('群安静'), '群里要保留群语境')
})

test('私聊续聊：不说「接上条」式群话术', () => {
  const ev = base({ wake: { kind: 'continuation' } })
  const p = buildPromptText(ev, {})
  assert.equal(/群里|这个群/.test(p), false)
})

test('私聊普通回话：同样不带「群」字', () => {
  const ev = base({ messageId: 123, sender: { qq: 2842425998, name: '主人', card: null, isMaster: true }, text: '在吗' })
  const p = buildPromptText(ev, {})
  assert.ok(p.includes('在吗'))
  assert.equal(/群里|这个群/.test(p), false, `私聊回话不该出现群字样：${p}`)
})
