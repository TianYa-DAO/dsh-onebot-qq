/** test/local-gate-quarantine-wired.test.js — gate-wake 真的会调隔离逻辑（端到端小测） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin from '../plugins/gate-wake/index.js'
import { pathsOf } from '../plugins/gate-wake/quarantine.js'

const GID = '1041461786'

test('setup 后：已屏蔽的群，旧归档被搬到隔离目录', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gq-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const p = pathsOf(dataDir, GID)
  fs.mkdirSync(path.dirname(p.archiveFrom), { recursive: true })
  fs.mkdirSync(path.dirname(p.memoryFrom), { recursive: true })
  fs.writeFileSync(p.archiveFrom, '{"text":"x"}\n')
  fs.writeFileSync(p.memoryFrom, '# mem\n')

  const bot = {
    id: 'gate-wake',
    cfg: { enabled: true, autoQuarantine: true, ignoreGroups: [GID], adminQq: 1 },
    core: { dataDir, adminQq: 1 },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    state: { get: () => ({}) },
    shared: {},
    on() {},
    registerTool() {},
  }
  plugin.setup(bot)
  assert.equal(fs.existsSync(p.archiveFrom), false, '启动就该搬走')
  assert.ok(fs.existsSync(p.archiveTo))
  assert.ok(fs.existsSync(p.memoryTo))
})
