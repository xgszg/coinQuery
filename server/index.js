import express from 'express'
import path from 'node:path'
import { exec } from 'node:child_process'
import { config } from './config.js'
import { getEnabledBanks, listAllCoins, queryAllBanks, getAdapter } from './adapters/index.js'
import { extractClientIp, locateByIp, clearGeoCache } from './utils/geo.js'

const app = express()

app.use(express.json({ limit: '256kb' }))

/**
 * CORS：默认允许全部来源（方便本地开发）。
 * 生产环境请在 .env 中设置 CORS_ORIGINS=https://your-domain.com
 */
app.use((req, res, next) => {
  const allowAll = config.cors.origins.includes('*')
  const origin = req.headers.origin || ''

  if (allowAll) {
    res.setHeader('Access-Control-Allow-Origin', '*')
  } else if (config.cors.origins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization')

  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

/**
 * 生产模式（后端直接托管 dist）下，前端请求前缀为 /coin-api。
 * 这里与开发环境 Vite 代理保持一致：去掉前缀后交给下面的 /api 路由处理。
 */
app.use((req, res, next) => {
  if (req.url === '/coin-api') {
    req.url = '/'
  } else if (req.url.startsWith('/coin-api/')) {
    req.url = req.url.slice('/coin-api'.length)
  }
  next()
})

/** 统一响应封装 */
function ok(res, data, extra = {}) {
  res.json({ code: 0, message: 'success', queryTime: new Date().toISOString(), data, ...extra })
}

function fail(res, err, status = 500) {
  const message = err instanceof Error ? err.message : String(err)
  console.error('[api] 异常：', message)
  res.status(status).json({ code: status, message, queryTime: new Date().toISOString(), data: null })
}

// ---------------------------------------------------------------- 基础接口

/** 服务健康检查 */
app.get('/api/health', (req, res) => {
  ok(res, {
    status: 'up',
    uptimeSeconds: Math.round(process.uptime()),
    serverTime: new Date().toISOString(),
    cache: config.cache,
    banks: getEnabledBanks()
  })
})

/** 支持的银行列表（前端据此渲染多选项） */
app.get('/api/banks', (req, res) => {
  ok(res, getEnabledBanks())
})

/** 可查询的币种列表，按银行分组 */
app.get('/api/coins', async (req, res) => {
  try {
    ok(res, await listAllCoins())
  } catch (err) {
    fail(res, err)
  }
})

/**
 * 根据客户端 IP 推断所在省份，供前端自动选中省份使用。
 *
 * 定位失败（内网 IP、数据源不可用等）时返回 province: null，
 * 前端据此保持不选中，不会影响正常使用。
 */
app.get('/api/geo/province', async (req, res) => {
  try {
    // 本地开发时客户端 IP 是 127.0.0.1，无法定位；
    // 支持通过 ?ip= 指定一个公网 IP 便于调试（仅返回省市，无隐私数据）
    const override = String(req.query.ip || '').trim()
    const ip = override || extractClientIp(req)
    const result = await locateByIp(ip)

    // 不把完整 IP 回传给前端，仅用于定位
    ok(res, {
      province: result.province,
      city: result.city,
      located: !!result.province,
      reason: result.reason || (result.province ? 'ok' : 'unknown'),
      provider: result.provider
    })
  } catch (err) {
    // 定位属于增强功能，失败也不应报错
    console.warn('[geo] 定位异常：', err?.message)
    ok(res, { province: null, city: null, located: false, reason: 'error' })
  }
})

// ---------------------------------------------------------------- 业务接口

/** 手动清理缓存，强制下次请求回源 */
app.post('/api/cache/clear', (req, res) => {
  let cleared = 0
  for (const bank of getEnabledBanks()) {
    const adapter = getAdapter(bank.code)
    if (adapter?.clearCache) {
      adapter.clearCache()
      cleared++
    }
  }
  // 一并清理 IP 定位缓存
  clearGeoCache()
  ok(res, { cleared })
})

/** 各银行缓存状态 */
app.get('/api/cache/status', (req, res) => {
  const out = {}
  for (const bank of getEnabledBanks()) {
    const adapter = getAdapter(bank.code)
    out[bank.code] = adapter?.cacheStatus ? adapter.cacheStatus() : null
  }
  ok(res, out)
})

/**
 * 库存查询（GET，便于浏览器直接调试）
 * query: banks=ICBC,ABC  coins=ZODIAC_HORSE  province=四川省  city=成都市
 *        includeExhausted=0  force=0
 */
app.get('/api/coin/stock', async (req, res) => {
  try {
    const params = normalizeQueryParams(req.query)
    const result = await queryAllBanks(params)
    ok(res, result, { count: result.results.length })
  } catch (err) {
    fail(res, err)
  }
})

/**
 * 库存查询（POST，前端轮询使用，支持数组参数）
 * body: { banks: [], coins: [], province: '', city: '', includeExhausted: false, force: false }
 */
app.post('/api/coin/stock', async (req, res) => {
  try {
    const params = normalizeQueryParams(req.body || {})
    const result = await queryAllBanks(params)
    ok(res, result, { count: result.results.length })
  } catch (err) {
    fail(res, err)
  }
})

/** 把 GET query / POST body 归一为适配器参数 */
function normalizeQueryParams(input) {
  const toArray = (v) => {
    if (Array.isArray(v)) return v.filter(Boolean).map(String)
    if (v === undefined || v === null || v === '') return []
    return String(v)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }

  const toBool = (v) => v === true || v === 'true' || v === '1' || v === 1

  return {
    banks: toArray(input.banks || input.bankCodes || input.bank),
    coins: toArray(input.coins || input.coinCodes || input.coin),
    province: String(input.province || input.provinceName || '').trim(),
    city: String(input.city || input.cityName || '').trim(),
    includeExhausted: toBool(input.includeExhausted),
    force: toBool(input.force)
  }
}

// ---------------------------------------------------------------- 静态托管

if (config.server.serveStatic) {
  app.use(express.static(config.server.staticDir))
  // SPA 兜底：非 /api 前缀的路径一律交给 index.html
  app.get(/^(?!\/api).*/, (req, res) => {
    res.sendFile(path.join(config.server.staticDir, 'index.html'))
  })
}

// ---------------------------------------------------------------- 兜底与启动

app.use((req, res) => {
  res.status(404).json({ code: 404, message: `接口不存在：${req.method} ${req.originalUrl}`, data: null })
})

app.use((err, req, res, next) => {
  fail(res, err)
})

const { port, host } = config.server
app.listen(port, host, () => {
  const banks = getEnabledBanks()
    .map((b) => `${b.code}${b.implemented ? '' : '(未接入)'}`)
    .join(', ')
  console.log(`纪念币查询服务已启动: http://${host}:${port}`)
  console.log(`  缓存 TTL: ${config.cache.ttlMs}ms`)
  console.log(`  银行数据源: ${banks}`)

  // 独立 exe 模式下自动打开浏览器（可通过 OPEN_BROWSER=false 关闭）
  if (String(process.env.OPEN_BROWSER || '').toLowerCase() === 'true') {
    const openUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`
    // Windows 下用 start 打开默认浏览器；cmd 内置命令需经 cmd /c
    exec(`cmd /c start "" "${openUrl}"`, () => {})
  }
})
