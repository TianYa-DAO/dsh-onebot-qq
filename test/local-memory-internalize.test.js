/** test/local-memory-internalize.test.js — C 阶段：记忆内化（人设段）+ 后台自提取 + 回忆口吻注入 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildInternalizePrompt, parseInternalize, applySection,
  buildExtractPrompt, parseExtract, formatRecallBlock,
  SECTION_HEADING, START_MARK, END_MARK,
} from '../plugins/mem-graph/internalize.js'

test('人设段：只留「- 」行、去重、上限 14 条 / 600 字、去 markdown 粗体', () => {
  const raw = [
    '好的，我整理一下：',
    '- **小默**喜欢打黑神话，卡在虎先锋',
    '- 主人熬了通宵，第二天十点才睡',
    '- 小默喜欢打黑神话，卡在虎先锋',        // 重复（前缀相同）
    '1. 编号行不要',
    '- 爱丽丝约我跑团，我说好，但别嫌我笨',
  ].join('\n')
  const lines = parseInternalize(raw)
  assert.ok(lines.length >= 2 && lines.length <= 14)
  assert.ok(lines.every((l) => l.startsWith('- ')))
  assert.equal(lines.some((l) => l.includes('**')), false, '不要 markdown 粗体')
  assert.equal(lines.some((l) => l.startsWith('1.')), false)
  assert.equal(new Set(lines).size, lines.length, '去重')
})

test('人设段：空输出 → 空数组（不写空段）', () => {
  assert.deepEqual(parseInternalize(''), [])
  assert.deepEqual(parseInternalize('我不知道该写什么'), [])
})

test('写进人设：只替换标记之间，其它章一个字不动', () => {
  const persona = `# 绘梨衣\n\n## 一、我是谁\n内容A\n\n${SECTION_HEADING}\n\n${START_MARK}\n- 旧的一条\n${END_MARK}\n\n## 十二、别的\n内容B\n`
  const r = applySection(persona, ['- 新的第一条', '- 新的第二条'])
  assert.equal(r.ok, true)
  assert.ok(r.text.includes('内容A') && r.text.includes('内容B'), '其它章要保留')
  assert.ok(r.text.includes('新的第一条'))
  assert.equal(r.text.includes('旧的一条'), false, '旧段要被换掉')
  assert.equal((r.text.match(/memory:start/g) || []).length, 1, '标记只留一份')
})

test('写进人设：没有标记时追加到末尾；空内容不写', () => {
  const persona = '# 绘梨衣\n\n## 一、我是谁\n内容A\n'
  const r = applySection(persona, ['- 一条'])
  assert.ok(r.text.includes(SECTION_HEADING))
  assert.ok(r.text.endsWith('一条\n') || r.text.includes('- 一条'))
  assert.equal(applySection(persona, []).ok, false)
})

test('提取：正常 JSON / 代码块 / 垃圾 / 空', () => {
  const ok = parseExtract('[{"content":"小默说下周考完试再来","who":"小默","topics":["考试"],"importance":0.7}]')
  assert.equal(ok.length, 1)
  assert.equal(ok[0].who, '小默')
  assert.deepEqual(ok[0].topics, ['考试'])
  const fenced = parseExtract('```json\n[{"content":"主人明天要出差"}]\n```')
  assert.equal(fenced.length, 1)
  assert.equal(parseExtract('没什么好记的').length, 0)
  assert.equal(parseExtract('[]').length, 0)
})

test('提取：importance 夹紧、最多 5 条、超长裁剪', () => {
  const many = JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ content: `第${i}件事`.repeat(20), importance: 9 })))
  const r = parseExtract(many)
  assert.equal(r.length, 5)
  assert.ok(r[0].content.length <= 91)
  assert.ok(r[0].importance <= 1)
})

test('回忆块：她的口吻、不带系统标签；隐私过滤已删（不再区分来源）', () => {
  const hits = [
    { content: '她说她最喜欢下雨天待在家里', score: 0.2, secret: false },
    { content: '他答应周末带她去看海', score: 0.18, secret: true },
    { content: '另一个不相关的事', score: 0.02, secret: false },
  ]
  const block = formatRecallBlock(hits, { inGroup: true })
  assert.ok(block.startsWith('（忽然想起来：'))
  assert.ok(block.includes('下雨天'))
  assert.ok(block.includes('看海'), '2026-11-16 起程序层面不再按 secret 过滤')
  assert.equal(/私聊里跟我说过/.test(block), false, '不再标注来源')
  assert.equal(/长期记忆|记忆库|数据库/.test(block), false, '不能有系统标签')
})

test('回忆块：低于最高分 55% 的不进；没命中就不给块', () => {
  const mixed = [
    { content: '相关的事', score: 0.3, secret: false },
    { content: '擦边的事', score: 0.1, secret: false },
  ]
  assert.equal(formatRecallBlock(mixed).includes('擦边'), false)
  assert.equal(formatRecallBlock([]), '')
})

test('提示词：内化要求第一人称短句、禁止"记忆/条目"这类词', () => {
  const p = buildInternalizePrompt({ memories: [{ content: '小默卡在虎先锋' }] })
  assert.ok(p.includes('第一人称'))
  assert.ok(p.includes('小默卡在虎先锋'))
  assert.ok(p.includes('不要出现"记忆"'))
  assert.ok(p.includes('8~14 条'))
})

test('提示词：提取要求只写真实出现的、没有就给 []', () => {
  const p = buildExtractPrompt({ lines: ['小默: 我下周考试'], chatLabel: '群100', isPrivate: false })
  assert.ok(p.includes('小默: 我下周考试'))
  assert.ok(p.includes('不推测'))
  assert.ok(p.includes('输出 []'))
})

test('人物标签：[名字(QQ:号)]，跟群消息同款；查不到 QQ 就只留 [名字]', async () => {
  const { formatPeopleTag } = await import('../plugins/mem-graph/internalize.js')
  const idx = { 有风来兮: '123456789', 结发受长生: '987654321' }
  assert.equal(formatPeopleTag('有风来兮', (n) => idx[n]), '[有风来兮(QQ:123456789)]')
  assert.equal(formatPeopleTag('有风来兮,结发受长生', (n) => idx[n]),
    '[有风来兮(QQ:123456789)][结发受长生(QQ:987654321)]')
  assert.equal(formatPeopleTag('路人甲', () => ''), '[路人甲]', '没有 QQ 也不能丢名字')
  assert.equal(formatPeopleTag('', () => ''), '')
})

test('回忆块里的每一行都带人物标签（她才能分清是谁）', async () => {
  const { formatRecallBlock } = await import('../plugins/mem-graph/internalize.js')
  const hits = [{ content: '反馈许愿手牌上限加1效果异常', who: '结发受长生', score: 0.5 }]
  const block = formatRecallBlock(hits, { resolveWho: (n) => (n === '结发受长生' ? '987654321' : '') })
  assert.ok(block.includes('[结发受长生(QQ:987654321)]'), block)
  assert.ok(block.includes('反馈许愿手牌上限'), block)
})
