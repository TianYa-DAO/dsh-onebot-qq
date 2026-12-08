/**
 * test/local-memgraph.test.js — 长期记忆插件（本地补丁）集成测试。
 *
 * 会连**真实的** memd（127.0.0.1:18082）：先塞一条测试记忆 → 走一轮回话 →
 * 断言提示词里出现了「[长期记忆]」指针 → 清理测试数据。
 * 服务没起时自动跳过（不阻塞 CI）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootKernel, emitRaw, waitFor, ADMIN_QQ, GROUP_ID, groupAtEvent } from './helpers.mjs'

const MEMD = process.env.MEM_ENDPOINT || 'http://127.0.0.1:18082'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function memdUp() {
  try {
    const r = await fetch(`${MEMD}/api/health`, { signal: AbortSignal.timeout(1500) })
    return r.ok
  } catch {
    return false
  }
}

async function addMem(content, topics) {
  const r = await fetch(`${MEMD}/api/add`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat: `group:${GROUP_ID}`, content, topics, importance: 0.9 }),
    signal: AbortSignal.timeout(3000),
  })
  const j = await r.json()
  return j.id
}

async function delMem(id) {
  try {
    await fetch(`${MEMD}/api/delete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }), signal: AbortSignal.timeout(3000),
    })
  } catch { /* 忽略 */ }
}

async function boot(t, cfg = {}) {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: {
        'link-parser': { enabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
        'mem-graph': { enabled: true, endpoint: MEMD, pointerEnabled: true, pointerMinChars: 4, recallK: 5, ...cfg },
      },
    },
  })
  t.after(() => h.dispose())
  return h
}

test('长期记忆：回话前注入一行指针（真连 memd）', async (t) => {
  if (!(await memdUp())) { t.skip('memd 未启动'); return }
  const id = await addMem('测试记忆：阿测试下周要面试，紧张到睡不着', ['阿测试', '面试', '紧张'])
  t.after(() => delMem(id))

  const h = await boot(t)
  h.ctx.setPromptHandler(async () => {})

  await emitRaw(h.kernel, groupAtEvent({ text: '阿测试面试准备得怎么样了', messageId: 9101 }))
  await waitFor(() => (h.ctx._prompts || []).length > 0, { label: '模型被调用', timeout: 4000 })
  await sleep(120)

  const all = (h.ctx._prompts || []).map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n')
  // C 阶段：默认注入是她的回忆口吻「（忽然想起来：…）」；关掉注入时是老的「[长期记忆] 指针」——
  // 两种形态都算"记忆进到了提示里"，这里只断言"带上了那条记忆的内容"
  assert.ok(/忽然想起来|\[长期记忆/.test(all), `提示词里应出现记忆区块（实际：${all.slice(0, 200)}）`)
  assert.ok(all.includes('阿测试'), '指针里应带上最相关那条的摘要')
})

test('长期记忆：关掉插件后不再注入', async (t) => {
  if (!(await memdUp())) { t.skip('memd 未启动'); return }
  const id = await addMem('测试记忆：阿测试面试很紧张', ['阿测试', '面试'])
  t.after(() => delMem(id))

  const h = await boot(t, { enabled: false })
  h.ctx.setPromptHandler(async () => {})
  await emitRaw(h.kernel, groupAtEvent({ text: '阿测试面试准备得怎么样了', messageId: 9102 }))
  await waitFor(() => (h.ctx._prompts || []).length > 0, { label: '模型被调用', timeout: 4000 })
  await sleep(120)
  const all = (h.ctx._prompts || []).map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n')
  assert.ok(!all.includes('[长期记忆]'), '关掉后不该有指针')
})

test('长期记忆：群聊里也能想起私聊的事（2026-11-16 起隐私过滤已从程序层删掉）', async (t) => {
  if (!(await memdUp())) { t.skip('memd 未启动'); return }
  const r = await fetch(`${MEMD}/api/add`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat: 'private:10002', content: '紫罗兰计划已经启动了', topics: ['紫罗兰计划'], importance: 0.9, secret: true }),
    signal: AbortSignal.timeout(3000),
  })
  const id = (await r.json()).id
  t.after(() => delMem(id))

  const h = await boot(t)
  h.ctx.setPromptHandler(async () => {})
  await emitRaw(h.kernel, groupAtEvent({ text: '紫罗兰计划是什么情况', messageId: 9103 }))
  await waitFor(() => (h.ctx._prompts || []).length > 0, { label: '模型被调用', timeout: 4000 })
  await sleep(120)
  const all = (h.ctx._prompts || []).map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n')
  assert.ok(all.includes('紫罗兰计划'), `群聊里要能想起私聊的事：${all.slice(0, 200)}`)
})
