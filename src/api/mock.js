import { getCities } from '@/data/regions'

/**
 * 模拟模式专用的币种表。
 * 独立于 src/data/coins.js —— 后者已改为完全依赖后端真实数据，
 * 这里保留一份假数据，仅用于 VITE_USE_MOCK=true 时的离线演示。
 */
export const MOCK_COINS = [
  { code: 'MOCK_HORSE_COIN', name: '【模拟】生肖马年纪念币', unit: '枚', category: '普通纪念币', total: 120000000 },
  { code: 'MOCK_HORSE_NOTE', name: '【模拟】生肖马年纪念钞', unit: '张', category: '纪念钞', total: 100000000 },
  { code: 'MOCK_PANDA', name: '【模拟】熊猫普制银币', unit: '枚', category: '贵金属纪念币', total: 10000000 }
]

const COIN_MAP = MOCK_COINS.reduce((acc, c) => {
  acc[c.code] = c
  return acc
}, {})

const getCoin = (code) => COIN_MAP[code] || null

/**
 * 模拟库存引擎
 * ------------------------------------------------------------------
 * 设计目标：让同一「银行 + 城市 + 币种」的库存在多次轮询之间具备
 * 连续性与真实感 —— 库存只会减少或维持不变（被他人预约走），
 * 偶尔有极小概率出现“补货”，且不同网点结构稳定。
 * ------------------------------------------------------------------
 */

/** 用字符串生成稳定的伪随机种子，保证同一组合每次生成的网点一致 */
function hashCode(str) {
  let h = 5381
  for (let i = 0; i < str.length; i++) {
    h = (h * 33) ^ str.charCodeAt(i)
  }
  return h >>> 0
}

/** 可复现的随机数生成器 */
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 库存状态缓存：key = bank|city|coin，value = { branches: [...], version } */
const stockCache = new Map()

const BRANCH_SUFFIX = [
  '营业部',
  '第一支行',
  '城东支行',
  '城西支行',
  '城南支行',
  '城北支行',
  '高新支行',
  '开发区支行',
  '中心支行',
  '解放路支行',
  '人民路支行',
  '新区支行'
]

function buildBranches(bankCode, cityCode, cityName, coinCode) {
  const coin = getCoin(coinCode)
  const seed = hashCode(`${bankCode}|${cityCode}|${coinCode}`)
  const rand = mulberry32(seed)

  const cityFactor = 0.55 + rand() * 0.9
  const scale = coin ? coin.total : 20000000
  const branchCount = 3 + Math.floor(rand() * 4)

  const branches = []
  for (let i = 0; i < branchCount; i++) {
    const suffix = BRANCH_SUFFIX[(Math.floor(rand() * BRANCH_SUFFIX.length) + i) % BRANCH_SUFFIX.length]
    const baseShare = (scale / 260000) * cityFactor * (0.5 + rand())
    // 约 22% 的网点初始即为 0，模拟热门网点已被约满
    const zeroOut = rand() < 0.22
    const total = Math.max(0, Math.round(zeroOut ? 0 : baseShare))
    const remaining = total
    branches.push({
      branchCode: `${bankCode}-${cityCode}-${i + 1}`,
      branchName: `${cityName}${suffix}`,
      address: `${cityName}${['中山', '建设', '人民', '解放', '长江', '和平', '朝阳', '锦江'][Math.floor(rand() * 8)]}路${Math.floor(rand() * 200) + 1}号`,
      phone: `0${Math.floor(rand() * 9) + 1}${String(Math.floor(rand() * 90000000) + 10000000).slice(0, 8)}`,
      total,
      remaining,
      // 预约额度上限（每人限约），模拟真实限购
      limitPerPerson: coin && coin.category === '普通纪念币' ? 20 : 5
    })
  }
  return branches
}

/** 每次轮询推动库存演化：大部分网点不变或减少，少量网点补货 */
function evolve(branches, rand) {
  return branches.map((b) => {
    const r = rand()
    let remaining = b.remaining

    if (remaining > 0 && r < 0.34) {
      // 被预约：批量扣减
      const minus = Math.max(1, Math.round(remaining * (0.02 + rand() * 0.16)))
      remaining = Math.max(0, remaining - minus)
    } else if (r > 0.965) {
      // 小概率补货
      remaining = Math.min(b.total, remaining + Math.round(rand() * 30) + 5)
    }
    return { ...b, remaining }
  })
}

/**
 * 生成一批库存记录
 * @param {{banks:string[], provinceCode:string, cityCode?:string, coins:string[]}} params
 * @returns {Array<object>}
 */
function generateStock(params) {
  const { banks, provinceCode, cityCode, coins } = params
  const cities = cityCode ? getCities(provinceCode).filter((c) => c.code === cityCode) : getCities(provinceCode)

  const results = []

  for (const bankCode of banks) {
    for (const city of cities) {
      for (const coinCode of coins) {
        if (!COIN_MAP[coinCode]) continue
        const key = `${bankCode}|${city.code}|${coinCode}`
        let entry = stockCache.get(key)

        if (!entry) {
          entry = {
            branches: buildBranches(bankCode, city.code, city.name, coinCode),
            rand: mulberry32(hashCode(key) ^ Date.now())
          }
          stockCache.set(key, entry)
        } else {
          entry.branches = evolve(entry.branches, entry.rand)
        }

        const totalRemaining = entry.branches.reduce((sum, b) => sum + b.remaining, 0)
        const totalAmount = entry.branches.reduce((sum, b) => sum + b.total, 0)

        results.push({
          bankCode,
          provinceCode,
          cityCode: city.code,
          cityName: city.name,
          coinCode,
          coinName: COIN_MAP[coinCode].name,
          unit: COIN_MAP[coinCode].unit,
          remaining: totalRemaining,
          total: totalAmount,
          branches: entry.branches.filter((b) => b.remaining > 0),
          updatedAt: new Date().toISOString()
        })
      }
    }
  }

  return results
}

/** 模拟网络延迟 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function mockQueryStock(params) {
  await delay(180 + Math.random() * 320)
  return {
    code: 0,
    message: 'success',
    requestId: `mock-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    queryTime: new Date().toISOString(),
    data: generateStock(params)
  }
}

/** 重置缓存，便于演示「重新开始」 */
export function resetMockCache() {
  stockCache.clear()
}
