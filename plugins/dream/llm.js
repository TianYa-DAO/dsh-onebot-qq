/**
 * plugins/dream/llm.js — 写梦专用的一次性模型调用
 *
 * 为什么不走 `bot.dsh.runIsolatedTask`：DSH 的隔离会话会带上「QQ 线回话必须调工具」那套预设，
 * 而后台会话又不允许调 QQ 工具 → 模型经常「只思考不输出」，拿到空字符串（2026-11-13 实测两次全空）。
 * 写梦是一个纯文本生成任务，直连 provider 最稳：一次请求、不要工具、固定 reasoning 档位。
 *
 * 纪律：每天最多一次调用；失败不重试超过 1 次；不把 key 写进日志。
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_BASE = 'https://opencode.ai/zen/go'
const DEFAULT_MODEL = 'deepseek-v4.1-flash'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 找 API key：环境变量优先，其次 DSH 的凭据文件（只读那一行，不解析整个 YAML） */
export function resolveApiKey({ credentialsFile = '', env = process.env } = {}) {
  const fromEnv = String(env.OPENCODE_GO_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  const home = String(env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  const file = credentialsFile || path.join(home, '.credentials.yaml')
  try {
    const text = fs.readFileSync(file, 'utf8')
    const m = /OPENCODE_GO_API_KEY\s*:\s*["']?([A-Za-z0-9._\-]{16,})["']?/.exec(text)
    return m ? m[1] : ''
  } catch { return '' }
}

/**
 * 写一篇梦（纯文本）。
 * @param {object} o
 * @param {string} o.prompt   用户提示词
 * @param {string} [o.system] 系统提示词
 * @param {number} [o.maxTokens=6000]
 * @param {string} [o.baseURL]  provider base（默认 opencode zen）
 * @param {string} [o.model]
 * @param {string} [o.apiKey]
 * @param {typeof fetch} [o.fetchImpl] 测试注入
 * @returns {Promise<{ok:boolean, text:string, error?:string, ms:number}>}
 */
export async function dreamComplete({ prompt, system = '你是中文写作助手。严格按用户要求的格式输出纯文本，不要调用任何工具。', maxTokens = 6000, baseURL = DEFAULT_BASE, model = DEFAULT_MODEL, apiKey = '', fetchImpl = null, timeoutMs = 300000, env = process.env, credentialsFile = '' } = {}) {
  const t0 = Date.now()
  const key = apiKey || resolveApiKey({ credentialsFile, env })
  if (!key) return { ok: false, text: '', error: 'no-api-key', ms: 0 }
  const body = {
    model,
    max_tokens: Math.max(512, Math.min(32000, Number(maxTokens) || 6000)),
    reasoning_effort: 'high',          // 固定档位：不传时模型会把预算全烧在思考上，输出为空
    messages: [
      { role: 'system', content: String(system || '') },
      { role: 'user', content: String(prompt || '') },
    ],
  }
  const doFetch = fetchImpl || fetch
  const url = `${String(baseURL).replace(/\/+$/, '')}/v1/chat/completions`
  let lastErr = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          'user-agent': UA,
          accept: 'application/json',
          // ⚠️ 这个网关要求 session 头（缺了会 400 MissingSessionID）
          'x-session-id': randomUUID(),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue }
      const data = await res.json()
      const text = String(data?.choices?.[0]?.message?.content || '').trim()
      if (!text) { lastErr = `空输出(finish=${data?.choices?.[0]?.finish_reason || '?'})`; continue }
      return { ok: true, text, ms: Date.now() - t0 }
    } catch (e) {
      lastErr = e?.name === 'TimeoutError' ? `超时(${Math.round(timeoutMs / 1000)}s)` : String(e?.message || e)
    }
  }
  return { ok: false, text: '', error: lastErr || 'unknown', ms: Date.now() - t0 }
}

export const LLM_DEFAULTS = { DEFAULT_BASE, DEFAULT_MODEL }
