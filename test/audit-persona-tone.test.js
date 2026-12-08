/**
 * test/audit-persona-tone.test.js — 人设里的「不装深沉」纪律必须在（2026-11-19）
 *
 * 背景：有一张"如何像 DeepSeek 一样说话"的表，右列是「这话我记下了」「睡吧，我守着」这类端着的腔调。
 * 那是 AI 演"沉稳"的味道，绘梨衣恰恰不该这么说话 —— 她该是左列那种平白、轻、有点笨拙。
 * 这条测试锁住：人设里必须留着这段禁令，别哪天被清理掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const FILE = process.env.QQ_PERSONA_FILE || '/home/ubuntu/.dsh/dsh-onebot-qq/personas/绘梨衣.md'

test('人设里必须有「不装深沉 / 禁 AI 腔」的纪律', (t) => {
  if (!fs.existsSync(FILE)) { t.skip('没找到人设文件'); return }
  const text = fs.readFileSync(FILE, 'utf8')
  assert.ok(/不装深沉|AI 腔/.test(text), '缺少"不装深沉/AI腔"这条纪律')
  // 至少要列出两个具体禁语例子，否则模型不知道"深沉"指什么
  const banned = ['这话我记下了', '这事我心里有数', '我守着']
  const hits = banned.filter((w) => text.includes(w))
  assert.ok(hits.length >= 2, `禁语例子太少（只找到 ${hits.join('、') || '无'}）`)
  assert.ok(/平白|轻|笨拙/.test(text), '要有"平白/轻/笨拙"的正向对照')
})

test('人设大小仍在 agent-instructions 预算内（64KB）', (t) => {
  if (!fs.existsSync(FILE)) { t.skip('没找到人设文件'); return }
  const bytes = fs.statSync(FILE).size
  assert.ok(bytes < 65536, `人设 ${bytes} 字节，超过 65536 预算`)
})
