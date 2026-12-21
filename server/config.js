import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'

let moduleDir
try {
  moduleDir = path.dirname(fileURLToPath(import.meta.url))
} catch {
  // pkg 将 ESM 转译为字节码时 import.meta.url 可能不可用
  moduleDir = process.cwd()
}
// 独立 exe（pkg 快照）下 import.meta.url 指向虚拟路径，无法定位真实资源，
// 因此允许通过 APP_ROOT_DIR 显式指定资源根目录；普通运行不受影响。
const rootDir = process.env.APP_ROOT_DIR
  ? path.resolve(process.env.APP_ROOT_DIR)
  : path.resolve(moduleDir, '..')

// 依次加载：项目根 .env -> 根 .env.local（后者覆盖前者）
dotenv.config({ path: path.join(rootDir, '.env') })
dotenv.config({ path: path.join(rootDir, '.env.local'), override: true })

const toInt = (v, fallback) => {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) ? n : fallback
}

const toBool = (v, fallback) => {
  if (v === undefined || v === '') return fallback
  return String(v).toLowerCase() === 'true'
}

export const config = {
  rootDir,

  server: {
    port: toInt(process.env.SERVER_PORT, 3001),
    host: process.env.SERVER_HOST || '127.0.0.1',
    // 生产模式下由后端直接托管前端构建产物
    serveStatic: toBool(process.env.SERVER_SERVE_STATIC, false),
    staticDir: process.env.APP_STATIC_DIR
      ? path.resolve(process.env.APP_STATIC_DIR)
      : path.join(rootDir, 'dist')
  },

  cors: {
    // 逗号分隔的白名单；* 表示允许全部
    origins: (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean)
  },

  cache: {
    // 源站数据缓存时长（毫秒），避免每次轮询都打到工行源站
    ttlMs: toInt(process.env.CACHE_TTL_MS, 5000),
    // 源站请求失败时的兜底过期时间
    staleTtlMs: toInt(process.env.CACHE_STALE_TTL_MS, 60000)
  },

  /**
   * 客户端 IP 归属地定位（用于自动选中用户所在省份）
   * providers 为数据源名称列表，按顺序尝试，任一成功即返回。
   * 可选值：pconline（太平洋电脑网，GBK）、baidu（百度企服）
   */
  geo: {
    enabled: toBool(process.env.GEO_ENABLED, true),
    providers: (process.env.GEO_PROVIDERS || 'pconline,baidu')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    timeoutMs: toInt(process.env.GEO_TIMEOUT_MS, 5000)
  },

  http: {
    timeoutMs: toInt(process.env.HTTP_TIMEOUT_MS, 12000),
    retries: toInt(process.env.HTTP_RETRIES, 2),
    userAgent:
      process.env.HTTP_USER_AGENT ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
  },

  /**
   * 银行数据源配置。
   * 新增一家银行 = 在这里加一项 + 在 adapters/ 下写一个适配器。
   */
  banks: {
    ICBC: {
      enabled: toBool(process.env.ICBC_ENABLED, true),
      label: '中国工商银行',
      // 币种名称与参数的权威来源（UTF-8）
      // 对应查询页面 https://jnb.icbc.com.cn/ICBCCOINWEBPC/#/amountQuery
      // 中的 coindata.cointype，例如 { "50": "江泽民诞辰100周年普通纪念币" }
      paramUrl:
        process.env.ICBC_PARAM_URL ||
        'https://static.jnb.icbc.com.cn/ICBC/ICBCCOIN/coinParamData.js',
      // 各省市网点额度数据（GBK）
      sourceUrl:
        process.env.ICBC_SOURCE_URL ||
        'https://static.jnb.icbc.com.cn/ICBC/ICBCCOIN/coinBookData_Cache.js',
      referer: process.env.ICBC_REFERER || 'https://jnb.icbc.com.cn/',
      encoding: 'gbk',
      // 预约页模板，占位符：{iepaNum} {brzo} {currType} {token}
      verifyUrlTemplate:
        process.env.ICBC_VERIFY_URL_TEMPLATE ||
        'https://jnb.icbc.com.cn/ICBCCOIN/outer/iepa_area{iepaNum}/pages/wYnnova1JzSGc4R3R?brzo={brzo}&currType={currType}&RmxCYmU0Z2ZN={token}',
      token: process.env.ICBC_TOKEN || 'uhsf4o4Sv6A0fdVG',
      // 各期次验证地址中的 token 可能不同，按 groupId 覆盖
      tokenOverrides: {
        '47': process.env.ICBC_TOKEN_47 || '',
        '48': process.env.ICBC_TOKEN_48 || ''
      },
      /**
       * groupId -> 币种信息的**静态兜底**。
       *
       * 正常情况下币种名称由 paramUrl 指向的文件动态提供，无需在此登记。
       * 仅当该文件抓取失败时才会用到这里，留空即可；
       * 若确有需要，格式为：
       *   '50': { code: 'ICBC_50', name: '币种名称', unit: '枚' }
       */
      groupMeta: {}
    },

    /**
     * 中国农业银行
     * 数据来自预约公示页 https://coin.abchina.com.cn/static/html/announcement.html
     *
     * 接口为三级结构：
     *   1. GET /issue/issues2                      发行计划列表
     *   2. GET /issue/{issueId}/products           该计划下的发行产品
     *   3. GET /announcement/{issueId}/{productId}[/{branchCode}]   公示数据
     *      不传 branchCode 返回「总行 + 各省级分行」；
     *      传 branchCode 返回该节点的直接子节点（含节点自身）
     */
    ABC: {
      enabled: toBool(process.env.ABC_ENABLED, true),
      label: '中国农业银行',
      // 接口基址（页面 JS 中变量 app 的值，拼接在站点根下）
      apiBase: process.env.ABC_API_BASE || 'https://coin.abchina.com.cn/normandy-ht-web',
      referer:
        process.env.ABC_REFERER ||
        'https://coin.abchina.com.cn/static/html/announcement.html',
      // 预约/兑换须知页
      exchangeInfoUrl:
        process.env.ABC_EXCHANGE_INFO_URL ||
        'https://coin.abchina.com.cn/static/html/exchangeinfopub.html',
      // 三级下钻的最大深度，防止异常数据导致的无限递归
      maxDepth: toInt(process.env.ABC_MAX_DEPTH, 4),
      // 下拉取时的每层并发数
      concurrency: toInt(process.env.ABC_CONCURRENCY, 8)
    },

    /**
     * 中国银行
     * 页面：https://cmcoins.boc.cn/BOC15_CoinSeller/welcome.html
     *
     * 接口（POST + JSON body）：
     *   1. /ocas-web/query/product
     *      body {}  → result.list[] 产品列表
     *   2. /ocas-web/query/pubInfo
     *      body { productId, queryType: '0' }                     → 各省汇总
     *      body { productId, queryType: '1', province: '河北省' }  → 该省网点明细
     *
     * 注意：
     *  - 该站点有 WAF，必须带 Origin / Referer / bfw-ctrl 等头，否则返回 403
     *  - 省份参数必须传中文名称（传编码会返回空明细）
     */
    BOC: {
      enabled: toBool(process.env.BOC_ENABLED, true),
      label: '中国银行',
      apiBase: process.env.BOC_API_BASE || 'https://cmcoins.boc.cn/ocas-web',
      origin: process.env.BOC_ORIGIN || 'https://cmcoins.boc.cn',
      referer:
        process.env.BOC_REFERER || 'https://cmcoins.boc.cn/BOC15_CoinSeller/welcome.html',
      // 公示查询页（用于跳转）
      exchangeInfoUrl:
        process.env.BOC_EXCHANGE_INFO_URL ||
        'https://cmcoins.boc.cn/BOC15_CoinSeller/welcome.html',
      // WAF 校验的额外请求头
      extraHeaders: {
        'X-Requested-With': 'XMLHttpRequest',
        'bfw-ctrl': 'json',
        agent: 'WEB15',
        version: '1.0',
        local: 'zh_CN'
      }
    }
  }
}

export default config
