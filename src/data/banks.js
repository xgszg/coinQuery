/**
 * 承办纪念币预约兑换的六大国有商业银行
 * code 与后端 config.banks 的键保持一致
 */

export const BANKS = [
  {
    code: 'ICBC',
    name: '中国工商银行',
    short: '工商银行',
    color: '#c0392b',
    implemented: true,
    note: '已接入实时数据'
  },
  {
    code: 'ABC',
    name: '中国农业银行',
    short: '农业银行',
    color: '#1a7a45',
    implemented: true,
    note: '已接入实时数据'
  },
  {
    code: 'BOC',
    name: '中国银行',
    short: '中国银行',
    color: '#b12a32',
    implemented: true,
    note: '已接入实时数据'
  },
  {
    code: 'CCB',
    name: '中国建设银行',
    short: '建设银行',
    color: '#1c4e9c',
    implemented: false,
    note: '数据源待接入'
  },
  {
    code: 'BOCOM',
    name: '交通银行',
    short: '交通银行',
    color: '#0f5aa8',
    implemented: false,
    note: '数据源待接入'
  },
  {
    code: 'PSBC',
    name: '中国邮政储蓄银行',
    short: '邮储银行',
    color: '#1f7a3d',
    implemented: false,
    note: '数据源待接入'
  }
]

export const BANK_MAP = BANKS.reduce((acc, b) => {
  acc[b.code] = b
  return acc
}, {})

export function getBankName(code) {
  return BANK_MAP[code]?.name || code
}

/** 已接入数据源的银行 */
export function getImplementedBanks() {
  return BANKS.filter((b) => b.implemented)
}
