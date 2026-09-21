import { REGIONS, getCities } from '../data/regions.js'

/**
 * 定位结果的行政区名称匹配
 * ------------------------------------------------------------------
 * 各定位数据源返回的名称写法不统一，与本地 regions.js 的命名存在差异：
 *
 *   省份：广东 / 广东省 / 内蒙古 / 内蒙古自治区
 *   城市：成都 / 成都市 / 延边 / 延边州 / 延边朝鲜族自治州
 *
 * 这里统一做归一化（去掉行政区划后缀与民族名）后再比对，
 * 避免因为写法差异导致定位结果匹配不上、选择框始终为空。
 *
 * 抽成独立模块而非写在组件内，是为了能直接单元测试。
 */

/**
 * 民族名。用于把「延边朝鲜族自治州」这类名称还原成核心地名「延边」。
 *
 * 必须逐个列出而不是用 `[\u4e00-\u9fa5]+族+自治州` 这种通配写法——
 * 通配会贪婪地连地名一起吃掉（「延边朝鲜族自治州」整个变成空串）。
 */
const ETHNIC =
  /壮族|回族|朝鲜族|藏族|羌族|彝族|苗族|侗族|傣族|白族|哈尼族|土家族|布依族|傈僳族|拉祜族|佤族|景颇族|柯尔克孜|哈萨克|蒙古族|满族|瑶族|黎族|畲族|高山族|水族|东乡族|土族|达斡尔族|仫佬族|锡伯族|仡佬族|怒族|乌孜别克族|俄罗斯族|鄂温克族|德昂族|保安族|裕固族|京族|塔塔尔族|独龙族|鄂伦春族|赫哲族|门巴族|珞巴族|基诺族|维吾尔/g

/** 去掉省 / 市级名称中的行政区划后缀与民族名，只保留核心地名 */
const normalize = (s) =>
  String(s)
    .replace(/特别行政区/g, '')
    // 顺序很重要：先把「自治州 / 自治县」摘掉（留下「延边朝鲜族」），
    // 再逐段去掉民族名，最后才去尾部行政区划后缀
    .replace(/自治[州县]/g, '')
    .replace(ETHNIC, '')
    .replace(/地区$|盟$|林区$|省$|市$|州$|县$|区$/g, '')
    .trim()

/**
 * 省份名 → 省级编码
 * 匹配不到时返回空字符串（调用方应保持不选中，而不是猜一个）
 */
export function matchProvinceCode(name) {
  if (!name) return ''

  const target = normalize(name)
  if (!target) return ''

  // 1. 归一化后完全相等
  let hit = REGIONS.find((p) => normalize(p.name) === target)
  if (hit) return hit.code

  // 2. 双向包含（应对「内蒙古」vs「内蒙古自治区」这类差异）
  hit = REGIONS.find((p) => {
    const b = normalize(p.name)
    return b && (b.includes(target) || target.includes(b))
  })
  return hit?.code || ''
}

/**
 * 城市名 → 城市编码
 *
 * 只在**指定省份**的城市列表内查找，避免出现「四川省 + 哈尔滨市」这类跨省错配。
 * 匹配不到返回空字符串，此时应保持全省查询——宁可范围大，也不要定位到错误城市。
 */
export function matchCityCode(provinceCode, cityName) {
  if (!provinceCode || !cityName) return ''

  const cities = getCities(provinceCode)
  if (!cities.length) return ''

  const target = normalize(cityName)
  if (!target) return ''

  // 1. 归一化后完全相等
  let hit = cities.find((c) => normalize(c.name) === target)
  if (hit) return hit.code

  // 2. 双向包含（应对「延边州」vs「延边朝鲜族自治州」这类简写）
  hit = cities.find((c) => {
    const b = normalize(c.name)
    return b && (b.includes(target) || target.includes(b))
  })
  return hit?.code || ''
}
