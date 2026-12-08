/** test/local-memory-inject.test.js — C 阶段：检索式注入（正文进提示，不再只是指针） */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import plugin from '../plugins/mem-graph/index.js'

const HITS = [
  { id: 1, content: '她说她最喜欢下雨天待在家里', score: 0.82, secret: false, topics: ['天气'] },
  { id: 2, content: '他答应周末带她去看海', score: 0.71, secret: true, topics: ['约定'] },
  { id: 3, content: '她怕打雷，会躲进被子里', score: 0.66, secret: false, topics: ['害怕'] },
  { id: 4, content: '这条分太低不该注入', score: 0.2, secret: false, topics: [] },
]

function makeBot({ cfg = {}, chatKey = 'group:100' } = {}) {
  const hints = []
  const stages = []
  const ev = { chatKey, text: '外面下雨了，你还喜欢下雨吗', hint: hints, wake: { kind: 'at' } }
  const bot = {
    id: 'mem-graph',
    cfg: { enabled: true, pointerEnabled: true, pointerMinChars: 4, injectCount: 3, injectMinScore: 0.15, recallK: 5, endpoint: 'http://127.0.0.1:1', ...cfg },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    core: { dataDir: '/tmp' },
    state: { get: () => ({}) },
    shared: {},
    registerTool() {},
    on(stage, fn) { stages.push([stage, fn]) },
  }
  return { bot, stages, ev }
}

/** 替身 fetch：只拦 /api/recall，其它请求报错 */
function stubFetch(hits, recent = []) {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/api/recall')) return { ok: true, json: async () => ({ ok: true, items: hits }) }
    if (u.includes('/api/memories')) return { ok: true, json: async () => ({ ok: true, items: recent }) }
    throw new Error('不该请求: ' + u)
  }
  return () => { globalThis.fetch = orig }
}

test('注入：最相关的 3 条正文写进提示，带「可能相关」标记', async (t) => {
  const restore = stubFetch(HITS)
  t.after(restore)
  const { bot, stages, ev } = makeBot()
  plugin.setup(bot)
  const before = stages.find(([s]) => s === 'before-turn')[1]
  await before(ev)
  assert.equal(ev.hint.length, 1)
  const h = ev.hint[0]
  // C 阶段改成她的回忆口吻（不再有「长期记忆」系统标签）
  assert.ok(h.startsWith('（忽然想起来：'), h)
  assert.ok(h.includes('下雨天'), '第一条要在')
  assert.ok(h.includes('看海'), '隐私过滤已删：群里也能想起私聊的事')
  assert.equal(/私聊里跟我说过的/.test(h), false, '不再标注来源')
  assert.equal(h.includes('分太低'), false, '低于门槛的不注入')
  assert.ok(h.includes('你自己记着的旧事'), '要说明这是旧事不是本轮消息')
})

test('群聊 / 私聊都能想起同样的记忆（2026-11-16 起不再按来源区分）', async (t) => {
  const restore = stubFetch(HITS)
  t.after(restore)
  const g = makeBot({ chatKey: 'group:200' })
  plugin.setup(g.bot)
  await g.stages.find(([s]) => s === 'before-turn')[1](g.ev)
  assert.ok(g.ev.hint[0].includes('看海'), g.ev.hint[0])
  assert.equal(/私聊里跟我说过|别提原话/.test(g.ev.hint[0]), false, '不再有来源标注/约束')

  const p = makeBot({ chatKey: 'private:2842425998' })
  plugin.setup(p.bot)
  await p.stages.find(([s]) => s === 'before-turn')[1](p.ev)
  assert.ok(p.ev.hint[0].includes('看海'))
})

test('injectCount=0 → 退回一行指针（老行为）', async (t) => {
  const restore = stubFetch(HITS)
  t.after(restore)
  const { bot, stages, ev } = makeBot({ cfg: { injectCount: 0 } })
  plugin.setup(bot)
  await stages.find(([s]) => s === 'before-turn')[1](ev)
  const h = ev.hint[0]
  assert.ok(h.includes('可能相关的记忆'), h)
  assert.equal(h.includes('不是这一轮谁说过的'), false)
})

test('记忆服务挂了 → 不抛、不注入（静默降级）', async (t) => {
  const restore = stubFetch([])
  t.after(restore)
  const { bot, stages, ev } = makeBot()
  plugin.setup(bot)
  await stages.find(([s]) => s === 'before-turn')[1](ev)
  assert.equal(ev.hint.length, 0)
})

test('真实分数尺度（0.1~0.2）也能注入 —— 默认门槛不能高到永不触发', async (t) => {
  const lows = [
    { id: 11, content: '能哥在游戏里开店，晚上约着见', score: 0.19, secret: false },
    { id: 12, content: '他说明天没课，可以多聊一会', score: 0.12, secret: false },
  ]
  const restore = stubFetch(lows)
  t.after(restore)
  const { bot, stages, ev } = makeBot()
  plugin.setup(bot)
  const before = stages.find(([s]) => s === 'before-turn')[1]
  await before(ev)
  assert.equal(ev.hint.length, 1, '默认门槛下这种分数也该注入')
  assert.ok(ev.hint[0].includes('能哥'), ev.hint[0])
})

test('「最近的事」：关键词召不回时，也要把昨天的事带进来（跨会话）', async (t) => {
  const recent = [
    { id: 91, content: '她说昨晚梦到桌上一堆蜡烛在烧，数到一半忘了数到几', secret: 1 },
    { id: 92, content: '她答应今天提醒崽崽生日', secret: 1 },
  ]
  const restore = stubFetch([], recent)
  t.after(restore)
  // 注意：这句和记忆文本几乎不重合 —— 靠检索是召不回的
  const { bot, stages, ev } = makeBot({ chatKey: 'group:118975018' })
  ev.text = '早啊，今天怎么样'
  plugin.setup(bot)
  await stages.find(([s]) => s === 'before-turn')[1](ev)
  assert.equal(ev.hint.length, 1, '应该注入"最近的事"')
  const h = ev.hint[0]
  assert.ok(h.includes('最近的事') || h.includes('这几天的事'), h)
  assert.ok(h.includes('蜡烛'), '昨天私聊的梦要能带进来')
  assert.ok(h.includes('崽崽生日'))
  assert.equal(/私聊里说过/.test(h), false, '不再标注来源')
})

test('太短的消息不查记忆', async (t) => {
  const restore = stubFetch(HITS)
  t.after(restore)
  const { bot, stages, ev } = makeBot({ cfg: { pointerMinChars: 20 } })
  plugin.setup(bot)
  await stages.find(([s])=> s === 'before-turn')[1](ev)
  assert.equal(ev.hint.length, 0)
})

test('隐私闸：黑名单里的群 → 私聊记忆被挡，但告诉她"被挡住了"（别说忘了）', async (t) => {
  const restore = stubFetch(HITS, [{ id: 77, content: '昨晚梦到蜡烛', secret: 1 }])
  t.after(restore)
  const { bot, stages, ev } = makeBot({
    chatKey: 'group:118975018',
    cfg: { privacyMode: 'blacklist', privacyGroups: '118975018', privacyNotice: true },
  })
  ev.groupId = 118975018
  plugin.setup(bot)
  await stages.find(([s]) => s === 'before-turn')[1](ev)
  const h = ev.hint.join('\n')
  assert.equal(h.includes('看海'), false, '黑名单里的群不许出现私聊记忆')
  assert.equal(h.includes('蜡烛'), false, '最近的事也要挡')
  assert.ok(h.includes('被隐私设置挡住'), `要告诉她被挡了：${h}`)
  assert.ok(h.includes('别说自己忘了'))
})

test('隐私闸：白名单外的人问 → 挡；白名单内 → 放行', async (t) => {
  const restore = stubFetch(HITS, [])
  t.after(restore)
  const out = makeBot({ chatKey: 'group:999', cfg: { privacyMode: 'whitelist', privacyPeople: '2842425998', privacyNotice: true } })
  out.ev.sender = { qq: 555555, name: '路人' }
  plugin.setup(out.bot)
  await out.stages.find(([s]) => s === 'before-turn')[1](out.ev)
  assert.ok(out.ev.hint.join('\n').includes('被隐私设置挡住'), out.ev.hint.join('\n'))

  const inside = makeBot({ chatKey: 'group:999', cfg: { privacyMode: 'whitelist', privacyPeople: '2842425998' } })
  inside.ev.sender = { qq: 2842425998, name: '主人' }
  plugin.setup(inside.bot)
  await inside.stages.find(([s]) => s === 'before-turn')[1](inside.ev)
  assert.ok(inside.ev.hint.join('\n').includes('看海'), '白名单内可以用私聊记忆')
})

test('隐私闸：off（默认）不拦任何东西', async (t) => {
  const restore = stubFetch(HITS, [])
  t.after(restore)
  const { bot, stages, ev } = makeBot({ chatKey: 'group:777', cfg: { privacyMode: 'off' } })
  plugin.setup(bot)
  await stages.find(([s]) => s === 'before-turn')[1](ev)
  assert.ok(ev.hint.join('\n').includes('看海'))
  assert.equal(/被隐私设置挡住/.test(ev.hint.join('\n')), false)
})
