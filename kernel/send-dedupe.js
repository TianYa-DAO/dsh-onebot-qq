// 同轮工具发送去重；内核自动拆条不经过此入口。无跨会话/跨轮状态。
//
// 本地移植说明（移植自上游 YUsaltyfish/dsh-onebot-qq）：
// 上游版本还处理「一批拆条消息」：deliver 返回 `split` 标记时，把整批结果锁进
// batches，同轮后续工具正文一律不再发。本地 deliver 的返回值是
//   { target, text, ats, replyTo, mode, messageId, hits, wire, turnCtx }
// （见 kernel/state-pipeline.js 的 createDeliver），**没有 split / parts / status**，
// 我们拿不到拆条标记，所以 batches / batchLocked 分支整体删掉，不凭空判断一个
// 不存在的字段。将来本地 deliver 真返回拆条标记时，再按上游逻辑补回。
const MIN_CHARS = 8
const normalize = (text) => String(text ?? '').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim()
// 只按完整句边界比较，不匹配句中子串，也不做语义相似度判断。
const sentences = (text) => (text.match(/[^。！？!?；;]+[。！？!?；;]+[”’"']*|[^。！？!?；;]+$/g) || []).map(normalize)

export function createTurnSendDedupe() {
  const states = new WeakMap()
  const stateOf = (turn) => {
    if (!states.has(turn)) states.set(turn, { records: [], queue: Promise.resolve() })
    return states.get(turn)
  }
  return {
    async send(turn, target, text, deliver) {
      const key = normalize(text)
      if (!turn) return deliver()
      const state = stateOf(turn)
      // 在任何 await 之前占住队列；失败不会把后续调用的队列变成 rejected。
      const result = state.queue.then(async () => {
        if (key.length < MIN_CHARS) return deliver()
        const records = state.records.filter((r) => r.target === target)
        const parts = sentences(key)
        const exact = records.find((r) => r.key === key)
        const covered = parts.length > 0 && parts.every((part) => part.length >= MIN_CHARS
          && records.some((r) => r.parts.includes(part)))
        if (exact || covered) {
          const previous = exact || records.find((r) => r.parts.includes(parts[0]))
          return { duplicate: true, target, messageId: previous.messageId }
        }
        const sent = await deliver()
        // blocked/失败降级没有实际消息 id，不记为已发：
        // 本地 deliver 发送失败会直接 throw（走不到这里）；成功时 messageId 也可能为
        // null（OneBot 回 ok 但没带 message_id）或 0，所以和上游一样用 Number 判断挡掉。
        if (Number.isFinite(Number(sent.messageId)) && Number(sent.messageId) !== 0) {
          state.records.push({ target, key, parts, messageId: sent.messageId })
        }
        return sent
      })
      state.queue = result.then(() => {}, () => {})
      return result
    },
    forget(turn, messageId) {
      if (!turn || !states.has(turn)) return
      const state = states.get(turn)
      state.records = state.records.filter((r) => Number(r.messageId) !== Number(messageId))
    },
  }
}
