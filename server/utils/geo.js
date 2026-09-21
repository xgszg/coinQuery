import iconv from 'iconv-lite'
import { config } from '../config.js'
import { fetchBuffer } from './http.js'

/**
 * 基于客户端 IP 的归属地定位
 * ------------------------------------------------------------------
 * 用途：用户打开页面时自动选中所在省份。
 *
 * 设计要点：
 *  1. 多个数据源依次尝试，任一成功即返回，避免单点不可用
 *  2. 内网 / 本机 IP 无法定位，直接返回失败（不浪费请求）
 *  3. 任何异常都不抛出，只返回 { province: null }，保证不影响主流程
 * ------------------------------------------------------------------
 */

/** 判断是否为内网 / 保留地址，这类 IP 无法定位 */
export function isPrivateIp(ip) {
  if (!ip) return true
  const s = String(ip).replace(/^::ffff:/, '')

  if (s === '::1' || s === 'localhost') return true
  if (s.startsWith('127.')) return true
  if (s.startsWith('10.')) return true
  if (s.startsWith('192.168.')) return true
  if (s.startsWith('169.254.')) return true
  // 172.16.0.0 ~ 172.31.255.255
  const m = s.match(/^172\.(\d{1,3})\./)
  if (m) {
    const n = Number(m[1])
    if (n >= 16 && n <= 31) return true
  }
  return false
}

/** 从请求中解析客户端 IP（考虑代理转发） */
export function extractClientIp(req) {
  const xff = req.headers['x-forwarded-for']
  if (xff) {
    // 取第一个非内网地址
    const list = String(xff)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const pub = list.find((ip) => !isPrivateIp(ip))
    if (pub) return pub
    if (list.length) return list[0]
  }

  const real = req.headers['x-real-ip']
  if (real) return String(real).trim()

  const sock = req.socket?.remoteAddress || ''
  return String(sock).replace(/^::ffff:/, '')
}

/**
 * 数据源定义
 * 每个源负责把响应解析成 { province, city }（字段可能为 null）
 *
 * 选用标准：必须返回**中文**省市名，否则还要额外维护英文名映射
 */
const PROVIDERS = {
  /**
   * 太平洋电脑网（响应快、覆盖好，但短时间密集请求会返回 503 限流）
   * 响应：{ "ip":"1.2.3.4", "pro":"广东省", "proCode":"440000", "city":"深圳市", ... }
   * 注意：返回内容为 GBK 编码
   */
  pconline: {
    url: (ip) => `https://whois.pconline.com.cn/ipJson.jsp?json=true&ip=${encodeURIComponent(ip)}`,
    decode: 'gbk',
    parse(text) {
      const j = JSON.parse(text)
      if (!j || j.err) return null
      return { province: j.pro || null, city: j.city || null }
    }
  },

  /**
   * mir6（UTF-8，中文，作为 pconline 限流时的兜底）
   * 响应：{ "code":200, "data": { "province":"广东省", "city":"深圳市", ... } }
   */
  mir6: {
    url: (ip) => `https://api.mir6.com/api/ip?ip=${encodeURIComponent(ip)}&type=json`,
    decode: 'utf8',
    parse(text) {
      const j = JSON.parse(text)
      if (Number(j?.code) !== 200) return null
      const d = j?.data
      if (!d) return null
      return { province: d.province || null, city: d.city || null }
    }
  }
}

/**
 * 出站请求节流
 *
 * 数据源对密集请求敏感（实测连续请求会返回 503），
 * 这里保证相邻两次外部定位请求之间至少间隔 GEO_MIN_INTERVAL_MS。
 * 配合结果缓存，可以显著降低被限流的概率。
 */
let geoQueue = Promise.resolve()
let lastGeoRequestAt = 0
const MIN_INTERVAL_MS = 300

function throttled(task) {
  const run = async () => {
    const wait = MIN_INTERVAL_MS - (Date.now() - lastGeoRequestAt)
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastGeoRequestAt = Date.now()
    return task()
  }

  // 串行排队，避免并发冲击数据源
  const next = geoQueue.then(run, run)
  geoQueue = next.catch(() => {})
  return next
}

/**
 * 定位结果缓存：IP -> { result, expireAt }
 *
 * 第三方数据源对短时间内的密集请求会限流（实测连续请求会失败），
 * 而 IP 归属地短期内不会变化，因此缓存可以同时解决限流与响应速度两个问题。
 * 成功结果缓存较久，失败结果缓存较短，便于稍后重试。
 */
const geoCache = new Map()
const OK_TTL = 30 * 60 * 1000 // 成功：30 分钟
const FAIL_TTL = 60 * 1000 // 失败：1 分钟

/**
 * 按配置顺序尝试各数据源
 * @returns {Promise<{province: string|null, city: string|null, provider: string|null, ip: string}>}
 */
export async function locateByIp(ip) {
  const result = { province: null, city: null, provider: null, ip: ip || '' }

  if (!config.geo.enabled) return { ...result, reason: 'disabled' }
  if (isPrivateIp(ip)) return { ...result, reason: 'private-ip' }

  // 命中缓存
  const cached = geoCache.get(ip)
  if (cached && Date.now() < cached.expireAt) {
    return { ...cached.result, cached: true }
  }

  const names = config.geo.providers

  for (const name of names) {
    const p = PROVIDERS[name]
    if (!p) continue

    try {
      const buf = await throttled(() =>
        fetchBuffer(p.url(ip), {
          timeoutMs: config.geo.timeoutMs,
          retries: 0, // 定位失败无所谓，不重试以免拖慢页面
          headers: { Accept: 'application/json, text/javascript, */*; q=0.01' },
          label: `geo:${name}`
        })
      )

      const text = p.decode === 'gbk' ? iconv.decode(buf, 'gbk') : buf.toString('utf8')
      const parsed = p.parse(text)

      if (parsed?.province) {
        const ok = {
          province: parsed.province,
          city: parsed.city,
          provider: name,
          ip
        }
        geoCache.set(ip, { result: ok, expireAt: Date.now() + OK_TTL })
        return ok
      }
    } catch (err) {
      console.warn(`[geo] ${name} 定位失败：${err.message}`)
    }
  }

  const miss = { ...result, reason: 'not-found' }
  geoCache.set(ip, { result: miss, expireAt: Date.now() + FAIL_TTL })

  // 防止长期运行内存无限增长
  if (geoCache.size > 500) {
    const oldest = [...geoCache.entries()].sort((a, b) => a[1].expireAt - b[1].expireAt)[0]
    if (oldest) geoCache.delete(oldest[0])
  }

  return miss
}

export function clearGeoCache() {
  geoCache.clear()
}

export function geoCacheSize() {
  return geoCache.size
}

/** 支持的数据源名称 */
export function getProviders() {
  return Object.keys(PROVIDERS)
}
