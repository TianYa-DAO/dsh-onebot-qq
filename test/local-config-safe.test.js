/**
 * test/local-config-safe.test.js — 运行中配置损坏时的控制台兜底（移植上游 readRawSafe）。
 *
 * 场景：插件已启动、config.json 事后被改坏（JSON 损坏 / 读不了）。
 * 期望：schema/status 仍可渲染（用内存最后一次成功配置兜底）并带 configError；
 *       写盘一律拒绝、绝不覆盖坏文件；修好后自动恢复。
 * 注：**启动时**配置就坏不在本覆盖范围（loadConfig 直接抛错，插件根本不会加载）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { bootKernel, ADMIN_QQ } from './helpers.mjs'

/** 内存里可辨认的标记值：兜底展示必须看到它（而不是 schema 默认值 3000）。 */
const MEMORY_VALUE = 1234

async function fixture(t, { corrupt = true } = {}) {
  const h = await bootKernel({
    config: {
      outbound: { replyMaxLength: MEMORY_VALUE },
      pacing: { merge: { enabled: false }, reply: { enabled: false } },
    },
  })
  t.after(() => h.dispose())
  const good = fs.readFileSync(h.configPath, 'utf8')
  if (corrupt) fs.writeFileSync(h.configPath, '{ 坏掉的 JSON')
  return { ...h, good }
}

test('坏 JSON：schema 仍返回 ok，configError 非空，控件用内存配置兜底', async (t) => {
  const h = await fixture(t)
  const schema = await h.kernel.handleAdminRpc('schema', {})
  assert.equal(schema.ok, true, 'schema 必须还能渲染（否则诊断入口都点不到）')
  assert.ok(String(schema.configError || '').length > 0, 'configError 必须非空')
  assert.match(String(schema.configError), /配置文件/)
  assert.ok(Array.isArray(schema.controls) && schema.controls.length > 0, '兜底配置仍要给出控件')
  assert.equal(schema.controls.find((c) => c.key === 'adminQq')?.value, ADMIN_QQ)
  assert.equal(
    schema.controls.find((c) => c.key === 'outbound.replyMaxLength')?.value,
    MEMORY_VALUE,
    '兜底值应来自最后一次成功加载的内存配置，而不是默认值',
  )
})

test('坏 JSON：磁盘坏但内存有最后成功配置 → 展示 raw 退回内存值（内容正确）', async (t) => {
  const h = await fixture(t)
  assert.equal(h.kernel.raw?.outbound?.replyMaxLength, MEMORY_VALUE, '内存里应留着最后一次成功配置')
  const schema = await h.kernel.handleAdminRpc('schema', {})
  assert.equal(schema.ok, true)
  assert.deepEqual(
    schema.controls.filter((c) => ['adminQq', 'outbound.replyMaxLength'].includes(c.key))
      .map((c) => [c.key, c.value]),
    [['adminQq', ADMIN_QQ], ['outbound.replyMaxLength', MEMORY_VALUE]],
  )
})

test('坏 JSON：status 仍返回 ok，configReady 为 false，新手引导明确报失败', async (t) => {
  const h = await fixture(t)
  const status = await h.kernel.handleAdminRpc('status', {})
  assert.equal(status.ok, true)
  assert.ok(String(status.configError || '').length > 0)
  assert.equal(status.meta.configReady, false, '配置坏着绝不能报「已就绪」')
  const cfgStep = (status.onboarding || []).find((s) => s.id === 'config')
  assert.equal(cfgStep?.ok, false)
  assert.match(String(cfgStep?.hint || ''), /失败/)
})

test('坏 JSON：写配置被拒绝，且不覆盖坏文件（留给用户修）', async (t) => {
  const h = await fixture(t)
  const broken = fs.readFileSync(h.configPath, 'utf8')

  const set = await h.kernel.handleAdminRpc('set', { key: 'outbound.replyMaxLength', value: 1000 })
  assert.equal(set.ok, false, JSON.stringify(set))
  assert.equal(fs.readFileSync(h.configPath, 'utf8'), broken, '拒绝写入时必须原样保留坏文件')

  const mod = await h.kernel.handleAdminRpc('module', { id: 'stickers', on: false })
  assert.equal(mod.ok, false, JSON.stringify(mod))
  assert.equal(fs.readFileSync(h.configPath, 'utf8'), broken, 'module 写盘也必须拒绝')
})

test('坏 JSON：反复调用不抛异常、不崩进程', async (t) => {
  const h = await fixture(t)
  for (let i = 0; i < 3; i += 1) {
    const schema = await h.kernel.handleAdminRpc('schema', {})
    const status = await h.kernel.handleAdminRpc('status', {})
    assert.equal(schema.ok, true, `第 ${i + 1} 次 schema 应仍可用`)
    assert.equal(status.ok, true, `第 ${i + 1} 次 status 应仍可用`)
  }
})

test('配置正常：configError 为空，configReady 为 true', async (t) => {
  const h = await fixture(t, { corrupt: false })
  const schema = await h.kernel.handleAdminRpc('schema', {})
  assert.equal(schema.ok, true)
  assert.equal(schema.configError, '')
  const status = await h.kernel.handleAdminRpc('status', {})
  assert.equal(status.ok, true)
  assert.equal(status.configError, '')
  assert.equal(status.meta.configReady, true)
  assert.equal((status.onboarding || []).find((s) => s.id === 'config')?.ok, true)
})

test('坏文件修好后自动恢复：configError 消失、configReady 回 true、写盘恢复', async (t) => {
  const h = await fixture(t)
  fs.writeFileSync(h.configPath, h.good)
  const schema = await h.kernel.handleAdminRpc('schema', {})
  assert.equal(schema.ok, true)
  assert.equal(schema.configError, '')
  const status = await h.kernel.handleAdminRpc('status', {})
  assert.equal(status.configError, '')
  assert.equal(status.meta.configReady, true)
  const write = await h.kernel.handleAdminRpc('set', { key: 'outbound.replyMaxLength', value: 1000 })
  assert.equal(write.ok, true, JSON.stringify(write))
  assert.equal(JSON.parse(fs.readFileSync(h.configPath, 'utf8')).outbound.replyMaxLength, 1000)
})
