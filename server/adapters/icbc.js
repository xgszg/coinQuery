import iconv from 'iconv-lite'
import { config } from '../config.js'
import { fetchBuffer, createCache } from '../utils/http.js'

const BANK_CONFIG = config.banks.ICBC

/**
 * ==================================================================
 *  中国工商银行 纪念币预约数据适配器
 * ==================================================================
 *  页面：https://jnb.icbc.com.cn/ICBCCOINWEBPC/#/amountQuery
 *
 *  两个数据来源（均来自工行页面实际加载的文件）：
 *
 *  1. coinParamData.js（UTF-8）
 *     币种名称与参数的权威来源，即页面顶部标题与下拉框的内容。
 *     关键字段：
 *       cointype          { "50": "江泽民诞辰100周年普通纪念币" }
 *       coinTypeUnitStr   { "50": "枚" }  （JSON 字符串，需二次解析）
 *       coinIssueSDate    { "50": "2026-08-31 22:00:00" }  预约开始
 *       coinIssueEDate    { "50": "2026-09-01 23:59:59" }  预约结束
 *       exchsdates        { "50": "2026-10-13" }           兑换开始
 *       exchedates        { "50": "2026-10-19" }           兑换结束
 *       brbkamountcue     "120"                            每人限购
 *       UpdateTime        "2026-09-21 09:00:00"            数据更新时间
 *       typeArray         [["币种名称","期次groupId"]]      名称映射（冗余）
 *
 *  2. coinBookData_Cache.js（GBK）
 *     各省市网点的额度明细，嵌套数组递归树：
 *       [0] 名称       省 / 市 / 区县 / 网点 名称
 *       [1] 保留
 *       [2] 保留
 *       [3] 分配总额度
 *       [4] 剩余数量    ← 核心字段
 *       [5] 总量（全国口径）
 *       [6] 子节点数组；**叶子节点时此位置是「网点地址」字符串**
 *       [7] 上级电话；**叶子节点时是 brzo（预约链接参数）**
 *       [8] 上级编号；**叶子节点时是 iepaNum（预约链接参数）**
 *
 *     顶层结构：
 *       bookArray_Cache = [ [ ["50"], [节点...] ], ... ]
 *                                ↑ 期次 groupId
 *
 *  注意：期次 groupId 会随发行批次变化（本期为 50），
 *  因此币种名称**必须从 coinParamData.js 动态读取**，不做硬编码。
 * ==================================================================
 */

/** 判定是否叶子（网点）节点：第 6 位不是数组即为叶子 */
function isLeaf(node) {
  return !Array.isArray(node?.[6])
}

/** 数值安全解析（源站用字符串存数字，部分为 "0"） */
function num(v) {
  const n = Number.parseFloat(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * 解析缓存 JS 文本，抽取 bookArray_Cache 数组
 * 用 Function 构造器代替 eval，缩小作用域并避免外层变量污染
 */
function parseBookArray(text) {
  const match = text.match(/bookArray_Cache\s*=\s*(\[\s*[\s\S]*?\])\s*;/)
  if (!match) {
    throw new Error('未能在源数据中匹配到 bookArray_Cache，源站结构可能已调整')
  }

  try {
    return new Function(`return (${match[1]})`)()
  } catch (err) {
    throw new Error(`bookArray_Cache 解析失败：${err.message}`)
  }
}

/**
 * 解析 coinParamData.js，抽出币种名称与各项参数
 *
 * 文件内容形如：
 *   var coindata = { "cointype": { "50": "…" }, "bktitle": "…", … };
 *   var typeArray = [["币种名称","50"]]
 */
function parseCoinParam(text) {
  const result = { byGroup: {}, updateTime: '', limitPerPerson: null, title: '' }

  // 1. 提取 coindata 对象（到大括号闭合为止）
  const start = text.indexOf('{')
  if (start < 0) throw new Error('coinParamData.js 中未找到数据对象')

  // 按括号配平找到对象的结束位置，避免误匹配字符串里的花括号
  let depth = 0
  let end = -1
  let inStr = false
  let quote = ''
  let escaped = false

  for (let i = start; i < text.length; i++) {
    const ch = text[i]

    if (inStr) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        inStr = false
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      inStr = true
      quote = ch
      continue
    }

    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }

  if (end < 0) throw new Error('coinParamData.js 数据对象括号不配平')

  const raw = text.slice(start, end + 1)

  let data
  try {
    // 该对象是合法 JSON，但字符串中可能含转义斜杠
    data = JSON.parse(raw)
  } catch (err) {
    throw new Error(`coinParamData.js 解析失败：${err.message}`)
  }

  // 2. 单位映射（本身是 JSON 字符串）
  let unitMap = {}
  try {
    unitMap = JSON.parse(data.coinTypeUnitStr || '{}')
  } catch {
    unitMap = {}
  }

  // 3. 每人限购（brbkamountcue 形如 "120"）
  const limit = Number.parseInt(data.brbkamountcue, 10)
  result.limitPerPerson = Number.isFinite(limit) ? limit : null
  result.updateTime = String(data.UpdateTime || '')
  result.title = String(data.bktitle || '')

  // 4. 逐期次整理
  const cointype = data.cointype || {}
  for (const [groupId, name] of Object.entries(cointype)) {
    result.byGroup[groupId] = {
      groupId,
      // 内部统一 code：与其它银行风格保持一致
      code: `ICBC_${groupId}`,
      name: String(name),
      unit: unitMap[groupId] || '枚',
      limitPerPerson: result.limitPerPerson,
      appBgnTime: data.coinIssueSDate?.[groupId] || '',
      appEndTime: data.coinIssueEDate?.[groupId] || '',
      excBgnTime: data.exchsdates?.[groupId] || '',
      excEndTime: data.exchedates?.[groupId] || '',
      // 是否可预约：curtypeisbk "0" 表示可预约
      bkFlag: data.curtypeisbk?.[groupId] ?? ''
    }
  }

  return result
}

/** 由 groupId 取币种信息；未登记时回退为通用名称，保证不会因源站调整而报错 */
function resolveGroupMeta(groupId, paramIndex) {
  const dynamic = paramIndex?.byGroup?.[groupId]
  if (dynamic) return dynamic

  // 配置表中的静态兜底（可选，仅当 coinParamData.js 取不到时生效）
  const known = BANK_CONFIG.groupMeta?.[groupId]
  if (known) {
    return {
      groupId,
      code: known.code || `ICBC_${groupId}`,
      name: known.name,
      unit: known.unit || '枚',
      limitPerPerson: paramIndex?.limitPerPerson ?? null,
      appBgnTime: '',
      appEndTime: '',
      excBgnTime: '',
      excEndTime: '',
      bkFlag: ''
    }
  }

  return {
    groupId,
    code: `ICBC_${groupId}`,
    name: `工商银行纪念币（期次 ${groupId}）`,
    unit: '枚',
    limitPerPerson: paramIndex?.limitPerPerson ?? null,
    appBgnTime: '',
    appEndTime: '',
    excBgnTime: '',
    excEndTime: '',
    bkFlag: ''
  }
}

/** 取该期次对应的 token，支持按 groupId 覆盖 */
function resolveToken(groupId) {
  const override = BANK_CONFIG.tokenOverrides?.[groupId]
  return override || BANK_CONFIG.token
}

/** 构造某网点的预约验证链接 */
function buildVerifyUrl(leaf, groupId) {
  const iepaNum = String(leaf?.[8] ?? '').padStart(2, '0')
  const brzo = String(leaf?.[7] ?? '')
  const url = BANK_CONFIG.verifyUrlTemplate
    .replaceAll('{iepaNum}', iepaNum)
    .replaceAll('{brzo}', brzo)
    .replaceAll('{currType}', groupId)
    .replaceAll('{token}', resolveToken(groupId))
  return url
}

/**
 * 递归遍历节点树，收集满足条件的网点（叶子）信息
 *
 * 与原实现的关键差异：
 *  1. 用 isLeaf 显式判定叶子，而非依赖「children 为空数组」的巧合
 *  2. 过滤条件分两步：先按「剩余量 > 0」剪枝，再按名称匹配
 *  3. 名称匹配支持多关键词与精确/模糊两种模式
 *  4. 记录完整行政区路径（省/市/区），便于前端展示
 */
function collectNodes(node, ctx) {
  const name = String(node?.[0] ?? '')
  const remaining = num(node[4])

  const isRoot = ctx.depth === 0
  const isProvince = ctx.depth === 1
  const isCity = ctx.depth === 2

  // 「总计」这类汇总节点不参与结果
  const isSummary = name === '总计'

  if (isLeaf(node)) {
    if (isSummary) return []

    const address = typeof node[6] === 'string' ? node[6] : ''
    const phone = ctx.parentPhone || ''

    // 关键词过滤：未指定关键词时返回全部
    if (ctx.keywordList.length && !matchesKeyword(name, address, ctx)) return []

    return [
      {
        branchName: name,
        address,
        phone,
        remaining,
        total: num(node[3]),
        // 每人限购数量，来自币种参数（如 120 枚/人）
        limitPerPerson: ctx.groupMeta?.limitPerPerson ?? null,
        province: ctx.province,
        city: ctx.city,
        district: ctx.district,
        verifyUrl: buildVerifyUrl(node, ctx.groupMeta.groupId),
        raw: node
      }
    ]
  }

  // 非叶子但剩余为 0，说明该分支下所有网点都已约满，可整枝剪掉
  if (remaining <= 0 && !ctx.includeExhausted) return []

  const children = node[6]
  if (!Array.isArray(children) || children.length === 0) return []

  // 更新行政区路径
  let nextProvince = ctx.province
  let nextCity = ctx.city
  let nextDistrict = ctx.district

  if (isProvince) nextProvince = name
  else if (isCity) nextCity = name
  else if (ctx.depth >= 3) nextDistrict = name

  const nextCtx = {
    ...ctx,
    depth: ctx.depth + 1,
    province: nextProvince,
    city: nextCity,
    district: nextDistrict,
    // 区县节点上的电话继承给其下网点
    parentPhone: !isLeaf(node) && ctx.depth >= 3 ? normalizePhone(node[7]) : ctx.parentPhone
  }

  const out = []
  for (const child of children) {
    out.push(...collectNodes(child, nextCtx))
  }
  return out
}

function normalizePhone(v) {
  const s = String(v ?? '').trim()
  // 区县节点电话可能是编号而非真实号码，过滤掉明显非号码的值
  return /[\d-]{6,}/.test(s) ? s : ''
}

/** 关键词匹配：支持「北京|北京市」这类多值写法，空格分隔表示全部命中 */
function matchesKeyword(name, address, ctx) {
  const { keywordList, matchMode } = ctx
  if (!keywordList.length) return true

  const haystackName = name
  const haystackFull = `${name} ${address}`

  return keywordList.some((kw) => {
    const groups = kw.split(/\s+/).filter(Boolean)
    return groups.every((g) => {
      const target = matchMode === 'exact' ? haystackName : haystackFull
      return matchMode === 'exact' ? target === g : target.includes(g)
    })
  })
}

/** 给 URL 追加时间戳，绕过 CDN 缓存 */
function withTimestamp(url) {
  return `${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}`
}

/** 加载源站数据并解析（带缓存） */
const bookArrayCache = createCache({
  ttlMs: config.cache.ttlMs,
  staleTtlMs: config.cache.staleTtlMs,
  loader: async () => {
    // 两个文件并行抓取，减少等待时间
    const [paramBuffer, bookBuffer] = await Promise.all([
      // 币种名称与参数（UTF-8）
      fetchBuffer(withTimestamp(BANK_CONFIG.paramUrl), {
        headers: { Referer: BANK_CONFIG.referer },
        label: 'ICBC coinParamData'
      }),
      // 各省市网点额度（GBK）
      fetchBuffer(withTimestamp(BANK_CONFIG.sourceUrl), {
        headers: { Referer: BANK_CONFIG.referer },
        label: 'ICBC coinBookData'
      })
    ])

    // 1. 币种参数：解析失败不应导致整个查询不可用，降级为静态映射
    let paramIndex = { byGroup: {}, limitPerPerson: null, updateTime: '', title: '' }
    try {
      paramIndex = parseCoinParam(paramBuffer.toString('utf8'))
    } catch (err) {
      console.warn(`[icbc] 币种参数解析失败，回退到默认名称：${err.message}`)
    }

    // 2. 额度数据
    const bookArray = parseBookArray(iconv.decode(bookBuffer, BANK_CONFIG.encoding))

    // 3. 合并出期次列表
    const groups = []
    for (const group of bookArray) {
      const groupId = group?.[0]?.[0]
      const nodes = group?.[1]
      if (!groupId || !Array.isArray(nodes)) continue

      const meta = resolveGroupMeta(groupId, paramIndex)
      const summary = nodes.find((n) => String(n?.[0]) === '总计')

      groups.push({
        groupId,
        meta,
        nodes,
        // 该期次全国剩余总量
        totalRemaining: summary ? num(summary[4]) : null
      })
    }

    return {
      groups,
      paramIndex,
      fetchedAt: new Date().toISOString()
    }
  }
})

/**
 * 列出所有可查询的币种（期次）
 * 名称、单位、预约/兑换时间均来自工行 coinParamData.js
 */
export async function listCoins() {
  const { value, cached, stale } = await bookArrayCache.get()

  return {
    coins: value.groups.map((g) => ({
      code: g.meta.code,
      name: g.meta.name,
      unit: g.meta.unit,
      groupId: g.groupId,
      limitPerPerson: g.meta.limitPerPerson ?? null,
      appBgnTime: g.meta.appBgnTime || '',
      appEndTime: g.meta.appEndTime || '',
      excBgnTime: g.meta.excBgnTime || '',
      excEndTime: g.meta.excEndTime || '',
      totalRemaining: g.totalRemaining
    })),
    // 数据更新时间来自币种参数文件
    dataUpdateTime: value.paramIndex?.updateTime || '',
    fetchedAt: value.fetchedAt,
    cached,
    stale
  }
}

/**
 * 查询库存
 *
 * @param {object} params
 * @param {string[]} params.coins    币种编码（内部 code），空表示全部期次
 * @param {string}   params.province 省份名，支持模糊；空表示全国
 * @param {string}   params.city     城市名，支持模糊；空表示全省
 * @param {boolean}  params.includeExhausted 是否包含剩余为 0 的网点
 * @param {boolean}  params.force    是否强制刷新缓存
 */
export async function queryStock(params = {}) {
  const {
    coins = [],
    province = '',
    city = '',
    includeExhausted = false,
    force = false
  } = params

  const { value, cached, stale, error } = await bookArrayCache.get(force)
  const { groups, fetchedAt } = value

  // 1. 期次筛选：未指定则查全部
  const targetGroups = coins.length
    ? groups.filter((g) => coins.includes(g.meta.code) || coins.includes(g.groupId))
    : groups

  if (!targetGroups.length) {
    const available = groups.map((g) => `${g.meta.name}(${g.meta.code})`).join('、')
    return {
      results: [],
      totalRemaining: 0,
      branchCount: 0,
      fetchedAt,
      cached,
      stale,
      error,
      message: coins.length
        ? `未匹配到所选币种，当前可查品种：${available || '无'}`
        : '源站暂无可用期次数据'
    }
  }

  const provinceWords = String(province).trim()
  const cityWords = String(city).trim()

  const results = []

  for (const group of targetGroups) {
    const ctx = {
      depth: 0,
      province: '',
      city: '',
      district: '',
      parentPhone: '',
      groupMeta: group.meta,
      includeExhausted,
      keywordList: [],
      matchMode: 'fuzzy'
    }

    // 2. 定位目标省份节点（支持模糊匹配）
    const roots = group.nodes.filter((n) => String(n?.[0]) !== '总计')

    for (const provinceNode of roots) {
      const provinceName = String(provinceNode?.[0] ?? '')
      if (provinceWords && !provinceName.includes(provinceWords) && !provinceWords.includes(provinceName)) {
        continue
      }

      // 3. 若指定城市，逐城市节点筛选；未指定则整省遍历
      const cityNodes = Array.isArray(provinceNode[6]) ? provinceNode[6] : []

      for (const cityNode of cityNodes) {
        const cityName = String(cityNode?.[0] ?? '')
        if (cityWords && !cityName.includes(cityWords) && !cityWords.includes(cityName)) {
          continue
        }

        const provinceRemaining = num(provinceNode[4])
        const cityRemaining = num(cityNode[4])

        // 整枝剪掉已约满的市（除非要求包含已约满）
        if (!includeExhausted && cityRemaining <= 0) continue

        const branches = collectNodes(cityNode, {
          ...ctx,
          depth: 2,
          province: provinceName,
          city: cityName,
          parentPhone: ''
        })

        // 只保留有剩余的网点（除非要求全部）
        const kept = includeExhausted ? branches : branches.filter((b) => b.remaining > 0)

        // 即便网点都满了，若城市层仍有剩余，也保留一条汇总信息供参考
        if (!kept.length && (includeExhausted || cityRemaining > 0)) {
          results.push(buildResult(group, provinceName, cityName, [], cityRemaining, provinceRemaining))
          continue
        }

        if (!kept.length) continue

        // 网点剩余之和：用户真正能约到的额度
        const branchRemaining = kept.reduce((s, b) => s + b.remaining, 0)

        results.push(
          buildResult(group, provinceName, cityName, kept, branchRemaining, provinceRemaining)
        )
      }
    }
  }

  // 按剩余量降序，有货的排前面
  results.sort((a, b) => b.remaining - a.remaining)

  const { value: _v } = await bookArrayCache.get()
  const paramIndex = _v.paramIndex || {}

  return {
    results,
    fetchedAt,
    cached,
    stale,
    error,
    // 全局参数：每人限购、数据更新时间（来自 coinParamData.js）
    limitPerPerson: paramIndex.limitPerPerson ?? null,
    dataUpdateTime: paramIndex.updateTime || '',
    totalRemaining: results.reduce((s, r) => s + r.remaining, 0),
    branchCount: results.reduce((s, r) => s + r.branches.length, 0)
  }
}

/** 统一构造一条「某币种 + 某城市」的结果行 */
function buildResult(group, provinceName, cityName, kept, remaining, provinceRemaining) {
  const meta = group.meta

  return {
    coinCode: meta.code,
    coinName: meta.name,
    coinUnit: meta.unit,
    groupId: group.groupId,

    // 币种级别的参数，便于前端展示
    limitPerPerson: meta.limitPerPerson ?? null,
    appBgnTime: meta.appBgnTime || '',
    appEndTime: meta.appEndTime || '',
    excBgnTime: meta.excBgnTime || '',
    excEndTime: meta.excEndTime || '',

    province: provinceName,
    city: cityName,
    remaining,
    total: kept.reduce((s, b) => s + b.total, 0),
    provinceRemaining,
    branches: kept
  }
}

/** 缓存状态，供健康检查使用 */
export function cacheStatus() {
  return bookArrayCache.stats()
}

export function clearCache() {
  bookArrayCache.clear()
}
