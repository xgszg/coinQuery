import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { URL } from 'node:url'
import { config } from '../config.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 部分银行（如农行）的服务器仍在使用过时的 TLS 重协商机制，
 * Node 18+ 内置的 OpenSSL 3.x 默认拒绝连接，报错形如：
 *   SSL routines:final_renegotiate:unsafe legacy renegotiation disabled
 *
 * 开启 SSL_OP_LEGACY_SERVER_CONNECT 即可兼容这些老旧服务端。
 * 该常量在 Node 的 tls.constants 上不可见，需从 crypto.constants 获取。
 */
const LEGACY_SERVER_CONNECT = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT

/**
 * 基于 node:http(s) 的底层请求，便于精细控制 TLS 参数
 * （原生 fetch 不支持 secureOptions）
 *
 * @param {string} urlStr
 * @param {object} opts
 * @param {object} opts.headers
 * @param {number} opts.timeoutMs
 * @param {'GET'|'POST'} [opts.method]
 * @param {Buffer|string} [opts.body] 请求体（POST 时使用）
 */
function rawRequest(urlStr, { headers = {}, timeoutMs, method = 'GET', body = null }) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(urlStr)
    } catch {
      return reject(new Error(`无效的 URL：${urlStr}`))
    }

    const isHttps = target.protocol === 'https:'
    const lib = isHttps ? https : http
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')

    const finalHeaders = { ...headers }
    if (payload) finalHeaders['Content-Length'] = payload.length

    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers: finalHeaders,
        timeout: timeoutMs,
        // 兼容老旧 TLS 服务端
        ...(isHttps ? { secureOptions: LEGACY_SERVER_CONNECT } : {})
      },
      (res) => {
        // 处理重定向（POST 转 GET，符合浏览器行为）
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume()
          const next = new URL(res.headers.location, urlStr).toString()
          const useGet = res.statusCode === 303 || (res.statusCode === 301 && method === 'POST')
          return resolve(
            rawRequest(next, {
              headers,
              timeoutMs,
              method: useGet ? 'GET' : method,
              body: useGet ? null : body
            })
          )
        }

        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            statusText: res.statusMessage || '',
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        )
        res.on('error', reject)
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时（${timeoutMs}ms）`))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/**
 * 带超时与指数退避重试的抓取函数
 * 返回 Buffer，交由调用方按目标编码解码
 */
export async function fetchBuffer(url, options = {}) {
  const {
    headers = {},
    timeoutMs = config.http.timeoutMs,
    retries = config.http.retries,
    label = url
  } = options

  let lastError = null

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await rawRequest(url, {
        timeoutMs,
        headers: {
          'User-Agent': config.http.userAgent,
          Accept: '*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          ...headers
        }
      })

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`)
      }

      return res.body
    } catch (err) {
      lastError = err
      const isLast = attempt === retries
      if (!isLast) {
        // 指数退避：300ms, 900ms, 2700ms...
        const backoff = 300 * Math.pow(3, attempt)
        console.warn(
          `[http] ${label} 第 ${attempt + 1} 次失败（${err.message}），${backoff}ms 后重试`
        )
        await sleep(backoff)
      }
    }
  }

  throw new Error(`请求失败：${label} - ${lastError?.message || '未知错误'}`)
}

/**
 * POST JSON 并解析响应的抓取函数（带超时与指数退避重试）
 *
 * 部分站点（如中行）的接口只接受 POST + JSON body，
 * 且会校验 Origin / Referer 等头，否则直接返回 403。
 *
 * @returns {Promise<any>} 解析后的 JSON 对象
 */
export async function fetchJson(url, bodyObj, options = {}) {
  const {
    headers = {},
    timeoutMs = config.http.timeoutMs,
    retries = config.http.retries,
    label = url
  } = options

  const payload = JSON.stringify(bodyObj ?? {})
  let lastError = null

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await rawRequest(url, {
        method: 'POST',
        body: payload,
        timeoutMs,
        headers: {
          'User-Agent': config.http.userAgent,
          'Content-Type': 'application/json; charset=UTF-8',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          'Accept-Encoding': 'identity',
          ...headers
        }
      })

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`)
      }

      const text = res.body.toString('utf8')
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`响应不是合法 JSON：${text.slice(0, 120)}`)
      }
    } catch (err) {
      lastError = err
      if (attempt !== retries) {
        const backoff = 300 * Math.pow(3, attempt)
        console.warn(
          `[http] ${label} 第 ${attempt + 1} 次失败（${err.message}），${backoff}ms 后重试`
        )
        await sleep(backoff)
      }
    }
  }

  throw new Error(`请求失败：${label} - ${lastError?.message || '未知错误'}`)
}

/**
 * 带单飞（single-flight）合并的缓存容器。
 * 同一 key 在 TTL 内直接复用；并发请求同一 key 时只发起一次上游请求。
 */
export function createCache({ ttlMs, staleTtlMs, loader }) {
  let entry = null // { value, expireAt, staleUntil }
  let inflight = null

  return {
    async get(force = false) {
      const now = Date.now()

      if (!force && entry && now < entry.expireAt) {
        return { value: entry.value, cached: true, stale: false }
      }

      // 已有请求在飞行中，直接复用，避免击穿
      if (inflight) return inflight

      inflight = (async () => {
        try {
          const value = await loader()
          entry = {
            value,
            expireAt: Date.now() + ttlMs,
            staleUntil: Date.now() + staleTtlMs
          }
          return { value, cached: false, stale: false }
        } catch (err) {
          // 上游失败时，若还有未过期的陈旧数据，降级返回
          if (entry && Date.now() < entry.staleUntil) {
            console.warn(`[cache] 上游失败，使用陈旧数据兜底：${err.message}`)
            return { value: entry.value, cached: true, stale: true, error: err.message }
          }
          throw err
        } finally {
          inflight = null
        }
      })()

      return inflight
    },

    peek() {
      return entry?.value ?? null
    },

    clear() {
      entry = null
      inflight = null
    },

    stats() {
      return {
        hasData: !!entry,
        expireAt: entry?.expireAt ?? null,
        staleUntil: entry?.staleUntil ?? null
      }
    }
  }
}
