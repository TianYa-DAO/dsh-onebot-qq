/**
 * test/local-draw-command.test.js — /draw 斜杠命令（从上游 YUsaltyfish/dsh-onebot-qq 移植）。
 *
 * 只测行为、不碰真的生图接口：fetch 全部打桩，图片用本地临时文件/内联小 PNG。
 * 覆盖：群聊 @ 要求、独立开关、私聊文生图、引用图/同条附图走图生图、多图保序去重、
 * 取图失败不静默退回文生图、提示词原样传递且不启动聊天模型。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, tapInbound, GROUP_ID } from './helpers.mjs'

// 1x1 PNG（合法文件头，生图快照/入站图都够用）
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
const PNG = Buffer.from(PNG_B64, 'base64')
// 第二张图：合法 PNG + 尾随标记 → 字节不同，但仍是 PNG（用来断言多图顺序）
const PNG2 = Buffer.concat([PNG, Buffer.from('second-image-marker')])

const CREDS = { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'test-key', model: 'gpt-image-2' } }

/** 打桩 global.fetch，返回收到的调用列表。handler(url, opts) 返回 Response。 */
function installFetch(t, handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    return handler(String(url), opts)
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

const jsonImage = () => new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

async function bootImagegen(t, extra = {}) {
  const h = await bootKernel({
    config: {
      pluginConfig: { imagegen: { enabled: true, ...(extra.imagegen || {}) } },
      credentials: CREDS,
    },
  })
  t.after(async () => { await h.dispose() })
  return h
}

test('/draw 群聊没 @ 机器人：静默不执行，stopReason 正确', async (t) => {
  const h = await bootImagegen(t)
  const calls = installFetch(t, () => { throw new Error('未 @ 时不得请求上游') })
  const tap = tapInbound(h.kernel)

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', messageId: 7001, at: false }))

  assert.equal(calls.length, 0, '未 @ 不生图')
  assert.equal(h.sent.length, 0, '未 @ 不发送任何提示')
  assert.equal(h.ctx._prompts.length, 0, '不进聊天模型')
  assert.equal(tap.last()?.stopReason, 'imagegen:draw-requires-mention')
})

test('/draw 独立开关关闭：不执行，明确提示，聊天生图工具不受影响', async (t) => {
  const h = await bootImagegen(t, { imagegen: { drawCommandEnabled: false } })
  const calls = installFetch(t, (url) => {
    assert.ok(url.endsWith('/images/generations'), `只允许工具那条线请求上游: ${url}`)
    return jsonImage()
  })
  const tap = tapInbound(h.kernel)
  h.kernel.napcat.msgById = async () => { throw new Error('开关关闭时不应查引用') }

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', messageId: 7002, at: true, replyTo: -7001 }))

  assert.equal(calls.length, 0, '命令关闭时不请求上游')
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].wire.includes('/draw 命令当前已关闭'), `实际回执: ${h.sent[0].wire}`)
  assert.equal(tap.last()?.stopReason, 'imagegen:draw-disabled')

  // 聊天里的生图工具仍然可用（独立开关只禁命令）
  const tool = h.kernel.toolDefs.get('generate_image')
  const result = await tool.execute({ prompt: '聊天工具仍可生成', target: `group:${GROUP_ID}` })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1, '工具照常请求上游')
})

test('/draw 私聊直接使用：不需 @，提示词原样走文生图', async (t) => {
  const h = await bootImagegen(t)
  const calls = installFetch(t, (url, opts) => {
    assert.ok(url.endsWith('/images/generations'), `应走文生图: ${url}`)
    assert.equal(JSON.parse(String(opts.body)).prompt, '一只猫', '提示词原样传递')
    return jsonImage()
  })

  await emitRaw(h.kernel, privateEvent({ text: '/draw 一只猫', messageId: 7003 }))

  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0, '斜杠命令不启动聊天模型')
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'], '先「在画了」再发图')
  assert.ok(h.sent.every((s) => s.target === 'private:10001'))
})

test('/draw 引用别人的图片消息：图生图，image 参数拿到被引图（去重）', async (t) => {
  const h = await bootImagegen(t)
  const first = path.join(h.dataDir, 'first.png')
  const second = path.join(h.dataDir, 'second.png')
  fs.writeFileSync(first, PNG)
  fs.writeFileSync(second, PNG2)
  const traced = []
  h.kernel.napcat.getFile = async (id) => {
    traced.push(id)
    return { file: id === 'first-id' ? first : second }
  }
  const quoted = []
  h.kernel.napcat.msgById = async (id) => {
    quoted.push(id)
    return {
      sender: { user_id: 20003, nickname: '其他群友' },
      message: [
        { type: 'image', data: { file: 'first-id', url: 'https://example.invalid/expired-first' } },
        { type: 'image', data: { file: 'first-id', url: 'https://example.invalid/expired-first' } }, // 重复 → 去重
        { type: 'image', data: { file: 'second-id' } },
      ],
    }
  }
  const calls = installFetch(t, async (url, opts) => {
    assert.ok(url.endsWith('/images/edits'), `应走图生图: ${url}`)
    assert.ok(opts.body instanceof FormData)
    assert.equal(opts.body.get('prompt'), '保留主体，背景改成雪夜')
    const refs = opts.body.getAll('image')
    assert.equal(refs.length, 2, '两张图、去重后仍是两张')
    assert.deepEqual(Buffer.from(await refs[0].arrayBuffer()), fs.readFileSync(first), '图1顺序正确')
    assert.deepEqual(Buffer.from(await refs[1].arrayBuffer()), fs.readFileSync(second), '图2顺序正确')
    return jsonImage()
  })

  await emitRaw(h.kernel, groupAtEvent({
    text: '/draw 保留主体，背景改成雪夜', messageId: 7004, userId: 20002, at: true, replyTo: -7003,
  }))

  assert.deepEqual(quoted, ['-7003'], '反查被引消息')
  assert.deepEqual(traced, ['first-id', 'second-id'], '同源图只溯源一次')
  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'])
})

test('/draw 同条消息带两张附图：image 是两张、顺序正确、去重', async (t) => {
  const h = await bootImagegen(t)
  const a = path.join(h.dataDir, 'a.png')
  const b = path.join(h.dataDir, 'b.png')
  fs.writeFileSync(a, PNG)
  fs.writeFileSync(b, PNG2)
  const calls = installFetch(t, async (url, opts) => {
    assert.ok(url.endsWith('/images/edits'))
    const refs = opts.body.getAll('image')
    assert.equal(refs.length, 2, '重复附图只算一张')
    assert.deepEqual(Buffer.from(await refs[0].arrayBuffer()), fs.readFileSync(a))
    assert.deepEqual(Buffer.from(await refs[1].arrayBuffer()), fs.readFileSync(b))
    return jsonImage()
  })
  const ev = groupAtEvent({ text: '/draw 改成水彩', messageId: 7005, at: true })
  ev.message.push({ type: 'image', data: { file: a } })
  ev.message.push({ type: 'image', data: { file: b } })
  ev.message.push({ type: 'image', data: { file: a } }) // 同一条消息里的重复

  await emitRaw(h.kernel, ev)

  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
})

test('/draw 取图失败：不静默退回文生图，明确报错且不请求上游', async (t) => {
  const h = await bootImagegen(t)
  h.kernel.napcat.msgById = async () => ({
    message: [{ type: 'image', data: { file: 'missing-id' } }],
  })
  h.kernel.napcat.getFile = async () => '' // 协议端也取不到
  const calls = installFetch(t, () => { throw new Error('取图失败后不得改画文生图') })

  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 改成水彩', messageId: 7006, at: true, replyTo: -7005 }))

  assert.equal(calls.length, 0, '不得退回文生图请求上游')
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg'], '只回一条失败说明')
  assert.match(h.sent[0].wire, /参考图片读取失败|读取失败/, `实际回执: ${h.sent[0].wire}`)
})

test('/draw 提示词原样传递：多行、不改写、不经过聊天模型', async (t) => {
  const h = await bootImagegen(t)
  const prompt = '保留主体，背景改成雪夜\n不要加文字'
  const calls = installFetch(t, (url, opts) => {
    assert.ok(url.endsWith('/images/generations'))
    assert.equal(JSON.parse(String(opts.body)).prompt, prompt)
    return jsonImage()
  })

  await emitRaw(h.kernel, privateEvent({ text: `/draw ${prompt}`, messageId: 7007 }))

  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0, '不调用聊天模型')
})
