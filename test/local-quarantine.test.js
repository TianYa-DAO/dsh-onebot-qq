/** test/local-quarantine.test.js — 屏蔽群的语料自动隔离（搬走/搬回，只搬不删） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { reconcileQuarantine, quarantineGroup, restoreGroup, pathsOf } from '../plugins/gate-wake/quarantine.js'

const GID = '1041461786'

function seed() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quar-'))
  const p = pathsOf(dataDir, GID)
  fs.mkdirSync(path.dirname(p.archiveFrom), { recursive: true })
  fs.mkdirSync(path.dirname(p.memoryFrom), { recursive: true })
  fs.writeFileSync(p.archiveFrom, '{"text":"旧消息"}\n')
  fs.writeFileSync(p.memoryFrom, '# 群记忆\n')
  return { dataDir, p }
}

test('屏蔽 → 两份文件搬进隔离目录，源目录不再有（不再被扫描）', (t) => {
  const { dataDir, p } = seed()
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const r = reconcileQuarantine({ dataDir, ignoredGroups: [GID] })
  assert.deepEqual(r.quarantined, [GID])
  assert.equal(fs.existsSync(p.archiveFrom), false, '归档不该还在扫描目录')
  assert.equal(fs.existsSync(p.memoryFrom), false, '群记忆不该还在')
  assert.ok(fs.existsSync(p.archiveTo), '隔离目录里要有（数据保留）')
  assert.ok(fs.existsSync(p.memoryTo))
  assert.equal(fs.readFileSync(p.archiveTo, 'utf8').includes('旧消息'), true)
})

test('幂等：重复对账不会报错、不会重复搬', (t) => {
  const { dataDir } = seed()
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  reconcileQuarantine({ dataDir, ignoredGroups: [GID] })
  const again = reconcileQuarantine({ dataDir, ignoredGroups: [GID] })
  assert.deepEqual(again.quarantined, [])
  assert.deepEqual(again.restored, [])
  assert.deepEqual(again.errors, [])
})

test('解除屏蔽 → 自动搬回来（目标已存在则不覆盖）', (t) => {
  const { dataDir, p } = seed()
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  reconcileQuarantine({ dataDir, ignoredGroups: [GID] })
  const back = reconcileQuarantine({ dataDir, ignoredGroups: [] })
  assert.deepEqual(back.restored, [GID])
  assert.ok(fs.existsSync(p.archiveFrom), '归档要回到扫描目录')
  assert.ok(fs.existsSync(p.memoryFrom))
})

test('目标已存在时不覆盖：自动加时间戳，两份都保留', (t) => {
  const { dataDir, p } = seed()
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  fs.mkdirSync(path.dirname(p.archiveTo), { recursive: true })
  fs.writeFileSync(p.archiveTo, '{"text":"隔离目录里本来就有"}\n')
  quarantineGroup({ dataDir, gid: GID })
  assert.equal(fs.existsSync(p.archiveFrom), false)
  const files = fs.readdirSync(path.dirname(p.archiveTo))
  assert.ok(files.filter((f) => f.startsWith(`group_${GID}.jsonl`)).length >= 2, '原件要保留，不能覆盖')
})

test('非法群号 / 目录不存在 → 不抛', (t) => {
  assert.equal(quarantineGroup({ dataDir: '/tmp', gid: 'abc' }).ok, false)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quar2-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const r = reconcileQuarantine({ dataDir, ignoredGroups: ['123456789'] })
  assert.deepEqual(r.errors, [], '没有文件也不算错')
})

test('strings 形式（逗号分隔）也认', (t) => {
  const { dataDir, p } = seed()
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const r = reconcileQuarantine({ dataDir, ignoredGroups: `999888777, ${GID}` })
  assert.ok(r.quarantined.includes(GID), `逗号形式应被解析：${JSON.stringify(r)}`)
  assert.equal(fs.existsSync(p.archiveFrom), false)
})
