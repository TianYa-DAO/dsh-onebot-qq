/** test/local-dream-llm.test.js — 写梦的直连调用（不碰真网络） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveApiKey, dreamComplete } from '../plugins/dream/llm.js'

test('resolveApiKey：环境变量优先', () => {
  assert.equal(resolveApiKey({ env: { OPENCODE_GO_API_KEY: 'k'.repeat(20) } }), 'k'.repeat(20))
})

test('resolveApiKey：从凭据文件里抠那一行；没有则空', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-key-'))
  const f = path.join(d, '.credentials.yaml')
  fs.writeFileSync(f, 'version: 1\nrefs:\n  OPENCODE_GO_API_KEY: abcdefghijklmnop1234\n')
  assert.equal(resolveApiKey({ credentialsFile: f, env: {} }), 'abcdefghijklmnop1234')
  assert.equal(resolveApiKey({ credentialsFile: path.join(d, 'nope'), env: {} }), '')
})

test('dreamComplete：正常返回文本；空输出会重试一次', async (t) => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    const text = calls === 1 ? '' : 'DREAM: 梦到了海。\nMETA: {"themes":["海"],"figures":[],"mood":0}'
    return { ok: true, json: async () => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }) }
  }
  const r = await dreamComplete({ prompt: 'x', apiKey: 'k'.repeat(20), fetchImpl })
  assert.equal(r.ok, true)
  assert.ok(r.text.includes('梦到了海'))
  assert.equal(calls, 2, '空输出应重试一次')
})

test('dreamComplete：两次都空 → 失败并说明原因；没有 key 直接失败', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }) })
  const r = await dreamComplete({ prompt: 'x', apiKey: 'k'.repeat(20), fetchImpl })
  assert.equal(r.ok, false)
  assert.ok(String(r.error).includes('空输出'))
  const noKey = await dreamComplete({ prompt: 'x', env: {}, credentialsFile: '/nope' })
  assert.equal(noKey.ok, false)
  assert.equal(noKey.error, 'no-api-key')
})

test('dreamComplete：请求体带固定 reasoning_effort（否则会空输出）', async (t) => {
  let body = null
  const fetchImpl = async (url, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ choices: [{ message: { content: '好' } }] }) } }
  await dreamComplete({ prompt: 'x', apiKey: 'k'.repeat(20), fetchImpl })
  assert.equal(body.reasoning_effort, 'high')
  assert.ok(body.max_tokens >= 512)
  assert.equal(body.messages[1].role, 'user')
})
