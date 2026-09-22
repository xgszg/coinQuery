/**
 * 把后端返回的「按银行分组的币种」整理成 bankCode -> 币种数组 的映射。
 *
 * 说明：
 *  - 后端 /api/coins 返回形如 [{ bankCode, bankLabel, coins: [...] }, ...]
 *  - 币种完全以后端真实数据源为准，本地不做任何硬编码或兜底，
 *    避免出现「界面上能选、实际查不到」的假币种
 *  - 银行切换时直接取对应数组，不会出现「选了农行却列出工行币种」的问题
 */
export function buildCoinsByBank(remoteBanks = []) {
  const byBank = {}

  for (const bank of remoteBanks) {
    // 按 code 去重，防止后端同一币种重复下发
    const bucket = new Map()

    for (const coin of bank.coins || []) {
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

    byBank[bank.bankCode] = [...bucket.values()]
  }

  return byBank
}
