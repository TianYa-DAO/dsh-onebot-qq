/**
 * plugins/gate-wake/quarantine.js — 屏蔽群的语料隔离（2026-11-19）
 *
 * 为什么需要它：光把群加进 `ignoreGroups` 只能拦住**新消息**；之前已经归档进
 * `logs/qq_chat/group_<群号>.jsonl` 的旧消息还会被「梦的素材收集」「自提取」「每日统计」读到，
 * 等于那个群还在继续影响她（AI 群尤其污染语料）。所以要把它搬出扫描目录。
 *
 * 规则：
 *   · 屏蔽 → 搬走 `logs/qq_chat/group_X.jsonl` 和 `qq-memory/X.md`
 *   · 解除屏蔽 → 搬回来（前提是目标位置没有同名文件，绝不覆盖）
 *   · **只搬不删**；目标已存在时加时间戳后缀，避免丢数据
 */
import fs from 'node:fs'
import path from 'node:path'

const QUARANTINE_STATE = 'state/quarantine.json'

const pathsOf = (dataDir, gid) => ({
  archiveFrom: path.join(dataDir, 'logs', 'qq_chat', `group_${gid}.jsonl`),
  archiveTo: path.join(dataDir, 'logs', 'qq_chat_blocked', `group_${gid}.jsonl`),
  memoryFrom: path.join(dataDir, 'qq-memory', `${gid}.md`),
  memoryTo: path.join(dataDir, 'qq-memory', '_blocked', `${gid}.md`),
})

function moveSafe(from, to, { overwriteAsBackup = true } = {}) {
  if (!fs.existsSync(from)) return { moved: false, reason: 'missing' }
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    if (fs.existsSync(to) && overwriteAsBackup) {
      const alt = `${to}.${Date.now()}`
      fs.renameSync(from, alt)
      return { moved: true, to: alt, note: 'target-existed' }
    }
    fs.renameSync(from, to)
    return { moved: true, to }
  } catch (e) {
    return { moved: false, reason: e.message }
  }
}

/** 把一个群的两份文件搬进隔离目录 */
export function quarantineGroup({ dataDir, gid } = {}) {
  const g = String(gid || '').trim()
  if (!/^\d{4,14}$/.test(g)) return { ok: false, reason: 'bad-gid' }
  const p = pathsOf(dataDir, g)
  const a = moveSafe(p.archiveFrom, p.archiveTo)
  const m = moveSafe(p.memoryFrom, p.memoryTo)
  return {
    ok: a.moved || m.moved,
    gid: g,
    archive: a.moved ? 'moved' : 'none',
    memory: m.moved ? 'moved' : 'none',
  }
}

/** 解除屏蔽时把文件搬回来（目标已存在就不动，避免覆盖手工恢复的版本） */
export function restoreGroup({ dataDir, gid } = {}) {
  const g = String(gid || '').trim()
  if (!/^\d{4,14}$/.test(g)) return { ok: false, reason: 'bad-gid' }
  const p = pathsOf(dataDir, g)
  const a = moveSafe(p.archiveTo, p.archiveFrom, { overwriteAsBackup: false })
  const m = moveSafe(p.memoryTo, p.memoryFrom, { overwriteAsBackup: false })
  return {
    ok: a.moved || m.moved,
    gid: g,
    archive: a.moved ? 'restored' : 'none',
    memory: m.moved ? 'restored' : 'none',
  }
}

/**
 * 对账：让磁盘状态跟上屏蔽列表（幂等，可反复调用）。
 * @returns {{quarantined: string[], restored: string[], errors: string[]}}
 */
export function reconcileQuarantine({ dataDir, ignoredGroups = [] } = {}) {
  const out = { quarantined: [], restored: [], errors: [] }
  const list = (Array.isArray(ignoredGroups) ? ignoredGroups : String(ignoredGroups || '').split(/[,，\s]+/))
    .map((x) => String(x).trim()).filter((x) => /^\d{4,14}$/.test(x))
  const stateFile = path.join(dataDir, QUARANTINE_STATE)
  let state = { gids: [] }
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) } } catch { /* 首次 */ }
  const known = new Set((state.gids || []).map(String))
  const want = new Set(list)

  for (const gid of want) {
    if (known.has(gid)) continue
    const r = quarantineGroup({ dataDir, gid })
    if (r.ok) out.quarantined.push(gid)
    else if (r.reason === 'bad-gid') out.errors.push(`${gid}: bad-gid`)
    known.add(gid)
  }
  for (const gid of [...known]) {
    if (want.has(gid)) continue
    const r = restoreGroup({ dataDir, gid })
    if (r.ok) out.restored.push(gid)
    known.delete(gid)
  }
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(stateFile, JSON.stringify({ gids: [...known], updatedAt: Date.now() }, null, 1), { mode: 0o600 })
  } catch (e) { out.errors.push(`state: ${e.message}`) }
  return out
}

export { pathsOf }
