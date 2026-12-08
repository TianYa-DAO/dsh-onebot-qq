/** test/local-memory-pipeline.test.js — 记忆内化到人设 + 边聊边自提取（整链，不打真网络） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin from '../plugins/mem-graph/index.js'
import { START_MARK, END_MARK, SECTION_HEADING } from '../plugins/mem-graph/internalize.js'

const NOW = Date.now()

function setup(t, { memories = [], modelText = '', archive = {}, cfg = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memp-'))
  const personaDir = path.join(dataDir, 'personas')
  fs.mkdirSync(personaDir, { recursive: true })
  const personaFile = path.join(personaDir, '绘梨衣.md')
  fs.writeFileSync(personaFile, `# 绘梨衣\n\n## 一、我是谁\n我是绘梨衣。\n`)
  const archiveDir = path.join(dataDir, 'logs', 'qq_chat')
  fs.mkdirSync(archiveDir, { recursive: true })
  for (const [name, rows] of Object.entries(archive)) {
    fs.writeFileSync(path.join(archiveDir, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  const added = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/api/memories')) return { ok: true, json: async () => ({ ok: true, items: memories }) }
    if (u.includes('/api/add')) { added.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true, id: added.length }) } }
    if (u.includes('/api/health')) return { ok: true, json: async () => ({ ok: true }) }
    if (u.includes('/api/recall')) return { ok: true, json: async () => ({ ok: true, items: [] }) }
    throw new Error('意外请求 ' + u)
  }
  t.after(() => { globalThis.fetch = origFetch; fs.rmSync(dataDir, { recursive: true, force: true }) })

  const shared = {}
  const stages = []
  const bot = {
    id: 'mem-graph',
    cfg: {
      enabled: true, endpoint: 'http://memd.test', injectCount: 3, injectMinScore: 0.15,
      personaDir, activePersonaName: '绘梨衣', internalizeKeep: 40, extractEnabled: true,
      completeText: async () => ({ ok: true, text: modelText }),
      ...cfg,
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    core: { dataDir, archive: { dir: archiveDir }, personaDir, activePersona: '绘梨衣' },
    state: { get: () => ({}) },
    shared,
    registerTool() {},
    on(stage, fn) { stages.push([stage, fn]) },
  }
  plugin.setup(bot)
  return { bot, shared, personaFile, added, archiveDir, dataDir }
}

test('内化：把记忆压成第 11 章写进人设，私聊来源不进去', async (t) => {
  const memories = [
    { id: 1, content: '小默卡在虎先锋，说打不动', secret: 0 },
    { id: 2, content: '主人通宵到早上十点才睡', secret: 0 },
    { id: 3, content: '私聊里他说了件只给我听的事', secret: 1 },   // ← 绝不能进人设
  ]
  const h = setup(t, { memories, modelText: '- 小默打黑神话卡在虎先锋\n- 主人熬了个通宵' })
  const r = await h.shared.memoryInternalize({ force: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  const text = fs.readFileSync(h.personaFile, 'utf8')
  assert.ok(text.includes(SECTION_HEADING), '要有第十一章')
  assert.ok(text.includes('虎先锋') && text.includes('通宵'))
  assert.equal(text.includes('只给我听的事'), false, '私聊来源绝不能写进人设')
  assert.ok(text.includes('我是绘梨衣'), '原有人设不能丢')
  assert.ok(text.includes(START_MARK) && text.includes(END_MARK))
  // 备份留了一份
  const baks = fs.readdirSync(path.dirname(h.personaFile)).filter((f) => f.includes('bak-memauto'))
  assert.ok(baks.length >= 1, '改人设前要留备份')
})

test('内化：模型没输出 → 人设一个字不动', async (t) => {
  const h = setup(t, { memories: [{ id: 1, content: 'x', secret: 0 }], modelText: '我不知道' })
  const before = fs.readFileSync(h.personaFile, 'utf8')
  const r = await h.shared.memoryInternalize({ force: true })
  assert.equal(r.ok, false)
  assert.equal(fs.readFileSync(h.personaFile, 'utf8'), before)
})

test('内化：重复执行只更新标记之间，不重复追加', async (t) => {
  const h = setup(t, { memories: [{ id: 1, content: '小默卡在虎先锋', secret: 0 }], modelText: '- 第一版' })
  await h.shared.memoryInternalize({ force: true })
  h.bot.cfg.completeText = async () => ({ ok: true, text: '- 第二版' })
  await h.shared.memoryInternalize({ force: true })
  const text = fs.readFileSync(h.personaFile, 'utf8')
  assert.equal((text.match(/memory:start/g) || []).length, 1)
  assert.ok(text.includes('第二版'))
  assert.equal(text.includes('第一版'), false)
})

test('自提取：把新消息抽成记忆写进星图，私聊标 secret', async (t) => {
  const rows = [
    { ts: NOW - 60000, dir: 'in', text: '我下周要考试了', sender: { name: '小默', qq: '305542342' } },
    { ts: NOW - 30000, dir: 'out', text: '那你复习得怎么样' },
    { ts: NOW - 20000, dir: 'in', text: '还没开始', sender: { name: '小默', qq: '305542342' } },
  ]
  const h = setup(t, {
    archive: { 'group_118975018.jsonl': rows, 'private_2842425998.jsonl': rows },
    modelText: '[{"content":"小默下周要考试","who":"小默","topics":["考试"],"importance":0.7}]',
  })
  const r = await h.shared.memoryExtract({ force: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.ok(h.added.length >= 2, '群聊和私聊各抽一次')
  const group = h.added.find((x) => String(x.chat).startsWith('group:'))
  const priv = h.added.find((x) => String(x.chat).startsWith('private:'))
  assert.equal(group.secret, false)
  assert.equal(priv.secret, true, '私聊来源必须标记 secret')
  assert.equal(group.content, '小默下周要考试')
})

test('自提取：没有新消息就不调模型（游标幂等）', async (t) => {
  let calls = 0
  const rows = [{ ts: NOW - 10000, dir: 'in', text: '在吗', sender: { name: '甲' } }]
  const h = setup(t, {
    archive: { 'group_1.jsonl': rows },
    modelText: '[]',
    cfg: { completeText: async () => { calls += 1; return { ok: true, text: '[]' } } },
  })
  await h.shared.memoryExtract({ force: true })
  const first = calls
  await h.shared.memoryExtract({ force: true })
  assert.equal(calls, first, '第二轮没有新消息就不该再花调用')
})
