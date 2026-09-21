import axios from 'axios'
import { ElMessage } from 'element-plus'
import { mockQueryStock, MOCK_COINS } from './mock'

/**
 * 纪念币库存查询 —— 前端接口层
 * ------------------------------------------------------------------
 * 默认请求本地后端服务（server/），由后端负责抓取与解析各银行数据。
 * VITE_USE_MOCK=true 时走内置模拟数据，便于离线演示。
 * ------------------------------------------------------------------
 */

const USE_MOCK = String(import.meta.env.VITE_USE_MOCK ?? 'false') === 'true'
const BASE_URL = import.meta.env.VITE_API_BASE || '/coin-api'

/**
 * 超时设置为 60 秒。
 * 原因：农行数据需逐层下钻，单省首次展开约 2~3 秒，
 * 但网络抖动或首次冷启动时可能更长，需要留足余量。
 */
const http = axios.create({ baseURL: BASE_URL, timeout: 60000 })

http.interceptors.response.use(
  (res) => {
    const body = res.data
    // 后端统一返回 { code, message, data }
    if (body && typeof body === 'object' && 'code' in body) {
      if (body.code !== 0) {
        return Promise.reject(new Error(body.message || '接口返回异常'))
      }
      return body
    }
    return body
  },
  (err) => {
    const msg =
      err?.response?.data?.message ||
      (err.code === 'ECONNABORTED' ? '请求超时，后端服务可能未启动' : '') ||
      err.message ||
      '网络请求失败'
    return Promise.reject(new Error(msg))
  }
)

/**
 * 查询纪念币库存
 * @param {{
 *   banks: string[],
 *   coins: string[],
 *   province?: string,
 *   city?: string,
 *   includeExhausted?: boolean,
 *   force?: boolean
 * }} params
 * @returns {Promise<{ list: Array<object>, banks: Array<object>, queryTime: string }>}
 */
export async function queryCoinStock(params) {
  if (USE_MOCK) {
    const res = await mockQueryStock({
      banks: params.banks,
      provinceCode: params.provinceCode,
      cityCode: params.cityCode,
      coins: params.coins
    })
    return { list: res.data, banks: [], queryTime: res.queryTime }
  }

  const body = await http.post('/api/coin/stock', {
    banks: params.banks || [],
    coins: params.coins || [],
    province: params.province || '',
    city: params.city || '',
    includeExhausted: !!params.includeExhausted,
    force: !!params.force
  })

  const payload = body.data || {}

  return {
    list: flattenResults(payload.results || []),
    banks: payload.banks || [],
    // 币种级元信息
    limitPerPerson: payload.limitPerPerson ?? null,
    dataUpdateTime: payload.dataUpdateTime || '',
    queryTime: body.queryTime
  }
}

/**
 * 把后端「一行一城市」的结果展平为前端表格所需结构。
 * 后端每行代表「某银行 + 某币种 + 某城市」的汇总，网点明细在 branches 中。
 */
function flattenResults(results) {
  return results.map((r) => ({
    bankCode: r.bankCode,
    bankLabel: r.bankLabel,
    coinCode: r.coinCode,
    coinName: r.coinName,
    unit: r.coinUnit || '枚',
    groupId: r.groupId,
    provinceName: r.province,
    cityName: r.city,
    remaining: r.remaining,
    cityRemaining: r.cityRemaining,
    total: r.total,
    // 币种级参数（工行来自 coinParamData.js）
    limitPerPerson: r.limitPerPerson ?? null,
    appBgnTime: r.appBgnTime || '',
    appEndTime: r.appEndTime || '',
    excBgnTime: r.excBgnTime || '',
    excEndTime: r.excEndTime || '',
    branches: (r.branches || []).map((b) => ({
      branchCode: b.branchCode || b.branchName,
      branchName: b.branchName,
      address: b.address,
      phone: b.phone,
      district: b.district,
      province: b.province,
      city: b.city,
      remaining: b.remaining,
      total: b.total,
      verifyUrl: b.verifyUrl,
      limitPerPerson: b.limitPerPerson ?? r.limitPerPerson ?? null,
      updateTime: b.updateTime || '',
      hasChildren: b.hasChildren
    })),
    updatedAt: r.updatedAt || new Date().toISOString()
  }))
}

/** 查询后端支持的可查询币种（按银行分组） */
export async function fetchCoins() {
  if (USE_MOCK) {
    // 模拟模式下返回本地假币种，供离线演示
    return {
      banks: [
        {
          bankCode: 'ICBC',
          bankLabel: '中国工商银行',
          supported: true,
          coins: MOCK_COINS.map((c) => ({
            code: c.code,
            name: c.name,
            unit: c.unit,
            totalRemaining: null
          }))
        },
        {
          bankCode: 'ABC',
          bankLabel: '中国农业银行',
          supported: true,
          coins: MOCK_COINS.slice(0, 1).map((c) => ({
            code: c.code,
            name: c.name,
            unit: c.unit,
            totalRemaining: null
          }))
        }
      ]
    }
  }
  const body = await http.get('/api/coins')
  return { banks: body.data || [] }
}

/** 查询后端已启用的银行 */
export async function fetchBanks() {
  if (USE_MOCK) return []
  const body = await http.get('/api/banks')
  return body.data || []
}

/** 后端健康检查 */
export async function checkHealth() {
  if (USE_MOCK) return { status: 'mock' }
  const body = await http.get('/api/health')
  return body.data
}

/**
 * 根据客户端 IP 定位所在省份（用于自动选中省份）
 * 定位失败是正常情况（内网 IP、数据源不可用），调用方需容错处理
 */
export async function fetchGeoProvince() {
  if (USE_MOCK) return { province: null, located: false, reason: 'mock' }
  const body = await http.get('/api/geo/province')
  return body.data || { province: null, located: false }
}

export function notifyError(err) {
  ElMessage.error(err?.message || '查询失败，请稍后重试')
}

export { USE_MOCK }
