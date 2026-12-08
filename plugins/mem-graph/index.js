/**
 * mem-graph — 长期记忆（星图联想）子插件（id: 'mem-graph'，order: 92）
 *
 * 干什么：把「本机的长期记忆」接进回话链路 —— 记忆本体在外部服务 `memd`
 * （默认 `http://127.0.0.1:18082`，SQLite + 扩散激活检索；见 /home/ubuntu/mem-graph/）。
 *
 * 两条纪律（照抄 group-memory 的教训）：
 *  ① **只给指针，不贴正文**。回话前只塞一行「有 N 条相关记忆」+ 第一条摘要；
 *     正文由它自己调 `recall_memory` 取 —— 贴正文会被模型当成"群友说的话"，且白烧上下文。
 *  ② **失败一律静默降级**：memd 没起 / 超时 / 500 → 什么都不加，绝不拖住这一轮。
 *
 * 保密：群聊里检索时**排除私聊来源的记忆**（includeSecret=false）；
 *      私聊里才允许带私聊记忆。私聊里的事不该出现在群里。
 */

const DEFAULT_ENDPOINT = 'http://127.0.0.1:18082'

/** 一行摘要：去掉换行、截断 */
function oneLine(s, max = 60) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

import fs from 'node:fs'
import path from 'node:path'
import { dreamComplete } from '../dream/llm.js'
import {
  buildInternalizePrompt, parseInternalize, applySection,
  buildExtractPrompt, parseExtract, formatRecallBlock, formatPeopleTag, START_MARK, END_MARK,
} from './internalize.js'

export default {
  id: 'mem-graph',
  title: '长期记忆（星图）',
  order: 92,

  configSchema: {
    enabled: {
      type: 'bool', default: true, group: '长期记忆', label: '长期记忆（回话前给指针）',
      hint: '开：回话前查一次相关记忆，给一行指针，它能自己调 recall_memory 细看。关：完全不用长期记忆。',
    },
    endpoint: {
      type: 'str', default: DEFAULT_ENDPOINT, group: '长期记忆', label: '记忆服务地址',
      hint: 'memd 的 HTTP 地址（本机）。默认 http://127.0.0.1:18082，一般不用改。',
    },
    recallK: {
      type: 'int', default: 5, min: 1, max: 10, step: 1, group: '长期记忆', label: '工具默认回想条数',
      hint: '它调 recall_memory 时默认取几条（最多 10）。',
    },
    pointerEnabled: {
      type: 'bool', default: true, group: '长期记忆', label: '回话前自动给指针',
      hint: '关：不再自动提示，只能靠它自己想起来查（省一点延迟）。',
    },
    injectCount: {
      type: 'int', default: 3, min: 0, max: 6, step: 1, group: '长期记忆', label: '回话前注入几条记忆',
      hint: '0 = 只给一行指针（老行为）；1~6 = 直接把最相关的几条记忆正文写进提示里，它不用再调工具。',
    },
    injectMinScore: {
      type: 'float', default: 0.15, min: 0, max: 1, step: 0.05, group: '长期记忆', label: '注入的最低相关度',
      hint: '分太低的不注入。真实数据的分数常年在 0.1~0.2，所以默认 0.15；另外还要求不低于当轮最高分的 55%。',
    },
    internalizeEnabled: {
      type: 'bool', default: true, group: '长期记忆', label: '每天写进人设「我记着的」',
      hint: '每天 04:40 把最重的记忆压成一段（她的口吻）写进人设第十一章。私聊来源的绝不写进去（人设会进群聊）。',
    },
    internalizeKeep: {
      type: 'int', default: 40, min: 10, max: 80, step: 5, group: '长期记忆', label: '人设段参考多少条记忆',
      hint: '取星图里最重、最近被想起的这么多条来压成一段（压完只留 8~14 行）。',
    },
    extractEnabled: {
      type: 'bool', default: true, group: '长期记忆', label: '边聊边自提取记忆',
      hint: '每 30 分钟把新聊天里值得记的事抽出来写进星图（不用等 04:00 批量）。',
    },
    extractIntervalMin: {
      type: 'int', default: 30, min: 10, max: 240, step: 10, unit: '分钟', group: '长期记忆', label: '自提取间隔',
      hint: '多久抽一次；太频繁会多花模型调用。',
    },
    privacyMode: {
      type: 'enum', default: 'off', group: '长期记忆·隐私', label: '隐私闸',
      options: [
        { value: 'off', label: '关（不拦，什么都记得）' },
        { value: 'blacklist', label: '黑名单：名单里的群/人不许用私聊记忆' },
        { value: 'whitelist', label: '白名单：只有名单里的群/人可以用私聊记忆' },
      ],
      hint: '只管「私聊来源的记忆」在群聊里能不能被想起；不影响别的。拦下来时她会知道自己被挡了，不会说"忘了"。',
    },
    privacyGroups: {
      type: 'text', default: '', group: '长期记忆·隐私', label: '群名单（逗号分隔群号）',
      hint: '黑名单模式=这些群不许用；白名单模式=只有这些群可以。留空 = 名单为空。',
    },
    privacyPeople: {
      type: 'text', default: '', group: '长期记忆·隐私', label: '人名单（逗号分隔 QQ 号）',
      hint: '按"说话的人"判断：黑名单=这些人问起不答私聊记忆；白名单=只有这些人可以。',
    },
    privacyNotice: {
      type: 'bool', default: true, group: '长期记忆·隐私', label: '被拦时让她知道（别说忘了）',
      hint: '开：被拦时提示她"有 N 条被隐私设置挡住了"，她会说"这边不方便说"而不是"我不记得"。关：她就真的不知道有这回事。',
    },
    recentWindowHours: {
      type: 'int', default: 36, min: 0, max: 168, step: 6, unit: '小时', group: '长期记忆', label: '「最近的事」时间窗',
      hint: '不管问什么，都把这段时间内的事带几件进来（像人记得"昨天发生了什么"）。0 = 关掉这一层。',
    },
    recentKeep: {
      type: 'int', default: 4, min: 0, max: 8, step: 1, group: '长期记忆', label: '「最近的事」带几条',
      hint: '默认 4 条，按新近度取；私聊的事会标注来源。',
    },
    healthEnabled: {
      type: 'bool', default: true, group: '长期记忆', label: '每天体检记忆',
      hint: '每天 04:20 去重 + 归档过期记忆（被取代的旧记忆保留在库里，只是不再召回）。',
    },
    pointerMinChars: {
      type: 'int', default: 6, min: 1, max: 60, step: 1, group: '长期记忆', label: '消息至少多少字才查',
      hint: '太短的话（「在吗」「哈哈」）不值得查记忆。',
    },
    timeoutMs: {
      type: 'int', default: 1500, min: 200, max: 8000, step: 100, unit: '毫秒', group: '长期记忆', label: '查询超时',
      hint: '超过就当作没有记忆、继续回话（不拖住这一轮）。',
    },
  },

  setup(bot) {
    const cfg = bot.cfg || {}
    const log = bot.log

    const endpointOf = () => String(cfg.endpoint || DEFAULT_ENDPOINT).trim().replace(/\/+$/, '')
    const timeoutOf = () => (Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 1500)
    const kOf = () => (Number(cfg.recallK) > 0 ? Number(cfg.recallK) : 5)

    /** 是否该在群聊里看到私聊记忆 —— 群聊永远 false（保密） */
    const secretAllowed = (chatKey) => !String(chatKey || '').startsWith('group:')

    async function callRecall({ text, chatKey, k, depth = 2, minScore = 0 }) {
      if (!String(text || '').trim()) return []
      try {
        const res = await fetch(`${endpointOf()}/api/recall`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            text: String(text).slice(0, 400),
            chat: chatKey || '',
            k: Math.max(1, Math.min(10, Number(k) || kOf())),
            depth,
            // 跨会话记忆：默认允许（由上层决定怎么用）；cancel 掉旧的口径
            includeSecret: cfg.crossContextRecall !== false,
            bump: true,
          }),
          signal: AbortSignal.timeout(timeoutOf()),
        })
        if (!res.ok) return []
        const data = await res.json()
        const items = Array.isArray(data?.items) ? data.items : []
        return items.filter((x) => Number(x?.score || 0) >= minScore)
      } catch (e) {
        // 记忆服务没起 / 超时 → 静默降级
        try { log.debug(`[长期记忆] 查询失败（已忽略）: ${e?.message || e}`) } catch { /* 忽略 */ }
        return []
      }
    }

    /** 名字 → QQ 索引（读归档；10 分钟缓存）。记忆里只存昵称，注入时要还原成 [名字(QQ:号)] */
    let nameIdx = { at: 0, map: new Map() }
    function nameQqIndex() {
      const now = Date.now()
      if (now - nameIdx.at < 10 * 60000 && nameIdx.map.size) return nameIdx.map
      const map = new Map()
      try {
        const dir = String(bot.core?.archive?.dir || '').trim()
        const names = dir ? fs.readdirSync(dir) : []
        for (const name of names) {
          if (!/^(group|private)_\d{1,14}\.jsonl$/.test(name)) continue
          let lines = []
          try {
            lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).slice(-800)
          } catch { continue }
          for (const line of lines) {
            try {
              const r = JSON.parse(line)
              const qq = String(r?.sender?.qq || '').trim()
              const nm = String(r?.sender?.card || r?.sender?.name || '').trim()
              if (!/^\d{4,14}$/.test(qq) || !nm) continue
              map.set(nm, qq)                     // 后来的覆盖先前的（昵称会改）
            } catch { /* 坏行跳过 */ }
          }
        }
      } catch { /* 归档不可读时保持空表 */ }
      nameIdx = { at: now, map }
      return map
    }
    const resolveWho = (name) => nameQqIndex().get(String(name).trim()) || ''

    /** 最近 N 小时发生、被记下来的事（不依赖关键词命中，像"昨天的事我还记得"） */
    async function callRecent({ hours = 36, keep = 4 } = {}) {
      if (!(hours > 0) || !(keep > 0)) return []
      try {
        const since = Date.now() - hours * 3600000
        const res = await fetch(`${endpointOf()}/api/memories?status=active&since=${since}&order=recent&limit=${Math.max(1, Math.min(20, keep * 3))}`,
          { signal: AbortSignal.timeout(timeoutOf()) })
        if (!res.ok) return []
        const data = await res.json()
        const items = Array.isArray(data?.items) ? data.items : []
        return items.filter((x) => !x.archived && !x.superseded_by).slice(0, keep)
      } catch { return [] }
    }

    // ── 入口 ①：回话前给一行指针 ─────────────────────────────
    bot.on('before-turn', async (ev) => {
      if (cfg.enabled === false) return
      if (!ev?.wake) return
      if (ev.wake.kind === 'welcome') return
      const text = String(ev.text || '').trim()
      if (text.length < (Number(cfg.pointerMinChars) || 6)) return

      // ── 隐私闸（2026-11-16）：只管"私聊来源的记忆"能不能在这个会话用 ──
      const listOf = (v) => String(v || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
      const mode = String(cfg.privacyMode || 'off')
      const groups = listOf(cfg.privacyGroups)
      const people = listOf(cfg.privacyPeople)
      const groupId = String(ev.groupId || (String(ev.chatKey || '').startsWith('group:') ? String(ev.chatKey).slice(6) : ''))
      const speakerQq = String(ev.sender?.qq || '')
      const inList = (id, list) => Boolean(id) && list.includes(String(id))
      let allowSecret = true
      let blockReason = ''
      if (mode === 'blacklist') {
        if (inList(groupId, groups)) { allowSecret = false; blockReason = `群${groupId}在隐私黑名单` }
        else if (inList(speakerQq, people)) { allowSecret = false; blockReason = `QQ${speakerQq}在隐私黑名单` }
      } else if (mode === 'whitelist') {
        const okGroup = groups.length ? inList(groupId, groups) : false
        const okPerson = people.length ? inList(speakerQq, people) : false
        if (!okGroup && !okPerson) { allowSecret = false; blockReason = '不在隐私白名单' }
      }
      if (blockReason) log.debug(`[隐私] ${ev.chatKey} 私聊记忆被拦：${blockReason}`)

      const inGroup = String(ev.chatKey || '').startsWith('group:')
      const wantInject = Math.max(0, Math.min(6, Number(cfg.injectCount) || 0))
      const minScore = Number(cfg.injectMinScore) || 0.15

      // 第一层：检索（includeSecret 永远 true —— 自己过滤，才知道被挡了几条）
      const rawHits = await callRecall({
        text, chatKey: ev.chatKey, k: Math.max(4, wantInject + 2), depth: 2,
        minScore: wantInject ? minScore : 0.25, includeSecret: true,
      })
      const blockedHits = allowSecret ? [] : rawHits.filter((h) => h.secret)
      const hits = allowSecret ? rawHits : rawHits.filter((h) => !h.secret)
      const top = hits[0]
      const block = (wantInject > 0 && hits.length)
        ? formatRecallBlock(hits.slice(0, wantInject), { allowSecret, inGroup, resolveWho })
        : ''

      // 第二层：「最近的事」—— 不靠关键词命中也记得昨天
      const recent = await callRecent({ hours: Number(cfg.recentWindowHours ?? 36), keep: Number(cfg.recentKeep ?? 4) })
      const blockedRecent = allowSecret ? [] : recent.filter((r) => r.secret)
      const recentLines = []
      for (const r of recent) {
        if (r.secret && !allowSecret) continue
        if (recentLines.length >= Number(cfg.recentKeep ?? 4)) break
        const body = String(r.content || '').replace(/\s+/g, ' ').slice(0, 56)
        if (!body) continue
        if (block && block.includes(body.slice(0, 12))) continue
        const tag = formatPeopleTag(r.who, resolveWho)
        recentLines.push(`${tag}${body}`)
      }

      // 被隐私闸挡住时：告诉她"有 N 件被挡了"，别假装忘记
      const blockedCount = blockedHits.length + blockedRecent.length
      const notice = (cfg.privacyNotice !== false && blockedCount > 0 && !allowSecret)
        ? `（有 ${blockedCount} 件你记着的事被隐私设置挡住了，这一轮你不能讲。`
          + '被问到就如实说你这边被挡着、不方便说 —— 别说自己忘了，也别假装不知道。）'
        : ''

      if (block || recentLines.length || notice) {
        const parts = []
        if (block) parts.push(block)
        if (recentLines.length) parts.push(`（这几天的事你也记得：${recentLines.join('；')}。）`)
        if (notice) parts.push(notice)
        ev.hint.push(parts.join('\n'))
        log.debug(`[长期记忆] ${ev.chatKey}：检索 ${hits.length} / 最近 ${recentLines.length} / 拦截 ${blockedCount} 条`)
        return
      }

      // 第三层：兜底指针（wantInject=0 或都没东西时）
      if (hits.length && top) {
        ev.hint.push(
          `[长期记忆] 有 ${hits.length} 条可能相关的记忆：${oneLine(top.content, 50)}`
          + '｜需要更多细节就调 recall_memory',
        )
        log.debug(`[长期记忆] 指针 ${ev.chatKey}: ${hits.length} 条，首条分 ${top.score}`)
      }
    })

    // ── 入口 ①·五：每天 04:20 记忆体检（去重 + 归档过期；被取代的旧条目只是不再召回）──
    let healthTimer = null
    const HEALTH_AT_MIN = 4 * 60 + 20
    let lastHealthDay = ''
    async function runHealth() {
      if (cfg.healthEnabled === false) return
      try {
        const res = await fetch(`${endpointOf()}/api/health`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'apply' }),
          signal: AbortSignal.timeout(30000),
        })
        const d = await res.json().catch(() => null)
        if (d?.ok) {
          log.info(`[记忆体检] 合并 ${d.merged ?? 0} 条 · 归档 ${d.archived ?? 0} 条`
            + `｜剩余重复 ${d.duplicates ?? '?'} · 矛盾候选 ${d.contradictions ?? '?'}`)
        } else {
          log.warn(`[记忆体检] 失败：${d?.error || res.status}`)
        }
      } catch (e) {
        log.warn(`[记忆体检] 调用失败（不影响回话）：${e.message}`)
      }
    }
    // ── 入口 ①·六：每天 04:40 写进人设「十一、我记着的」──
    const personaFileOf = () => {
      const dir = String(cfg.personaDir || bot.core?.personaDir || path.join(bot.core?.dataDir || '.', 'personas')).trim()
      const name = String(cfg.activePersonaName || bot.core?.activePersona || '绘梨衣').trim()
      return path.join(dir, `${name}.md`)
    }
    let lastInternalizeDay = ''
    async function internalizePersona({ force = false } = {}) {
      if (cfg.internalizeEnabled === false) return { ok: false, reason: 'disabled' }
      const file = personaFileOf()
      try {
        const res = await fetch(`${endpointOf()}/api/memories?status=active&limit=${Math.max(10, Math.min(80, Number(cfg.internalizeKeep) || 40))}`, { signal: AbortSignal.timeout(5000) })
        const data = await res.json().catch(() => null)
        const items = Array.isArray(data?.items) ? data.items : []
        // 2026-11-16 主人要求：隐私过滤已删，人设也照样可以用这些记忆
        const safe = items
        if (!safe.length) return { ok: false, reason: 'no-memories' }
        let persona = ''
        try { persona = fs.readFileSync(file, 'utf8') } catch { return { ok: false, reason: 'no-persona' } }
        const prev = (() => {
          const i = persona.indexOf(START_MARK), j = persona.indexOf(END_MARK)
          return i >= 0 && j > i ? persona.slice(i + START_MARK.length, j).trim() : ''
        })()
        const complete = typeof cfg.completeText === 'function' ? cfg.completeText : dreamComplete
        const gen = await complete({ prompt: buildInternalizePrompt({ memories: safe, yesterday: prev }), maxTokens: 2000 })
        if (!gen?.ok) return { ok: false, reason: 'model-failed', error: gen?.error }
        const lines = parseInternalize(gen.text)
        if (!lines.length) return { ok: false, reason: 'empty' }
        const next = applySection(persona, lines)
        if (!next.ok) return { ok: false, reason: next.reason }
        if (next.text.length > 60000) return { ok: false, reason: 'too-long' }   // 人设预算 64KB
        fs.mkdirSync(path.dirname(file), { recursive: true })
        try { fs.copyFileSync(file, `${file}.bak-memauto-${Date.now()}`) } catch { /* 备份失败也继续 */ }
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, next.text, { mode: 0o644 })
        fs.renameSync(tmp, file)
        lastInternalizeDay = todayKey()
        saveInternalState({ lastInternalizeDay })
        log.info(`[记忆内化] ${path.basename(file)} 第 11 章已更新（${lines.length} 行，参考 ${safe.length} 条）`)
        return { ok: true, lines: lines.length, refs: safe.length }
      } catch (e) {
        log.warn(`[记忆内化] 失败（不影响回话）：${e.message}`)
        return { ok: false, reason: 'error', error: e.message }
      }
    }

    // ── 入口 ①·七：每 30 分钟自提取（边聊边攒）──
    const archiveDirOf = () => String(bot.core?.archive?.dir || path.join(bot.core?.dataDir || '.', 'logs', 'qq_chat')).trim()
    let internal = { cursors: {}, lastExtractAt: 0, lastInternalizeDay: '' }
    try { internal = { ...internal, ...JSON.parse(fs.readFileSync(path.join(bot.core?.dataDir || '.', 'state', 'mem-internal.json'), 'utf8')) } } catch { /* 首次 */ }
    function saveInternalState(patch = {}) {
      internal = { ...internal, ...patch }
      try {
        const f = path.join(bot.core?.dataDir || '.', 'state', 'mem-internal.json')
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, JSON.stringify({ ...internal, lastInternalizeDay }, null, 1), { mode: 0o600 })
      } catch { /* 忽略 */ }
    }
    const todayKey = () => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    let extracting = false
    async function extractOnce({ force = false } = {}) {
      if (cfg.extractEnabled === false || extracting) return { ok: false, reason: 'off' }
      extracting = true
      try {
        let names = []
        try { names = fs.readdirSync(archiveDirOf()) } catch { return { ok: false, reason: 'no-archive' } }
        let total = 0
        for (const name of names.sort()) {
          const m = /^(group|private)_(\d{1,14})\.jsonl$/.exec(name)
          if (!m) continue
          const chatKey = `${m[1]}:${m[2]}`
          const file = path.join(archiveDirOf(), name)
          let rows = []
          try { rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { continue }
          const since = Number(internal.cursors?.[chatKey] || 0)
          const fresh = []
          for (const line of rows) {
            try {
              const r = JSON.parse(line)
              const ts = Number(r.ts) || 0
              if (ts <= since) continue
              if (!String(r.text || '').trim()) continue
              fresh.push({ ts, r })
            } catch { /* 坏行跳过 */ }
          }
          if (fresh.length < (force ? 1 : 3)) continue
          const lines = fresh.slice(-80).map(({ r }) => {
            if (r.dir === 'out') return `她: ${String(r.text).slice(0, 120)}`
            const nm = String(r.sender?.card || r.sender?.name || '').trim() || '他'
            const qq = String(r.sender?.qq || '').trim()
            return `${/^\d{4,14}$/.test(qq) ? `${nm}(QQ:${qq})` : nm}: ${String(r.text).slice(0, 120)}`
          })
          const isPrivate = m[1] === 'private'
          const complete = typeof cfg.completeText === 'function' ? cfg.completeText : dreamComplete
          const gen = await complete({ prompt: buildExtractPrompt({ lines, chatLabel: chatKey, isPrivate }), maxTokens: 1200 })
          if (!gen?.ok) continue
          const items = parseExtract(gen.text)
          for (const it of items) {
            try {
              await fetch(`${endpointOf()}/api/add`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  chat: chatKey, source: isPrivate ? 'private' : 'group',
                  content: it.content, who: it.who, topics: it.topics,
                  importance: it.importance, secret: isPrivate,
                }),
                signal: AbortSignal.timeout(4000),
              })
              total += 1
            } catch { /* 单条失败不影响其它 */ }
          }
          internal.cursors = { ...(internal.cursors || {}), [chatKey]: fresh[fresh.length - 1].ts }
        }
        internal.lastExtractAt = Date.now()
        saveInternalState()
        if (total) log.info(`[自提取] 新增 ${total} 条记忆（${Object.keys(internal.cursors || {}).length} 个会话有游标）`)
        return { ok: true, added: total }
      } finally { extracting = false }
    }

    let extractTimer = null
    function internalTick() {
      try {
        // 每 30 分钟（可配）抽一次新记忆
        const every = Math.max(10, Math.min(240, Number(cfg.extractIntervalMin) || 30)) * 60000
        if (cfg.extractEnabled !== false && Date.now() - Number(internal.lastExtractAt || 0) >= every) {
          extractOnce().catch(() => {})
        }
        // 04:40 写人设（同一小时内只做一次）
        const now = new Date()
        const min = now.getHours() * 60 + now.getMinutes()
        const day = todayKey()
        if (cfg.internalizeEnabled !== false && internal.lastInternalizeDay !== day && min >= 4 * 60 + 40 && min <= 5 * 60 + 40) {
          internalizePersona().catch(() => {})
        }
      } catch { /* 忽略 */ }
    }
    extractTimer = setInterval(internalTick, 60 * 1000)
    extractTimer.unref?.()
    try { bot.onDispose?.(() => { if (extractTimer) clearInterval(extractTimer) }) } catch { /* 老内核 */ }

    // 暴露给控制台
    bot.shared.memoryExtract = extractOnce
    bot.shared.memoryInternalize = internalizePersona

    function healthTick() {
      try {
        const now = new Date()
        const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
        if (lastHealthDay === day) return
        const min = now.getHours() * 60 + now.getMinutes()
        if (min < HEALTH_AT_MIN || min > HEALTH_AT_MIN + 60) return     // 04:20 起的 1 小时窗口
        lastHealthDay = day
        runHealth().catch(() => {})
      } catch { /* tick 不该抛 */ }
    }
    healthTimer = setInterval(healthTick, 60 * 1000)
    healthTimer.unref?.()
    try { bot.onDispose?.(() => { if (healthTimer) clearInterval(healthTimer) }) } catch { /* 老内核 */ }

    // ── 入口 ②：工具 recall_memory ───────────────────────────
    bot.registerTool('recall_memory', {
      description:
        '翻你自己的长期记忆（星图式联想，不是关键词检索）。'
        + '输入一个话题/人名/事件，它会沿关联把相关记忆都找出来 —— 即使字面完全不同。\n'
        + '什么时候用：对方提到以前的事、你想确认某个人的近况、或者想接一句「我记得你…」的话。\n'
        + '**群聊里检索不到私聊来源的记忆**（私事不该在群里说）；私聊里可以。',
      parameters: {
        query: { type: 'string', required: true, description: '要找什么：一个词、一句话都行（例：「小洛 考试」「上次说的服务器」）' },
        k: { type: 'integer', description: `取几条（默认 ${5}，最多 10）` },
      },
      async execute(args = {}) {
        if (cfg.enabled === false) throw new Error('长期记忆已关闭')
        const query = String(args?.query || '').trim()
        if (!query) throw new Error('recall_memory 需要 query')
        const turn = bot.currentTurn?.()
        const chatKey = String(turn?.chatKey || '')
        const k = Math.max(1, Math.min(10, Number(args?.k) || kOf()))

        let res
        try {
          const r = await fetch(`${endpointOf()}/api/recall`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: query, chat: chatKey, k, depth: 3, includeSecret: secretAllowed(chatKey), bump: true }),
            signal: AbortSignal.timeout(Math.max(3000, timeoutOf() * 2)),
          })
          if (!r.ok) throw new Error(`记忆服务返回 ${r.status}`)
          res = await r.json()
        } catch (e) {
          throw new Error(`记忆服务不可用（${e?.message || e}）`)
        }
        const items = Array.isArray(res?.items) ? res.items : []
        if (!items.length) return { ok: true, remembered: 0, memories: [], hint: '记忆里没有相关的事' }
        const lines = items.map((x, i) => {
          const when = x.created_at ? new Date(Number(x.created_at) * 1000).toISOString().slice(0, 10) : ''
          const tag = x.secret && !secretAllowed(chatKey) ? '［私聊·勿外传］' : ''
          return `${i + 1}. ${tag}${x.content}${x.who ? `（${x.who}）` : ''}${when ? ` · ${when}` : ''}`
        })
        log.info(`[长期记忆] 自读「${query}」→ ${items.length} 条`)
        return {
          ok: true, remembered: items.length, memories: items.map((x) => ({
            content: x.content, who: x.who, topics: x.topics, score: x.score,
            secret: !!x.secret, created_at: x.created_at,
          })),
          text: lines.join('\n'),
          hint: items.some((x) => x.secret)
            ? '带［私聊·勿外传］的是私聊里的私事，别在群里说出来'
            : undefined,
        }
      },
    })
  },
}
