/**
 * plugins/mem-graph/internalize.js — C 阶段「记忆内化」的纯函数
 *
 * 两件事，都是"记忆系统自己长出来"的部分：
 *   ① internalize：把星图里最重的记忆压成她人设里的一段（`## 十一、我记着的`）
 *   ② extract：从最近的聊天里抽值得记的事（每 30 分钟一次，边聊边攒）
 *
 * 纪律（别改）：
 *   · **私聊来源（secret）的记忆绝不进人设** —— 人设进每一条上下文，包括群聊
 *   · 人设段只写"她记得的事"，用她的口吻；不写技术标记、不写"根据记忆库"
 *   · 段落用标记包起来，重写时只替换标记之间，别碰其它章
 */

export const SECTION_HEADING = '## 十一、我记着的（她自己攒下来的）'
export const START_MARK = '<!-- memory:start 自动生成，别手改 -->'
export const END_MARK = '<!-- memory:end -->'

const clampText = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/**
 * 人设段提示词：把记忆压成她的第一人称。
 * @param {{memories: Array<{content:string,who?:string,topics?:string[]}>, yesterday?: string}} o
 */
export function buildInternalizePrompt({ memories = [], yesterday = '' } = {}) {
  const list = memories.slice(0, 40).map((m, i) => `${i + 1}. ${clampText(m.content, 80)}`).join('\n')
  const prev = String(yesterday || '').trim()
  return `【后台整理任务】不要调用任何工具，直接输出文字。

你是绘梨衣。下面是你这段时间真正经历过、记下来的事（别人不知道你记着这些）。把它们整理成「你记得的事」，写成你自己会记得的样子。

【你记着的事（原始条目）】
${list || '(空)'}
${prev ? `\n【你现在写的这一节（上一版，仅供你参考，不要照抄）】\n${prev}\n` : ''}
要求：
- 输出 8~14 条，每条一行，以「- 」开头
- 用第一人称、口语、短句；像在心里过一遍，不像在写档案
- 写"谁、什么事、当时什么感觉"，具体一点；不要编号、不要小标题、不要 markdown 加粗
- 不要出现"记忆""数据库""条目""根据记录"这类词
- 不确定细节的就写淡一点（"好像""大概"），别编
- 总长度不超过 600 字
- 只输出这些行，不要别的话`
}

/** 解析人设段输出：只留 `- ` 开头的行 */
export function parseInternalize(raw) {
  const lines = String(raw || '').split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-·•]\s*\S/.test(l))
    .map((l) => `- ${l.replace(/^[-·•]\s*/, '').replace(/\*\*/g, '')}`)
  const uniq = []
  const seen = new Set()
  for (const l of lines) {
    const key = l.slice(2, 18)
    if (seen.has(key)) continue
    seen.add(key)
    uniq.push(l)
  }
  const kept = uniq.slice(0, 14)
  let total = 0
  const out = []
  for (const l of kept) {
    if (total + l.length > 600) break
    total += l.length + 1
    out.push(l)
  }
  return out
}

/** 把新的一段写进人设文本（只替换标记之间；没有标记就追加到末尾） */
export function applySection(personaText, lines = []) {
  const body = lines.join('\n')
  const block = `${SECTION_HEADING}\n\n${START_MARK}\n${body}\n${END_MARK}`
  const text = String(personaText || '')
  if (!lines.length) return { ok: false, text, reason: 'no-lines' }
  if (text.includes(START_MARK) && text.includes(END_MARK)) {
    const start = text.indexOf(START_MARK)
    const end = text.indexOf(END_MARK) + END_MARK.length
    // 连同上一行的小标题一起替换（若存在）
    const headStart = text.lastIndexOf(SECTION_HEADING, start)
    const from = headStart >= 0 ? headStart : start
    const next = `${text.slice(0, from).trimEnd()}\n\n${block}\n${text.slice(end).replace(/^\s*\n/, '')}`
    return { ok: true, text: next }
  }
  return { ok: true, text: `${text.trimEnd()}\n\n${block}\n` }
}

/**
 * 提取提示词：从一段聊天里抽值得记的事。
 * @param {{lines: string[], chatLabel?: string, isPrivate?: boolean, recent?: string[]}} o
 */
export function buildExtractPrompt({ lines = [], chatLabel = '', isPrivate = false, recent = [] } = {}) {
  const chunk = lines.slice(0, 80).join('\n')
  const recentBlock = recent.length ? `\n【已经记过的（别重复）】\n${recent.slice(0, 12).map((r) => `- ${clampText(r, 50)}`).join('\n')}\n` : ''
  return `【后台整理任务】不要调用任何工具，直接输出一行 JSON 数组，不要别的话。

下面是${isPrivate ? '一段私聊' : '一个群'}里刚发生的话（${chatLabel || '未知会话'}）。挑出**值得长期记住**的：关于人的事实、约定、喜好、近况、关系变化。日常寒暄（在吗/哈哈/晚安）不要。
${recentBlock}
【聊天】
${chunk || '(空)'}

只输出 JSON 数组，最多 5 条，每条：
{"content":"一句话，主语要明确（谁说了什么/发生了什么）","who":"相关人，写成 名字(QQ:号码)，逗号分隔，可空","topics":["1~3 个话题词"],"importance":0.3到1}
规则：
- 只写这段话里**真实出现**的，不推测、不补全
- 一条只讲一件事，不超过 40 字
- **主语用聊天里真实出现的昵称**（"主人""小默"），不要写"用户""对方""某人"这种泛称；她说的话用"她"
- 聊天里给了「名字(QQ:号码)」的，who 就原样带上 QQ，例如："who":"有风来兮(QQ:123456),结发受长生(QQ:654321)"
- 时间尽量写清楚（"十一月十五号""下周三"），别只写"明天"
- 没有值得记的就输出 []`
}

/** 解析提取结果（容错：抓第一个 JSON 数组） */
export function parseExtract(raw) {
  const text = String(raw || '').trim()
  if (!text) return []
  let arr = null
  try { arr = JSON.parse(text) } catch {
    const m = /\[[\s\S]*\]/.exec(text)
    if (m) { try { arr = JSON.parse(m[0]) } catch { arr = null } }
  }
  if (!Array.isArray(arr)) return []
  return arr
    .filter((x) => x && typeof x === 'object' && String(x.content || '').trim())
    .slice(0, 5)
    .map((x) => ({
      content: clampText(x.content, 90),
      who: String(x.who || '').slice(0, 40),
      topics: Array.isArray(x.topics) ? x.topics.map((t) => String(t).slice(0, 12)).slice(0, 3) : [],
      importance: Math.max(0.3, Math.min(1, Number(x.importance) || 0.6)),
    }))
}

/** 注入块文案：她的口吻，不带系统标签 */
/**
 * 把记忆里的 who（名字，逗号分隔）渲染成群消息同款标签：[名字(QQ:123456)]
 * 2026-11-19 主人反馈：记忆里只有昵称、没有 QQ，她分不清是谁。
 */
export function formatPeopleTag(who, resolveQq = () => '') {
  const names = String(who || '').split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean).slice(0, 3)
  if (!names.length) return ''
  return names.map((n) => {
    const qq = String(resolveQq(n) || '').trim()
    return qq && /^\d{4,14}$/.test(qq) ? `[${n}(QQ:${qq})]` : `[${n}]`
  }).join('')
}

export function formatRecallBlock(hits = [], { allowSecret = true, inGroup = false, resolveWho = null } = {}) {
  // 2026-11-16 主人要求：程序层面删掉隐私过滤 —— 不再按 secret 跳过、也不再标注来源
  const picks = []
  let budget = 300
  const top = Number(hits[0]?.score || 0)
  for (const h of hits.slice(0, 4)) {
    if (Number(h.score || 0) < top * 0.55) break
    const body = clampText(h.content, 60)
    const tag = typeof resolveWho === 'function' ? formatPeopleTag(h.who, resolveWho) : ''
    if (budget - body.length - tag.length < 0) break
    budget -= body.length + tag.length + 8
    picks.push(`${tag}${body}`)
  }
  if (!picks.length) return ''
  return `（忽然想起来：${picks.join('；')}。这些是你自己记着的旧事，不是这一轮他刚说的。）`
}
