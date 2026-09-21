/**
 * 纪念币目录（兜底列表）
 *
 * 设计取舍：
 *  - 币种列表**完全以后端真实数据为准**（后端会从各银行数据源动态识别期次）
 *  - 此处默认留空，避免出现「界面上能选、实际查不到」的假币种
 *  - 若确实需要在接口不可用时提供离线兜底项，可在此按 bankCode 添加，
 *    格式：{ code, name, category, unit, faceValue, bankCode }
 */
export const COINS = []

export const COIN_MAP = COINS.reduce((acc, c) => {
  acc[c.code] = c
  return acc
}, {})

export function getCoinName(code) {
  return COIN_MAP[code]?.name || code
}

export function getCoin(code) {
  return COIN_MAP[code] || null
}

/**
 * 把后端返回的「按银行分组的币种」整理成 bankCode -> 币种数组 的映射。
 *
 * 说明：
 *  - 后端 /api/coins 返回形如 [{ bankCode, bankLabel, coins: [...] }, ...]
 *  - 本地 COINS 仅作为该银行未接入或接口不可用时的兜底展示
 *  - 银行切换时直接取对应数组，不会出现「选了农行却列出工行币种」的问题
 */
export function buildCoinsByBank(remoteBanks = []) {
  const map = new Map()

  // 1. 先放入本地兜底列表（按 bankCode 归类）
  for (const c of COINS) {
    const bank = c.bankCode || 'OTHER'
    if (!map.has(bank)) map.set(bank, new Map())
    map.get(bank).set(c.code, { ...c })
  }

  // 2. 用后端返回的真实数据覆盖/补充
  for (const bank of remoteBanks) {
    if (!map.has(bank.bankCode)) map.set(bank.bankCode, new Map())
    const bucket = map.get(bank.bankCode)

    for (const coin of bank.coins || []) {
      const exists = bucket.get(coin.code)
      if (exists) {
        Object.assign(exists, {
          groupId: coin.groupId,
          unit: coin.unit || exists.unit,
          totalRemaining: coin.totalRemaining,
          issueId: coin.issueId,
          productId: coin.productId,
          appBgnTime: coin.appBgnTime,
          appEndTime: coin.appEndTime,
          available: true
        })
      } else {
        bucket.set(coin.code, {
          code: coin.code,
          name: coin.name,
          category: '其他',
          unit: coin.unit || '枚',
          faceValue: '',
          bankCode: bank.bankCode,
          groupId: coin.groupId,
          issueId: coin.issueId,
          productId: coin.productId,
          appBgnTime: coin.appBgnTime,
          appEndTime: coin.appEndTime,
          totalRemaining: coin.totalRemaining,
          available: true
        })
      }
    }
  }

  // 3. 转成普通对象：{ ICBC: [...], ABC: [...] }
  const out = {}
  for (const [bankCode, bucket] of map.entries()) {
    out[bankCode] = [...bucket.values()]
  }
  return out
}

/** 取某银行下的币种列表（兼容旧调用） */
export function mergeCoins(remoteBanks = []) {
  const byBank = buildCoinsByBank(remoteBanks)
  const seen = new Set()
  const out = []
  for (const list of Object.values(byBank)) {
    for (const c of list) {
      if (seen.has(c.code)) continue
      seen.add(c.code)
      out.push(c)
    }
  }
  return out
}
