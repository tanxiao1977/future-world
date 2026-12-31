/**
 * HTTP 封装：超时、指数退避重试、GitHub 限流提示。
 * 只依赖 Node 内置 fetch（Node >= 18；本机 v24）。
 */

export const USER_AGENT = 'ai-agent-radar/0.1 (+local research script; contact: workspace owner)'

export class HttpError extends Error {
  constructor(message, { status, url, body } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.url = url
    this.body = body
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 带重试的 GET。
 * @param {string} url
 * @param {{headers?: Record<string,string>, timeoutMs?: number, retries?: number,
 *          backoffMs?: number, accept?: string}} [opts]
 * @returns {Promise<Response>} 已确认 res.ok 的 Response
 */
export async function fetchWithRetry(url, opts = {}) {
  const {
    headers = {},
    timeoutMs = 25_000,
    retries = 3,
    backoffMs = 800,
    accept = '*/*',
    method = 'GET',
    body,
  } = opts

  let lastErr
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        // method / body 必须显式转发：早先这里只传了 headers/signal/redirect，
        // 导致 postJson 实际发出的是 GET（掘金 API 因此返回 err_no=2）。
        method,
        body,
        headers: { 'user-agent': USER_AGENT, accept, ...headers },
        signal: ac.signal,
        redirect: 'follow',
      })
      clearTimeout(timer)

      if (res.ok) return res

      if (!RETRYABLE_STATUS.has(res.status)) {
        const body = await res.text().catch(() => '')
        throw new HttpError(`HTTP ${res.status} ${res.statusText}`, {
          status: res.status,
          url,
          body: body.slice(0, 300),
        })
      }

      // 限流：优先遵循 Retry-After
      const retryAfter = Number(res.headers.get('retry-after'))
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 60_000)
        : backoffMs * 2 ** attempt
      lastErr = new HttpError(`HTTP ${res.status} ${res.statusText}（将重试）`, {
        status: res.status,
        url,
      })
      if (attempt < retries) await sleep(waitMs)
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof HttpError && err.status && !RETRYABLE_STATUS.has(err.status)) throw err
      lastErr = err
      if (attempt < retries) await sleep(backoffMs * 2 ** attempt)
    }
  }
  throw lastErr instanceof HttpError
    ? lastErr
    : new HttpError(`请求失败：${lastErr?.message ?? lastErr}`, { url })
}

/** POST JSON（掘金等内容 API 用 POST 而非 GET）。 */
export async function postJson(url, body, opts = {}) {
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    body: JSON.stringify(body),
    ...opts,
  })
  try {
    return await res.json()
  } catch (err) {
    throw new HttpError(`响应不是合法 JSON：${err.message}`, { url })
  }
}

export async function fetchJson(url, opts = {}) {
  const res = await fetchWithRetry(url, { accept: 'application/json', ...opts })
  try {
    return await res.json()
  } catch (err) {
    throw new HttpError(`响应不是合法 JSON：${err.message}`, { url })
  }
}

export async function fetchText(url, opts = {}) {
  const res = await fetchWithRetry(url, opts)
  return res.text()
}

/**
 * 检查 URL 是否可达（用于报告死链校验）。
 *
 * 实测背景：本机链路有明显抖动——同一个 github.com 链接可能连续两次连接失败、
 * 第三次成功。因此不能把"连接失败"当成死链，否则会误删有效条目。
 * 返回 kind 明确区分四种情况：
 *   ok          2xx/3xx，确认可达
 *   dead        404/410，链接确实失效（**唯一应当据此丢弃条目**的情况）
 *   blocked     401/403/429，站点拒绝脚本访问；浏览器通常可打开，不算死链
 *   inconclusive 连接失败/超时，无法判定（不算死链）
 */
export async function probeUrl(url, { timeoutMs = 15_000, retries = 3 } = {}) {
  try {
    const res = await fetchWithRetry(url, { timeoutMs, retries })
    return { ok: true, kind: 'ok', status: res.status }
  } catch (err) {
    const status = err.status ?? 0
    if (status === 404 || status === 410) return { ok: false, kind: 'dead', status, error: err.message }
    if (status === 401 || status === 403 || status === 429) {
      return { ok: false, kind: 'blocked', status, error: err.message }
    }
    return { ok: false, kind: 'inconclusive', status, error: err.message }
  }
}
