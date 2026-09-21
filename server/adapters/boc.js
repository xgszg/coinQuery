import { config } from '../config.js'
import { fetchJson, createCache } from '../utils/http.js'

const BANK_CONFIG = config.banks.BOC

/**
 * ==================================================================
 *  中国银行 纪念币预约公示数据适配器
 * ==================================================================
 *  页面：https://cmcoins.boc.cn/BOC15_CoinSeller/welcome.html
 *  接口基址：页面 JS 中 var urlPrefix = host + '/ocas-web/'
 *
 *  接口（POST + JSON body）：
 *
 *   1. POST /ocas-web/query/product
 *      body: {}
 *      → { result: { list: [{ productId, productName, maxNum, startDate, endDate,
 *                             pubStartDate, pubEndDate, parValue, proNum, dateTime,
 *                             provinceList: [{ orgL1branchID, bankStartTime }] }] },
 *          code: '00', message: '响应成功' }
 *
 *   2. POST /ocas-web/query/pubInfo
 *      body: { productId, queryType: '0' }
 *      → 各省汇总，pubInfoDetail[] 每项含 sectionSeg（省份名）
 *
 *      body: { productId, queryType: '1', province: '河北省' }
 *      → 该省网点明细，pubInfoDetail[] 每项含 bankName / address / bankmobile
 *
 *  公示数据字段（来自页面模板 informationQuery.ejs 的表头绑定）：
 *      allNum        总分配数量
 *      onlineNum     线上已预约数量
 *      onlineUnNum   线上剩余数量   ← 核心字段（剩余数量）
 *      outlineNum    线下已预约数量
 *      outlineUnNum  线下剩余数量
 *      selledNum     已兑换数量
 *
 *  汇总字段（result 层）：
 *      allSum / onlineSum / onlineUnSum / outlineSum / outlineUnSum / selledSum
 *      section       机构名（总行 或 省份名）
 *      ctrDate       数据更新时间
 *
 *  重要注意事项：
 *   ① 该站点有 WAF，请求必须带 Origin / Referer / bfw-ctrl 等头，
 *      否则直接返回 403 Forbidden。
 *   ② province 参数必须传**中文省份名**（传编码会返回空明细）。
 *   ③ 省份名与页面 area.json 保持一致，故直接用前端传来的省份名即可。
 * ==================================================================
 */

const { apiBase, origin, referer, extraHeaders } = BANK_CONFIG

/** 公共请求头（WAF 校验所需） */
const baseHeaders = {
  Origin: origin,
  Referer: referer,
  ...extraHeaders
}

/** 成功后端的 code */
const SUCCESS_CODE = '00'

/** 数值安全转换（接口用字符串存数字） */
function num(v) {
  const n = Number.parseFloat(v)
  return Number.isFinite(n) ? n : 0
}

/** 统一 POST 调用，并校验业务 code */
async function callApi(path, body, label) {
  const json = await fetchJson(`${apiBase}${path}`, body, {
    headers: baseHeaders,
    label: label || `BOC ${path}`
  })

  const code = String(json?.code ?? '')
  if (code && code !== SUCCESS_CODE) {
    throw new Error(json?.message || `接口返回异常（code=${code}）`)
  }
  return json?.result ?? null
}

// ------------------------------------------------------------------ 缓存

/** 产品列表缓存（变动频率低，TTL 长一些） */
const catalogCache = createCache({
  ttlMs: Math.max(config.cache.ttlMs, 60000),
  staleTtlMs: config.cache.staleTtlMs,
  loader: async () => {
    const result = await callApi('/query/product', {}, 'BOC products')
    const list = Array.isArray(result?.list) ? result.list : []

    const products = list.map((p) => ({
      productId: String(p.productId ?? ''),
      name: String(p.productName || p.briefName || ''),
      unit: '枚',
      maxNum: num(p.maxNum),
      parValue: String(p.parValue ?? ''),
      startDate: String(p.startDate ?? ''),
      endDate: String(p.endDate ?? ''),
      startTime: String(p.startTime ?? ''),
      endTime: String(p.endTime ?? ''),
      pubStartDate: String(p.pubStartDate ?? ''),
      pubEndDate: String(p.pubEndDate ?? ''),
      proNum: String(p.proNum ?? ''),
      dataTime: String(p.dateTime ?? ''),
      // 承办省份编码列表
      provinceCodes: (p.provinceList || []).map((x) => String(x.orgL1branchID ?? ''))
    }))

    return { products, fetchedAt: new Date().toISOString() }
  }
})

/** 公示数据缓存：key = `${productId}|${queryType}|${province}` */
const pubInfoCache = new Map()

function readPubCache(key) {
  const e = pubInfoCache.get(key)
  if (!e) return null
  if (Date.now() > e.expireAt) {
    pubInfoCache.delete(key)
    return null
  }
  return e.value
}

function writePubCache(key, value) {
  pubInfoCache.set(key, {
    value,
    expireAt: Date.now() + Math.max(config.cache.ttlMs, 5000)
  })
  if (pubInfoCache.size > 80) {
    const oldest = [...pubInfoCache.entries()].sort((a, b) => a[1].expireAt - b[1].expireAt)[0]
    if (oldest) pubInfoCache.delete(oldest[0])
  }
}

/**
 * 取公示数据（带缓存）
 * @param {number} queryType 0=各省汇总，1=某省网点明细
 * @param {string} province  省级中文名（queryType=1 时必填）
 */
async function getPubInfo(productId, queryType, province = '', force = false) {
  const key = `${productId}|${queryType}|${province}`
  if (!force) {
    const hit = readPubCache(key)
    if (hit) return { data: hit, cached: true }
  }

  const body = { productId, queryType: String(queryType) }
  if (province) body.province = province

  const result = await callApi('/query/pubInfo', body, `BOC pubInfo ${queryType} ${province}`)
  const value = result ?? { pubInfoDetail: [] }

  writePubCache(key, value)
  return { data: value, cached: false }
}

// ------------------------------------------------------------------ 对外接口

/**
 * 列出可查询的币种
 * 顺带取一次全国汇总，得到线上剩余总量，便于前端判断是否还有货
 */
export async function listCoins() {
  const { value, cached, stale } = await catalogCache.get()
  const { products, fetchedAt } = value

  const coins = []

  for (const p of products) {
    let totalRemaining = null
    let dataUpdateTime = p.dataTime

    try {
      const { data } = await getPubInfo(p.productId, 0)
      totalRemaining = num(data.onlineUnSum)
      if (data.ctrDate) dataUpdateTime = String(data.ctrDate)
    } catch (err) {
      console.warn(`[boc] 获取 ${p.productId} 全国剩余量失败：${err.message}`)
    }

    coins.push({
      code: `BOC_${p.productId}`,
      name: p.name,
      unit: p.unit,
      productId: p.productId,
      proNum: p.proNum,
      limitPerPerson: p.maxNum || null,
      appBgnTime: p.startDate ? `${p.startDate} ${p.startTime}` : '',
      appEndTime: p.endDate ? `${p.endDate} ${p.endTime}` : '',
      pubBgnTime: p.pubStartDate,
      pubEndTime: p.pubEndDate,
      totalRemaining,
      dataUpdateTime
    })
  }

  return { coins, fetchedAt, cached, stale }
}

/**
 * 查询库存
 *
 * @param {object} params
 * @param {string[]} params.coins    币种编码（BOC_{productId}），空表示全部产品
 * @param {string}   params.province 省份中文名（如「河北省」），空表示各省汇总
 * @param {string}   params.city     城市名（如「石家庄市」），空表示全省
 * @param {boolean}  params.includeExhausted 是否包含剩余为 0 的网点
 * @param {boolean}  params.force    强制刷新
 */
export async function queryStock(params = {}) {
  const { coins = [], province = '', city = '', includeExhausted = false, force = false } = params

  const catalogRes = await catalogCache.get(force)
  const { products, fetchedAt } = catalogRes.value

  if (!products.length) {
    return {
      results: [],
      totalRemaining: 0,
      branchCount: 0,
      fetchedAt,
      cached: catalogRes.cached,
      stale: catalogRes.stale,
      message: '中行当前没有可查询的发行产品'
    }
  }

  // 选定产品
  const targets = products.filter((p) => {
    if (!coins.length) return true
    return coins.includes(`BOC_${p.productId}`) || coins.includes(p.productId)
  })

  if (!targets.length) {
    const available = products.map((p) => `${p.name}(BOC_${p.productId})`).join('、')
    return {
      results: [],
      totalRemaining: 0,
      branchCount: 0,
      fetchedAt,
      cached: catalogRes.cached,
      stale: catalogRes.stale,
      message: `未匹配到所选币种，当前可查品种：${available || '无'}`
    }
  }

  const provinceKey = String(province).trim()
  const cityKey = String(city).trim()

  const results = []
  let anyCached = false
  let dataUpdateTime = ''

  for (const product of targets) {
    const code = `BOC_${product.productId}`

    // 第一步：先取各省汇总（queryType=0）。
    // 它既用于「未指定省份」时判断哪些省还有额度，也用于确定省份清单。
    let summary
    try {
      const res = await getPubInfo(product.productId, 0, '', force)
      summary = res.data
      if (res.cached) anyCached = true
      if (summary.ctrDate) dataUpdateTime = String(summary.ctrDate)
    } catch (err) {
      console.warn(`[boc] 查询 ${code} 省份汇总失败：${err.message}`)
      continue
    }

    const provinceList = Array.isArray(summary?.pubInfoDetail) ? summary.pubInfoDetail : []
    if (!provinceList.length) continue

    /**
     * 确定要取明细的省份：
     *  - 指定了省份 → 只取该省
     *  - 未指定省份 → 遍历所有省份，但线上额度为 0 的省份整枝跳过
     *    （与农行同样的剪枝思路：额度为 0 说明该省已无货，无需再查明细）
     */
    const targets2 = provinceKey
      ? provinceList.filter((p) => String(p.sectionSeg || '').trim() === provinceKey)
      : provinceList.filter((p) => includeExhausted || num(p.onlineUnNum) > 0)

    // 指定省份但汇总里没有（不在承办范围）→ 跳过
    if (provinceKey && !targets2.length) continue

    const provinceNames = targets2.map((p) => String(p.sectionSeg || '').trim()).filter(Boolean)

    if (!provinceNames.length) {
      // 没有任何省份需要取明细（全部已约满且不展示 0 值）
      continue
    }

    for (const pName of provinceNames) {
      let detail
      try {
        const res = await getPubInfo(product.productId, 1, pName, force)
        detail = res.data
        if (res.cached) anyCached = true
        if (detail.ctrDate) dataUpdateTime = String(detail.ctrDate)
      } catch (err) {
        console.warn(`[boc] 查询 ${pName} 网点明细失败：${err.message}`)
        continue
      }

      const details = Array.isArray(detail?.pubInfoDetail) ? detail.pubInfoDetail : []

      const filtered = details.filter((item) => {
        const remaining = num(item.onlineUnNum)
        if (!includeExhausted && remaining <= 0) return false
        if (cityKey) {
          const c = String(item.city || '').trim()
          const bare = c.replace(/市$/, '')
          const key = cityKey.replace(/市$/, '')
          if (!(c === cityKey || bare === key || c.includes(key) || key.includes(bare))) {
            return false
          }
        }
        return true
      })

      if (!filtered.length) continue

      const branches = filtered.map((b) => ({
        branchCode: String(b.bankId || b.orgId || ''),
        branchName: String(b.bankName || ''),
        address: String(b.address || ''),
        phone: String(b.bankmobile || ''),
        province: String(b.province || '').trim(),
        city: String(b.city || '').trim(),
        district: String(b.county || '').trim(),
        // 口径统一：remaining 即线上剩余数量
        remaining: num(b.onlineUnNum),
        onlineRemainQuota: num(b.onlineUnNum),
        offlineRemainQuota: num(b.outlineUnNum),
        onlineAppointed: num(b.onlineNum),
        offlineAppointed: num(b.outlineNum),
        selledNum: num(b.selledNum),
        total: num(b.allNum),
        limitPerPerson: product.maxNum || null,
        verifyUrl: BANK_CONFIG.exchangeInfoUrl
      }))

      results.push({
        bankCode: 'BOC',
        bankLabel: BANK_CONFIG.label,
        coinCode: code,
        coinName: product.name,
        coinUnit: product.unit,
        productId: product.productId,
        limitPerPerson: product.maxNum || null,
        appBgnTime: product.startDate ? `${product.startDate} ${product.startTime}` : '',
        appEndTime: product.endDate ? `${product.endDate} ${product.endTime}` : '',

        province: String(detail?.section || pName).trim(),
        city: cityKey || '',
        remaining: branches.reduce((s, b) => s + b.remaining, 0),
        total: num(detail?.allSum),
        onlineRemainQuota: branches.reduce((s, b) => s + b.onlineRemainQuota, 0),
        offlineRemainQuota: branches.reduce((s, b) => s + b.offlineRemainQuota, 0),
        onlineAppointed: num(detail?.onlineSum),
        offlineAppointed: num(detail?.outlineSum),
        selledNum: num(detail?.selledSum),
        branches,
        updatedAt: new Date().toISOString()
      })
    }
  }

  results.sort((a, b) => b.remaining - a.remaining)

  return {
    results,
    totalRemaining: results.reduce((s, r) => s + r.remaining, 0),
    branchCount: results.reduce((s, r) => s + r.branches.length, 0),
    limitPerPerson: targets[0]?.maxNum || null,
    dataUpdateTime,
    fetchedAt,
    cached: catalogRes.cached || anyCached,
    stale: catalogRes.stale
  }
}

export function cacheStatus() {
  return {
    catalog: catalogCache.stats(),
    pubInfoEntries: pubInfoCache.size
  }
}

export function clearCache() {
  catalogCache.clear()
  pubInfoCache.clear()
}
