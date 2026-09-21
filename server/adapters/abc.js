import { config } from '../config.js'
import { fetchBuffer, createCache } from '../utils/http.js'

const BANK_CONFIG = config.banks.ABC

/**
 * ==================================================================
 *  中国农业银行 纪念币预约公示数据适配器
 * ==================================================================
 *  数据来源：https://coin.abchina.com.cn/static/html/announcement.html
 *  接口基址：页面 JS 中 var app = "/normandy-ht-web"
 *
 *  三级接口：
 *    1. GET /issue/issues2
 *       → { status: "SUCCESS", result: [{ id: "I205", name, appBgnTime, appEndTime, ... }] }
 *
 *    2. GET /issue/{issueId}/products
 *       → { status: "SUCCESS", result: [{ id: "201947", name, unit, personalMin, personalMax, ... }] }
 *
 *    3. GET /announcement/{issueId}/{productId}[/{branchCode}]
 *       → { status: "SUCCESS", result: [节点...] }
 *
 *  节点字段：
 *    branchCode             机构编码
 *    branchName             机构名称（如「四川省分行」「自贡分行」「荣县支行」）
 *    parentBranchCode       上级机构编码
 *    treePath               从总行到当前节点的完整路径，如 "999999/229999/221000"
 *    hasBranchs             "1" 表示还有下级机构，可继续下钻
 *    totalQuota             分配总额度
 *    onlineTotalQuota       线上总额度
 *    onlineAppointedNumber  线上已预约数量
 *    onlineRemainQuota      线上剩余额度  ← 核心字段
 *    offlineTotalQuota      线下总额度
 *    offlineAppointedNumber 线下已预约数量
 *    offlineRemainQuota     线下剩余额度  ← 核心字段
 *    remainExchange         剩余可兑换数量
 *    updateTime             数据更新时间
 *
 *  下钻语义：
 *    不传 branchCode 时返回「总行 + 各省级分行」（treePath 深度 1~2）；
 *    传 branchCode 时返回该节点的**直接子节点，且包含节点自身**，
 *    因此必须按 branchCode 去重，否则上级会重复出现。
 * ==================================================================
 */

const { apiBase, referer } = BANK_CONFIG

/** 农行返回状态码文案映射 */
const STATUS_TEXT = {
  SUCCESS: '成功',
  NO_RECORDS: '无记录',
  NOT_LOGIN: '未登录',
  REDIRECT: '需跳转'
}

/** 统一的 JSON 请求（带缓存层复用的 fetch） */
async function requestJson(path, label) {
  const buffer = await fetchBuffer(`${apiBase}${path}`, {
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: referer
    },
    label: label || `ABC ${path}`
  })

  const text = buffer.toString('utf8')
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`响应不是合法 JSON（前 120 字符）：${text.slice(0, 120)}`)
  }
  return json
}

/** 数值安全转换：农行部分字段可能是字符串或 null */
function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** treePath 深度，用于判断机构层级 */
function pathDepth(node) {
  return String(node?.treePath || '').split('/').filter(Boolean).length
}

/** 机构名称语义化：识别省 / 市 / 区县 / 网点层级 */
function classifyBranch(name) {
  const n = String(name || '')
  if (n === '总行') return { level: 0, kind: 'headquarter', display: '总行' }
  if (/分行$/.test(n)) return { level: 1, kind: 'branch', display: n.replace(/分行$/, '') }
  if (/支行$/.test(n)) return { level: 3, kind: 'subbranch', display: n.replace(/支行$/, '') }
  return { level: 2, kind: 'other', display: n }
}

/** 归一化单个机构节点 */
function normalizeNode(node, issue, product) {
  const onlineRemain = num(node.onlineRemainQuota)
  const offlineRemain = num(node.offlineRemainQuota)
  const info = classifyBranch(node.branchName)

  return {
    branchCode: String(node.branchCode ?? ''),
    branchName: String(node.branchName ?? ''),
    parentBranchCode: node.parentBranchCode ? String(node.parentBranchCode) : '',
    treePath: String(node.treePath ?? ''),
    depth: pathDepth(node),
    level: info.level,
    kind: info.kind,
    hasChildren: String(node.hasBranchs ?? '0') === '1',

    // 库存相关
    onlineRemainQuota: onlineRemain,
    offlineRemainQuota: offlineRemain,
    // 合并剩余额度：用户实际可约的总量
    remaining: onlineRemain + offlineRemain,
    totalQuota: num(node.totalQuota),
    onlineTotalQuota: num(node.onlineTotalQuota),
    offlineTotalQuota: num(node.offlineTotalQuota),
    onlineAppointedNumber: num(node.onlineAppointedNumber),
    offlineAppointedNumber: num(node.offlineAppointedNumber),
    onlineAppointedPerson: num(node.onlineAppointedPerson),
    remainExchange: num(node.remainExchange),

    // 限购
    personalMin: num(product?.personalMin),
    personalMax: num(product?.personalMax),

    updateTime: String(node.updateTime ?? ''),
    issueId: String(node.issueId ?? issue?.id ?? ''),
    productId: String(node.productId ?? product?.id ?? '')
  }
}

/** 判断节点是否属于「无意义」的汇总行（总行只在最外层出现） */
function isHeadquarter(node) {
  return String(node?.branchName) === '总行'
}

// ------------------------------------------------------------------ 缓存

/** 发行计划 + 产品的缓存（变动频率低，TTL 可长一些） */
const catalogCache = createCache({
  ttlMs: Math.max(config.cache.ttlMs, 60000),
  staleTtlMs: config.cache.staleTtlMs,
  loader: async () => {
    const issueRes = await requestJson('/issue/issues2', 'ABC issues2')
    const issues = Array.isArray(issueRes?.result) ? issueRes.result : []

    const catalog = []
    for (const issue of issues) {
      let products = []
      try {
        const prodRes = await requestJson(`/issue/${issue.id}/products`, `ABC products ${issue.id}`)
        products = Array.isArray(prodRes?.result) ? prodRes.result : []
      } catch (err) {
        console.warn(`[abc] 获取期次 ${issue.id} 的产品失败：${err.message}`)
      }

      catalog.push({
        issueId: String(issue.id),
        name: String(issue.name ?? ''),
        status: String(issue.status ?? ''),
        appBgnTime: String(issue.appBgnTime ?? ''),
        appEndTime: String(issue.appEndTime ?? ''),
        excBgnTime: String(issue.excBgnTime ?? ''),
        excEndTime: String(issue.excEndTime ?? ''),
        products: products.map((p) => ({
          productId: String(p.id),
          name: String(p.name ?? ''),
          unit: String(p.unit ?? '枚'),
          price: String(p.price ?? ''),
          personalMin: num(p.personalMin),
          personalMax: num(p.personalMax),
          issueId: String(p.issueId ?? issue.id)
        }))
      })
    }

    return { catalog, fetchedAt: new Date().toISOString() }
  }
})

/**
 * 已展开的机构树缓存：key = `{issueId}|{productId}|{provinceCode}`，
 * value = { nodes: Map<branchCode, node>, expireAt }
 *
 * 为什么必须缓存：
 *   农行的额度数据需要逐层下钻，一个省可能产生上百次上游请求。
 *   若不缓存，前端每次轮询都要重跑整棵树，既慢又可能触发对方限流。
 *
 * TTL 取配置的缓存时长（默认 5s），与整体缓存策略保持一致。
 */
const treeCache = new Map()

function getTreeCacheKey(issueId, productId, provinceCode, includeExhausted = false) {
  // 剪枝模式不同，展开出的节点集合也不同，必须分开缓存
  return `${issueId}|${productId}|${provinceCode || 'ALL'}|${includeExhausted ? 'full' : 'pruned'}`
}

function readTreeCache(key) {
  const entry = treeCache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expireAt) {
    treeCache.delete(key)
    return null
  }
  return entry.nodes
}

function writeTreeCache(key, nodes) {
  treeCache.set(key, {
    nodes,
    expireAt: Date.now() + Math.max(config.cache.ttlMs, 5000)
  })
  // 防止长期运行内存无限增长
  if (treeCache.size > 60) {
    const oldest = [...treeCache.entries()].sort((a, b) => a[1].expireAt - b[1].expireAt)[0]
    if (oldest) treeCache.delete(oldest[0])
  }
}

// ------------------------------------------------------------------ 树展开

/**
 * 批量并发请求，逐批处理并收集成功结果
 * 返回 [{ reqCode, list }]，失败的批次会被跳过并记录日志
 */
async function fetchBatch(issueId, productId, codes, concurrency, tag) {
  const out = []

  for (let i = 0; i < codes.length; i += concurrency) {
    const batch = codes.slice(i, i + concurrency)

    const settled = await Promise.allSettled(
      batch.map(async (branchCode) => {
        const path = branchCode
          ? `/announcement/${issueId}/${productId}/${branchCode}`
          : `/announcement/${issueId}/${productId}`
        const res = await requestJson(path, `ABC ${tag} ${branchCode || 'top'}`)
        return { branchCode, res }
      })
    )

    settled.forEach((s, idx) => {
      const reqCode = batch[idx]
      if (s.status !== 'fulfilled') {
        console.warn(
          `[abc] ${tag} 节点 ${reqCode || '(顶层)'} 失败：${s.reason?.message || s.reason}`
        )
        return
      }

      const res = s.value.res
      const status = String(res?.status || '')
      if (status && status !== 'SUCCESS' && status !== 'NO_RECORDS') {
        console.warn(`[abc] ${tag} 节点 ${reqCode} 状态 ${status}（${STATUS_TEXT[status] || '未知'}）`)
        return
      }

      out.push({ reqCode, list: Array.isArray(res?.result) ? res.result : [] })
    })
  }

  return out
}

/**
 * 展开某产品的机构树
 *
 * 关键优化：**按需展开**。
 *  - 未指定省份时，只取顶层（总行 + 各省汇总），不继续下钻
 *    因为省级汇总已足够回答「哪些省份有额度」
 *  - 指定省份时，才下钻该省分支，忽略其它省份
 *
 * 这样把原来「每次都跑全国上千个节点」降到「只跑目标省几十个节点」。
 *
 * @param {string} provinceCode 省级机构编码；为空则只展开顶层
 * @param {boolean} includeExhausted 是否包含已约满机构（true 时不做额度剪枝）
 */
async function expandTree(
  issueId,
  productId,
  issue,
  product,
  provinceCode = '',
  includeExhausted = false
) {
  const maxDepth = BANK_CONFIG.maxDepth
  const concurrency = BANK_CONFIG.concurrency

  /** branchCode -> node，天然去重 */
  const nodeMap = new Map()

  // ---- 第 1 步：顶层（总行 + 各省级分行）----
  const topResults = await fetchBatch(issueId, productId, [null], concurrency, 'top')

  /** 省级节点：treePath 第 2 段 */
  const provinceNodes = []

  for (const { list } of topResults) {
    for (const raw of list) {
      const node = normalizeNode(raw, issue, product)
      if (!node.branchCode) continue
      if (nodeMap.has(node.branchCode)) continue

      nodeMap.set(node.branchCode, node)

      // 只关心省级节点（depth === 2 表示 总行/省）
      if (node.depth === 2) provinceNodes.push(node)
    }
  }

  if (!provinceNodes.length) return [...nodeMap.values()]

  // ---- 第 2 步：确定要下钻的省份范围 ----
  //
  //  指定了省份 → 只查该省
  //  未指定省份 → 遍历**全部**省份（用户可能直接查全国）
  //
  // 注意：不能因为「未指定省份」就停在省级汇总不往下走，
  // 那样查全国时用户只能看到一堆省级数字，拿不到具体网点。
  const targetProvinces = provinceCode
    ? provinceNodes.filter((p) => p.branchCode === provinceCode)
    : provinceNodes

  if (!targetProvinces.length) return [...nodeMap.values()]

  // ---- 第 3 步：逐层展开，额度为 0 的节点整枝跳过 ----
  //
  // 剪枝依据：onlineRemainQuota（线上剩余额度）
  //
  // 该字段是**汇总值**——某节点的线上剩余额度等于其下所有机构之和。
  // 例如「四川省分行」这一行的数字代表全省线上剩余总量，
  // 而不是省级机构自身的额度。
  //
  // 因此判据非常可靠，且**每一层都适用**：
  //   onlineRemainQuota = 0
  //   → 该节点及其下所有市 / 县 / 网点线上额度必然全为 0
  //   → 无需再发下钻请求，整枝跳过
  //
  // 对省级、市级、区县层层生效：任一节点为 0 就不再遍历它的下级。
  //
  // includeExhausted 为 true 时不做剪枝，用于「查看全部（含已约满）」的场景。
  const shouldPrune = !includeExhausted

  /** 该节点是否还值得继续下钻 */
  const worthDrilling = (node) => {
    if (!node.hasChildren || node.depth >= maxDepth) return false
    // 线上额度为 0 → 整枝跳过
    if (shouldPrune && node.onlineRemainQuota <= 0) return false
    return true
  }

  let frontier = targetProvinces.filter(worthDrilling).map((p) => p.branchCode)

  // 目标省份线上额度全为 0：省下所有下钻请求，直接返回省级汇总
  if (!frontier.length) {
    console.log(
      `[abc] 剪枝：${targetProvinces.length} 个省份线上额度均为 0，跳过其下全部下钻`
    )
    return [...nodeMap.values()]
  }

  const prunedProvinces = targetProvinces.length - frontier.length
  let prunedCount = 0

  for (let depth = 2; depth < maxDepth; depth++) {
    if (!frontier.length) break

    const results = await fetchBatch(issueId, productId, frontier, concurrency, `L${depth}`)

    const nextFrontier = []

    for (const { list } of results) {
      for (const raw of list) {
        const node = normalizeNode(raw, issue, product)
        if (!node.branchCode) continue
        // 下钻响应会带回父节点自身，此处去重跳过
        if (nodeMap.has(node.branchCode)) continue

        nodeMap.set(node.branchCode, node)

        // 只把「线上仍有余量」的节点放入下一层待查队列
        if (worthDrilling(node)) {
          nextFrontier.push(node.branchCode)
        } else if (shouldPrune && node.hasChildren && node.onlineRemainQuota <= 0) {
          // 记录剪枝，便于观察实际节省的请求量
          prunedCount += 1
        }
      }
    }

    frontier = nextFrontier
  }

  if (shouldPrune && (prunedProvinces > 0 || prunedCount > 0)) {
    console.log(
      `[abc] 剪枝：省级跳过 ${prunedProvinces} 个，下级跳过 ${prunedCount} 个（线上额度为 0）`
    )
  }

  return [...nodeMap.values()]
}

/**
 * 带缓存地获取机构树
 * 同一期次 + 产品 + 省份 + 剪枝模式在 TTL 内复用，避免每次轮询重跑整棵树
 */
async function getTree(
  issueId,
  productId,
  issue,
  product,
  provinceCode,
  force,
  includeExhausted = false
) {
  const key = getTreeCacheKey(issueId, productId, provinceCode, includeExhausted)

  if (!force) {
    const cached = readTreeCache(key)
    if (cached) return { nodes: cached, cached: true }
  }

  const nodes = await expandTree(
    issueId,
    productId,
    issue,
    product,
    provinceCode,
    includeExhausted
  )
  // 只有拿到有效数据才写入缓存
  if (nodes.length) writeTreeCache(key, nodes)

  return { nodes, cached: false }
}

/**
 * 仅取顶层（总行 + 各省级分行），**不下钻**。
 *
 * 用于「已指定省份」时快速定位省份编码：
 * 此时不应该触发全国下钻，否则等于白跑一遍全树。
 */
async function getTopNodes(issueId, productId, issue, product, force = false) {
  const key = getTreeCacheKey(issueId, productId, '__TOP__', false)

  if (!force) {
    const hit = readTreeCache(key)
    if (hit) return { nodes: hit, cached: true }
  }

  const results = await fetchBatch(
    issueId,
    productId,
    [null],
    BANK_CONFIG.concurrency,
    'top'
  )

  const nodes = []
  const seen = new Set()

  for (const { list } of results) {
    for (const raw of list) {
      const node = normalizeNode(raw, issue, product)
      if (!node.branchCode || seen.has(node.branchCode)) continue
      seen.add(node.branchCode)
      nodes.push(node)
    }
  }

  if (nodes.length) writeTreeCache(key, nodes)
  return { nodes, cached: false }
}

// ------------------------------------------------------------------ 对外接口

/** 列出农行可查询的币种（发行计划 + 产品展开） */
export async function listCoins() {
  const { value, cached, stale } = await catalogCache.get()
  const { catalog, fetchedAt } = value

  const coins = []

  for (const issue of catalog) {
    for (const product of issue.products) {
      // 顺带取一次顶层汇总，得到全国剩余量，供前端展示与判断是否还有货
      let totalRemaining = null
      try {
        const res = await requestJson(
          `/announcement/${issue.issueId}/${product.productId}`,
          `ABC summary ${product.productId}`
        )
        const list = Array.isArray(res?.result) ? res.result : []
        const hq = list.find((x) => String(x.branchName) === '总行')
        if (hq) {
          totalRemaining = num(hq.onlineRemainQuota) + num(hq.offlineRemainQuota)
        } else {
          totalRemaining = list.reduce(
            (s, x) => s + num(x.onlineRemainQuota) + num(x.offlineRemainQuota),
            0
          )
        }
      } catch (err) {
        console.warn(`[abc] 获取 ${product.productId} 全国剩余量失败：${err.message}`)
      }

      coins.push({
        code: `ABC_${product.productId}`,
        name: product.name,
        unit: product.unit,
        // 保留原始标识，便于按需过滤
        issueId: issue.issueId,
        productId: product.productId,
        totalRemaining,
        appBgnTime: issue.appBgnTime,
        appEndTime: issue.appEndTime,
        issueStatus: issue.status
      })
    }
  }

  return { coins, fetchedAt, cached, stale }
}

/**
 * 查询农行库存
 *
 * @param {object} params
 * @param {string[]} params.coins    币种编码（ABC_{productId}），空表示全部产品
 * @param {string}   params.province 省级机构名（如「四川省」），空表示全国
 * @param {string}   params.city     市级机构名（如「自贡」），空表示全省
 * @param {boolean}  params.includeExhausted 是否包含剩余为 0 的机构
 * @param {boolean}  params.force    强制刷新
 */
export async function queryStock(params = {}) {
  const { coins = [], province = '', city = '', includeExhausted = false, force = false } = params

  const catalogRes = await catalogCache.get(force)
  const { catalog, fetchedAt } = catalogRes.value

  if (!catalog.length) {
    return {
      results: [],
      totalRemaining: 0,
      branchCount: 0,
      fetchedAt,
      cached: catalogRes.cached,
      stale: catalogRes.stale,
      message: '农行当前没有可查询的发行计划'
    }
  }

  // 选定要查询的产品
  const targets = []
  for (const issue of catalog) {
    for (const product of issue.products) {
      const code = `ABC_${product.productId}`
      if (coins.length && !coins.includes(code) && !coins.includes(product.productId)) continue
      targets.push({ issue, product, code })
    }
  }

  if (!targets.length) {
    const available = catalog
      .flatMap((i) => i.products.map((p) => `${p.name}(ABC_${p.productId})`))
      .join('、')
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

  const provinceKey = String(province).trim().replace(/省$|市$|自治区$|分行$/g, '')
  const cityKey = String(city).trim().replace(/市$|分行$/g, '')

  const results = []
  let anyCached = false

  for (const { issue, product, code } of targets) {
    let nodes
    try {
      let tree

      if (provinceKey) {
        // 指定了省份：先只取顶层定位省份编码，再仅展开该省分支，
        // 避免为了定位编码而白跑一遍全国下钻
        const top = await getTopNodes(issue.issueId, product.productId, issue, product, force)

        const hit = top.nodes.find(
          (n) =>
            n.depth === 2 &&
            (n.branchName.includes(provinceKey) ||
              provinceKey.includes(n.branchName.replace(/分行$/, '')))
        )

        tree = hit
          ? await getTree(
              issue.issueId,
              product.productId,
              issue,
              product,
              hit.branchCode,
              force,
              includeExhausted
            )
          : top

        if (top.cached) anyCached = true
      } else {
        // 未指定省份：查全国，同样逐层下钻，
        // 但额度为 0 的省份会被整枝跳过（剪枝在 expandTree 内完成）
        tree = await getTree(
          issue.issueId,
          product.productId,
          issue,
          product,
          '',
          force,
          includeExhausted
        )
      }

      nodes = tree.nodes
      if (tree.cached) anyCached = true

      if (!nodes.length) {
        console.warn(`[abc] ${code} 未取到任何机构数据`)
        continue
      }
    } catch (err) {
      console.warn(`[abc] 展开 ${code} 的机构树失败：${err.message}`)
      continue
    }

    // 编码 → 名称映射：必须基于「完整树」建立，
    // 否则父节点被过滤后就查不到名称，导致省份归属错乱
    const nodeNameByCode = new Map(nodes.map((n) => [n.branchCode, n.branchName]))

    /** 机构名与关键词的双向模糊匹配，兼容「四川省」/「四川省分行」写法 */
    const matchKeyword = (name, key) => {
      if (!key) return true
      const bare = String(name).replace(/省分行$|市分行$|自治区分行$|分行$|支行$|省$|市$/g, '')
      return String(name).includes(key) || bare.includes(key) || key.includes(bare)
    }

    /**
     * 取机构所在省份（treePath 第 2 段即省级节点）
     * 只去掉「分行」二字，保留「省 / 市 / 自治区」等行政区后缀，
     * 以便与前端 regions.js 中的省份名对齐
     */
    const provinceOf = (node) => {
      const segs = node.treePath.split('/').filter(Boolean)
      const raw = nodeNameByCode.get(segs[1]) || '未知省份'
      return raw.replace(/分行$/g, '') || raw
    }

    /** 取机构所在城市（treePath 第 3 段） */
    const cityOf = (node) => {
      const segs = node.treePath.split('/').filter(Boolean)
      return segs.length >= 3 ? nodeNameByCode.get(segs[2]) || '' : ''
    }

    /**
     * 选择「最小可约单位」，避免父子重复计数：
     *
     *  1. 建立 treePath 前缀索引，判断某节点在结果集中是否确实有下级
     *  2. 有真实下级的节点属于「汇总行」，若其下级也持有额度，
     *     则丢弃汇总行、只保留下级（避免同一笔额度被计两次）
     *  3. 若某节点虽有下级、但下级全部剩余为 0，
     *     则回退保留该节点（数据可能只下发到该层级，如天津、海南仅 4 层）
     */
    const nodeByCode = new Map()
    const pathPrefixIndex = new Map() // "999999/229999" -> [直接子节点 treePath]
    for (const n of nodes) {
      nodeByCode.set(n.branchCode, n)
    }
    for (const n of nodes) {
      const segs = n.treePath.split('/').filter(Boolean)
      if (segs.length < 2) continue
      const parentPath = segs.slice(0, -1).join('/')
      if (!pathPrefixIndex.has(parentPath)) pathPrefixIndex.set(parentPath, [])
      pathPrefixIndex.get(parentPath).push(n.treePath)
    }

    /** 该节点在结果集中是否拥有直接下级 */
    const realChildPaths = (n) => pathPrefixIndex.get(n.treePath) || []

    // 判定「是否还有额度」统一看线上剩余额度，与剪枝依据保持一致，
    // 避免出现「剪枝认为已约满、筛选却因线下额度保留」的矛盾
    const hasQuota = (n) => n.onlineRemainQuota > 0

    const sellable = nodes.filter((n) => {
      if (isHeadquarter(n)) return false

      const passedOwn = includeExhausted || hasQuota(n)
      const childPaths = realChildPaths(n)

      // 没有下级 → 它本身就是最小可约单位
      if (!childPaths.length) return passedOwn

      // 有下级：只要任一子节点仍可展示，就丢弃本汇总行（避免重复计数）
      const childCode = new Set(childPaths.map((p) => p.split('/').pop()))
      const hasVisibleChild = [...childCode].some((c) => {
        const child = nodeByCode.get(c)
        return child && (includeExhausted || hasQuota(child))
      })

      if (hasVisibleChild) return false

      // 下级都不可展示，回退保留本节点（其额度是唯一可见来源）
      return passedOwn
    })

    const filtered = sellable.filter((n) => {
      if (!matchKeyword(provinceOf(n), provinceKey)) return false
      if (cityKey && !matchKeyword(cityOf(n) || n.branchName, cityKey)) return false
      return true
    })

    if (!filtered.length) continue

    // 结果按省份聚合：一行代表一个省份
    const byProvince = new Map()

    for (const node of filtered) {
      const provinceName = provinceOf(node)

      if (!byProvince.has(provinceName)) {
        byProvince.set(provinceName, {
          bankCode: 'ABC',
          bankLabel: BANK_CONFIG.label,
          coinCode: code,
          coinName: product.name,
          coinUnit: product.unit,
          productId: product.productId,
          issueId: issue.issueId,
          province: provinceName,
          city: cityKey ? String(city).trim() : '',
          remaining: 0,
          total: 0,
          onlineRemainQuota: 0,
          offlineRemainQuota: 0,
          branches: []
        })
      }

      const bucket = byProvince.get(provinceName)

      // 口径统一为「线上剩余额度」——农行可预约的就是线上额度，
      // 剪枝、筛选、聚合三处保持一致，避免数字互相矛盾
      bucket.remaining += node.onlineRemainQuota
      bucket.total += node.totalQuota
      bucket.onlineRemainQuota += node.onlineRemainQuota
      bucket.offlineRemainQuota += node.offlineRemainQuota

      bucket.branches.push({
        branchCode: node.branchCode,
        branchName: node.branchName,
        // 农行公示接口不含网点地址与电话
        address: '',
        phone: '',
        province: provinceName,
        city: cityOf(node),
        district: node.depth >= 4 ? node.branchName : '',
        level: node.level,
        kind: node.kind,
        treePath: node.treePath,
        depth: node.depth,
        // 与聚合口径一致：remaining 即线上剩余额度
        remaining: node.onlineRemainQuota,
        onlineRemainQuota: node.onlineRemainQuota,
        offlineRemainQuota: node.offlineRemainQuota,
        total: node.totalQuota,
        limitPerPerson: node.personalMax || null,
        hasChildren: node.hasChildren,
        updateTime: node.updateTime,
        // 农行没有网点级预约直链，统一跳到公示页
        verifyUrl: BANK_CONFIG.exchangeInfoUrl
      })
    }

    for (const bucket of byProvince.values()) {
      // 明细按剩余量降序
      bucket.branches.sort((a, b) => b.remaining - a.remaining)
      bucket.provinceRemaining = bucket.remaining
      bucket.updatedAt = new Date().toISOString()
      results.push(bucket)
    }
  }

  results.sort((a, b) => b.remaining - a.remaining)

  return {
    results,
    totalRemaining: results.reduce((s, r) => s + r.remaining, 0),
    branchCount: results.reduce((s, r) => s + r.branches.length, 0),
    fetchedAt,
    // 树或目录命中缓存即视为缓存响应
    cached: catalogRes.cached || anyCached,
    stale: catalogRes.stale
  }
}

export function cacheStatus() {
  return {
    catalog: catalogCache.stats(),
    treeEntries: treeCache.size
  }
}

export function clearCache() {
  catalogCache.clear()
  treeCache.clear()
}
