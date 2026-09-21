import https from 'node:https'
import http from 'node:http'
import crypto from 'node:crypto'
import { URL } from 'node:url'

const LEGACY = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** 模拟浏览器跨域请求，检查是否返回 Access-Control-Allow-Origin */
function probe(label, urlStr, { method = 'GET', body = null, origin } = {}) {
  return new Promise((resolve) => {
    const t = new URL(urlStr)
    const isHttps = t.protocol === 'https:'
    const lib = isHttps ? https : http
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null

    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      // 关键：模拟来自我们自己站点的跨域请求
      Origin: origin || 'http://127.0.0.1:5173'
    }
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=UTF-8'
      headers['Content-Length'] = payload.length
    }

    const r = lib.request(
      {
        hostname: t.hostname,
        port: t.port || (isHttps ? 443 : 80),
        path: t.pathname + t.search,
        method,
        headers,
        timeout: 12000,
        ...(isHttps ? { secureOptions: LEGACY } : {})
      },
      (res) => {
        const acao = res.headers['access-control-allow-origin']
        const acac = res.headers['access-control-allow-credentials']
        const acam = res.headers['access-control-allow-methods']
        res.resume()
        resolve({ label, status: res.statusCode, acao, acac, acam })
      }
    )
    r.on('timeout', () => r.destroy(new Error('timeout')))
    r.on('error', (e) => resolve({ label, error: e.message }))
    if (payload) r.write(payload)
    r.end()
  })
}

const cases = [
  ['工行 币种参数文件', 'https://static.jnb.icbc.com.cn/ICBC/ICBCCOIN/coinParamData.js', {}],
  ['工行 预约数据缓存', 'https://static.jnb.icbc.com.cn/ICBC/ICBCCOIN/coinBookData_Cache.js', {}],
  ['中行 产品接口', 'https://cmcoins.boc.cn/ocas-web/query/product', { method: 'POST', body: {} }],
  [
    '中行 网点静态JSON',
    'https://cmcoins.boc.cn/ocas-web/BaseInfoForOcas/product.json?random=1&json=%7B%22method%22%3A%22%22%2C%22params%22%3A%22%22%7D',
    {}
  ],
  ['农行 期次接口', 'https://coin.abchina.com.cn/normandy-ht-web/issue/issues2', {}],
  ['农行 公示接口', 'https://coin.abchina.com.cn/normandy-ht-web/announcement/I205/201947', {}]
]

console.log('=== 跨域可行性检查（模拟浏览器从本地站点发起）===\n')

for (const [label, url, opts] of cases) {
  const r = await probe(label, url, opts)
  if (r.error) {
    console.log(`  ${label.padEnd(20)} 请求失败: ${r.error}`)
  } else {
    const cors = r.acao ? `允许跨域 (ACAO=${r.acao})` : '❌ 无 ACAO → 浏览器读取会被 CORS 拦截'
    console.log(`  ${label.padEnd(20)} HTTP ${r.status}  ${cors}`)
  }
}

console.log('\n=== 补充：带 Origin 的预检（OPTIONS）是否被支持 ===')
const r2 = await probe('中行 OPTIONS 预检', 'https://cmcoins.boc.cn/ocas-web/query/product', {
  method: 'OPTIONS',
  origin: 'http://127.0.0.1:5173'
})
console.log('  ', JSON.stringify(r2))
