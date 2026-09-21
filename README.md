# 纪念币剩余数量与地区查询

按「银行 + 地区 + 币种」持续轮询查询纪念币预约剩余数量，命中后自动播报提醒。

前端 Vue 3 + Vite + Element Plus，后端 Express 聚合各银行数据源，一条命令同时启动。

## 快速开始

```bash
npm install
npm run dev
```

- 前端页面：http://127.0.0.1:5173
- 后端接口：http://127.0.0.1:3001

`npm run dev` 会通过 `concurrently` 同时拉起前后端，前端以 `/coin-api` 前缀代理到后端，无需处理跨域。

## 功能

- **银行单选**：工、农、中已接入实时数据；建、交、邮储灰显不可选，不会静默失败
- **币种随银行动态更新**：切换银行后自动重新拉取该银行的币种，并清空历史选择，不存在跨行币种混淆
- **自动定位省份**：打开页面时根据客户端 IP 推断所在省份并自动选中，
  定位结果以标签形式提示；用户手动改过省份后不再覆盖
- **地区级联**：省份、城市均可选，留空逐级放宽（省份留空 = 全国，城市留空 = 全省）
- **多币种查询**：同一银行下可多选币种；币种列表由后端从各数据源动态识别，不写死期次
- **自定义轮询间隔**：3~600 秒，轮询中修改立即生效
- **条件变更立即重查**：轮询过程中改动银行/省市/币种，会立即按新条件查询，同时清空旧结果
- **持续轮询**：命中后不停止，新出现的"有货"组合才会播报，不重复打扰
- **命中播报**：提示音 + 页面弹窗 + 标签标题闪烁 + 可选系统桌面通知
- **结果展示**：**所有网点明细平铺直出，无需逐行展开**。
  列为 银行 / 纪念币 / 省份 / 城市 / 区县 / 网点名称 / 剩余数量，
  顶部统计条展示总剩余、覆盖城市数、网点数、查询时间与源站更新时间，
  支持按剩余数量排序
- **全国查询也会返回网点明细**：未选择省份时会逐省展开，
  但线上额度为 0 的分支会被整枝跳过，不会为了已知无货的地区浪费请求
- **「仅保留有剩余库存的结果」**：
  勾选（默认）只展示有货记录；取消勾选后会把剩余为 0 的记录也一并取回并展示
- **一键预约**：展开行内可直接跳转对应网点的官方预约页面
- **命中高亮**：本轮新命中行绿色闪烁
- **缓存与容错**：源站数据带 TTL 缓存与单飞合并，源站故障时降级返回陈旧数据并明确标注

## 后端设计

```
server/
├── index.js            # Express 服务与路由
├── config.js           # 全部配置（从 .env 读取，代码中无硬编码）
├── utils/http.js       # 带超时/重试的抓取（GET/POST）+ TTL 缓存 + 单飞合并
└── adapters/
    ├── index.js        # 银行适配器注册与跨银行聚合
    ├── icbc.js         # 工商银行：单次请求返回整棵树
    ├── abc.js          # 农业银行：需逐层下钻 + 额度剪枝
    └── boc.js          # 中国银行：单请求返回全省网点（POST + WAF 头）
```

### 相比原始 server.js 的改进

原实现是能跑的，但多处写死、容错较弱。本次重构处理了以下问题：

| 原实现 | 现状 |
|---|---|
| 端口 3000 写死 | 读取 `SERVER_PORT` |
| `token`、`referer`、源地址、URL 模板硬编码 | 全部外置到 `.env` |
| `groupId === "47" \|\| "48"` 三元判断 | 配置表映射 + 通用回退，源站改期次不会失效 |
| 只能查 ICBC | 适配器架构，新增银行不动主流程 |
| 依赖「children 为空数组」判定叶子 | 显式 `isLeaf` 判定（叶子节点第 6 位是地址而非数组） |
| 城市用 `includes` 单向匹配 | 双向模糊匹配，支持完整行政区名 |
| 每次请求都回源 | TTL 缓存 + 单飞合并，避免击穿与限流 |
| 无重试、无超时 | 超时 + 指数退避重试 + 陈旧数据兜底 |
| `eval` 直接执行远端代码 | 改用 `new Function` 缩小作用域 |
| CORS 全开且无 OPTIONS 处理 | 可配置白名单 + 正确处理预检 |
| 错误直接 500 抛文本 | 统一 `{ code, message, data }` 响应结构 |
| 无健康检查/无缓存管理 | `/api/health`、`/api/cache/status`、`/api/cache/clear` |

### 接口一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查、运行时长、银行列表 |
| GET | `/api/banks` | 已启用的银行 |
| GET | `/api/coins` | 可查询币种（按银行分组，含全国剩余量） |
| POST/GET | `/api/coin/stock` | 库存查询 |
| GET | `/api/cache/status` | 各银行缓存状态 |
| POST | `/api/cache/clear` | 清理缓存（含定位缓存），强制回源 |
| GET | `/api/geo/province` | 根据客户端 IP 定位所在省份 |

## IP 归属地定位（自动选中省份）

后端 `GET /api/geo/province` 读取客户端 IP 并查询归属地，前端据此自动选中省份。

**关键实现细节：**

1. **数据源需要兜底**：首选 `pconline`（响应快），但它对密集请求会返回 **503 限流**
   （实测连续请求第 2 次起就 503）。因此配置了 `mir6` 作为兜底，两者都返回中文省市名。

2. **需要节流**：出站定位请求串行排队，相邻请求至少间隔 300ms，避免冲击数据源。

3. **需要缓存**：定位结果按 IP 缓存 30 分钟（失败缓存 1 分钟），
   既解决限流也提升响应速度——实测首次约 690ms，命中缓存后约 1ms。

4. **内网 IP 直接短路**：`127.0.0.1` / `10.x` / `192.168.x` / `172.16~31.x` 等
   无法定位，直接返回未定位，不浪费请求。

5. **失败不影响使用**：定位失败时接口仍返回 `code: 0`，只是 `province` 为 `null`，
   前端保持不选中，用户可手动选择。

**省份名匹配**：不同数据源返回格式不一（`广东` / `广东省`），
前端统一去掉行政区后缀后双向比对，兼容 `内蒙古` / `内蒙古自治区` 这类差异。

> **本地开发注意**：浏览器访问 `127.0.0.1` 时客户端 IP 是内网地址，无法定位，
> 这是预期行为。可用 `GET /api/geo/province?ip=183.14.30.1` 指定公网 IP 调试。

**查询请求体：**

```json
{
  "banks": ["ICBC"],
  "coins": ["ZODIAC_HORSE"],
  "province": "四川省",
  "city": "宜宾市",
  "includeExhausted": false,
  "force": false
}
```

> 界面为银行单选，提交时统一包装成单元素数组（`banks: ["ICBC"]`），
> 后端接口仍支持多银行（会并发查询并合并结果），便于后续扩展批量对比查询。

`province` / `city` 传中文名称即可，留空表示不限。`coins` 留空表示查全部期次。

**查询响应（节选）：**

```json
{
  "code": 0,
  "data": {
    "results": [
      {
        "bankCode": "ICBC",
        "bankLabel": "中国工商银行",
        "coinCode": "ZODIAC_HORSE",
        "coinName": "生肖马年纪念币",
        "coinUnit": "枚",
        "groupId": "50",
        "province": "四川省",
        "city": "宜宾市",
        "remaining": 18,
        "total": 18,
        "branches": [
          {
            "branchName": "宜宾珙县支行",
            "district": "珙县",
            "address": "…",
            "phone": "",
            "remaining": 18,
            "total": 18,
            "verifyUrl": "https://jnb.icbc.com.cn/ICBCCOIN/outer/iepa_area16/…"
          }
        ]
      }
    ],
    "banks": [{ "bankCode": "ICBC", "ok": true, "fetchedAt": "…" }],
    "unsupportedBanks": [],
    "messages": [],
    "totalRemaining": 18,
    "branchCount": 1
  }
}
```

### 工商银行数据源解析

页面：`https://jnb.icbc.com.cn/ICBCCOINWEBPC/#/amountQuery`（Vue SPA）

该页面**加载两个数据文件**，二者配合使用：

**① `coinParamData.js`（UTF-8）—— 币种名称与参数的权威来源**

页面顶部标题和币种下拉框的内容都来自这里，因此**币种名称必须从这里动态读取**，
不能硬编码（否则源站换期次时会显示错误的币名）。

| 字段 | 含义 |
|---|---|
| `cointype` | `{"50": "江泽民诞辰100周年普通纪念币"}` 币种名称映射 |
| `coinTypeUnitStr` | `{"50": "枚"}` 单位（本身是 JSON 字符串，需二次解析） |
| `coinIssueSDate` / `coinIssueEDate` | 各期次预约开始 / 结束时间 |
| `exchsdates` / `exchedates` | 各期次兑换开始 / 结束时间 |
| `brbkamountcue` | 每人限购数量（如 `"120"`） |
| `UpdateTime` | 源站数据更新时间 |
| `typeArray` | `[["币种名称","50"]]` 名称映射（与 `cointype` 冗余） |

**② `coinBookData_Cache.js`（GBK）—— 各省市网点额度明细**

嵌套数组递归树，字段含义：

| 索引 | 含义 |
|---|---|
| 0 | 名称（省 / 市 / 区县 / 网点） |
| 3 | 分配总额度 |
| 4 | **剩余数量** |
| 5 | 总量 |
| 6 | 子节点数组；**叶子节点时为网点地址字符串** |
| 7 | 上级电话；**叶子节点时为 brzo 参数** |
| 8 | 上级编号；**叶子节点时为 iepaNum 参数** |

顶层结构 `bookArray_Cache = [[["50"], [节点…]]]`，其中 `"50"` 是期次 groupId。

> **groupId 会随发行批次变化**（本期为 `50`）。适配器从 `cointype` 的键动态获取期次列表，
> 再从 `coinBookData_Cache.js` 取对应额度，两边通过 groupId 关联，不做任何硬编码判断。

### 农业银行数据源解析

页面：`https://coin.abchina.com.cn/static/html/announcement.html`
接口基址：页面 JS 中 `var app = "/normandy-ht-web"`，即 `https://coin.abchina.com.cn/normandy-ht-web`

三级接口：

| 接口 | 说明 |
|---|---|
| `GET /issue/issues2` | 发行计划列表，返回 `[{ id: "I205", name, appBgnTime, appEndTime }]` |
| `GET /issue/{issueId}/products` | 该计划下的发行产品，返回 `[{ id, name, unit, personalMin, personalMax }]` |
| `GET /announcement/{issueId}/{productId}[/{branchCode}]` | 公示数据。不传 code 返回总行 + 省级；传 code 返回该节点的直接子节点 |

机构节点字段：

| 字段 | 含义 |
|---|---|
| `branchCode` / `branchName` | 机构编码 / 名称 |
| `treePath` | 从总行到当前节点的完整路径，如 `999999/229999/221000` |
| `hasBranchs` | `"1"` 表示还有下级可继续下钻 |
| `onlineRemainQuota` | **线上剩余额度**（汇总值，剪枝依据） |
| `offlineRemainQuota` | 线下剩余额度（汇总值，仅供展示） |
| `totalQuota` | 分配总额度（汇总值） |
| `onlineAppointedNumber` | 线上已预约数量（汇总值） |

> 页面表头为「分配总额度 / 线上已预约数量 / 线上剩余额度 / 线下已预约数量 / 线下剩余额度」。
> 每一行都是**该机构及其下级的汇总**，不是该层级自身分配到的量。
> 例如「四川省分行」一行显示的是全省总量。
>
> 项目以 `onlineRemainQuota` 作为唯一判断依据（农行可预约的就是线上额度），
> `offlineRemainQuota` 仅作展示参考。

机构树共 **5 层**：总行 → 省分行 → 市分行 → 支行 → 网点。
部分省份（如天津、海南）只有 4 层，因此深度上限设为 5 并做了自适应。

**与工行适配器的两个关键差异：**

1. **需要递归下钻**：工行一次请求返回整棵树，农行必须逐层请求。适配器用「广度优先 + 并发控制」展开，并按 `branchCode` 去重（下钻响应会重复带回上级节点）。

2. **必须防止父子重复计数**：农行上级节点也带额度，且额度等于下级之和。若不加处理，四川省会从真实的 1350 变成虚高的 6350（所有层级累加）。适配器的策略是：
   - 有真实下级的节点视为「汇总行」，其下级若可展示则丢弃汇总行
   - 下级全部为 0 时回退保留该节点（应对只有 4 层的省份）
   - 剩余额度取 `onlineRemainQuota + offlineRemainQuota`

> 农行公示数据为**预约结束后的历史公示**，更新频率低（`updateTime` 通常为预约截止当日）。因此查询农行得到的是「已约满」属正常现象，最新额度以官方渠道为准。

#### 性能优化：额度剪枝 + 按需展开 + 分层缓存

农行的额度数据必须**逐层下钻**（总行 → 省 → 市 → 支行 → 网点），
如果每次查询都遍历全国，会产生**上千次上游请求**（实测单次约 34 秒，前端必然超时）。

适配器做了四项优化：

**① 额度剪枝（最有效）**

依据字段：**`onlineRemainQuota`（线上剩余额度）**

该字段是**汇总值**——某节点的线上剩余额度等于其下所有机构之和。
例如「四川省分行」这一行的数字代表**全省线上剩余总量**，
而不是省级机构自身分配到的额度。

（已实测验证：四川省 `totalQuota` 121800 = 各市之和；自贡分行 4000 = 各支行之和）

因此剪枝判据非常可靠，且**每一层都适用**：

> 某节点 `onlineRemainQuota` = 0
> → 该节点及其下所有市 / 县 / 网点线上额度必然全为 0
> → 无需再发下钻请求，**整枝跳过**

**遍历范围**（两种模式都逐层下钻，区别只在剪枝）：

| 场景 | 行为 |
|---|---|
| 指定省份 | 先取顶层定位省份编码，仅展开该省 |
| 未指定省份（查全国） | 遍历**全部**省份，逐层下钻；额度为 0 的省份整枝跳过 |
| 取消勾选「仅保留有剩余库存」 | `includeExhausted=true` → 不剪枝，完整展开 |

这两点是配套的：查全国时若不逐层下钻，用户只能看到省级汇总数字而拿不到具体网点；
而不剪枝又会跑完整棵树。所以「逐层下钻 + 额度剪枝」同时生效。

实测（当前期次已全部约满）：

| 场景 | 耗时 | 结果 |
|---|---|---|
| 农行全国 + 剪枝 | **327ms** | 省级全为 0，整枝跳过 |
| 农行全国 + 不剪枝 | 7.1s | 23 省 **1709 个网点** |
| 中行全国 + 剪枝 | **358ms** | 跳过各省明细 |
| 中行全国 + 不剪枝 | 1.0s | 10 省 **616 个网点** |
| 单省（剪枝） | 180 ~ 600ms | — |

> **口径统一**：剪枝判断、结果筛选、数值聚合三处都使用 `onlineRemainQuota`，
> 界面展示的「剩余数量」即线上剩余额度，避免不同口径导致的数字矛盾。

**② 按需展开**：只展开目标省份分支，不再遍历全国
- 未指定省份 → 只取顶层（总行 + 23 个省级汇总），因为省级数据已足够回答「哪些省份有额度」
- 指定省份 → 才下钻该省，其它省份完全跳过

**③ 分层缓存**：以 `{币种}|{省份}|{剪枝模式}` 为 key 缓存已展开的机构树
- 换城市时命中同一棵省树，不重建
- 二次轮询直接复用

**④ 提高并发**：`ABC_CONCURRENCY` 默认 16

优化效果（单省查询）：

| 场景 | 优化前 | 剪枝后 |
|---|---|---|
| 广东省 | 2354ms | **190ms**（-92%） |
| 山东省 | 3158ms | **181ms**（-94%） |
| 浙江省 | 1662ms | **183ms**（-89%） |
| 四川省 | - | **522ms** |
| 不指定省份 | 34s | **133ms** |
| 二次查询 | - | ~6ms（缓存） |

> **`includeExhausted: true` 时不剪枝**，用于「查看全部网点」场景
> （此时会完整展开，耗时较长）。

> 因此：**查农行时建议选择具体省份**，这样才能看到网点明细；
> 不选省份只会显示各省汇总（界面上对这种情况有「选省看明细」的提示）。

**⚠️ 重要：农行服务器存在 TLS 兼容问题**

农行使用过时的 TLS 重协商机制，Node 18+ 内置的 OpenSSL 3.x 默认拒绝连接，报错：

```
SSL routines:final_renegotiate:unsafe legacy renegotiation disabled
```

因此项目**没有使用原生 `fetch`**，而是在 `server/utils/http.js` 中用 `node:https` 手动发起请求，
并开启 `SSL_OP_LEGACY_SERVER_CONNECT` 兼容该服务端：

```js
import crypto from 'node:crypto'
const LEGACY_SERVER_CONNECT = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT
// ...
https.request({ ..., secureOptions: LEGACY_SERVER_CONNECT })
```

原生 `fetch` 不支持 `secureOptions`，所以无法用它访问农行。
后续接入其它银行时，若遇到同样的报错，走同一个 `fetchBuffer()` 即可自动兼容。

### 中国银行数据源解析

页面：`https://cmcoins.boc.cn/BOC15_CoinSeller/welcome.html`
接口基址：页面 JS 中 `var urlPrefix = host + '/ocas-web/'`

接口为 **POST + JSON body**（注意与工行/农行的 GET 不同）：

| 接口 | 请求体 | 说明 |
|---|---|---|
| `POST /ocas-web/query/product` | `{}` | 产品列表 |
| `POST /ocas-web/query/pubInfo` | `{ productId, queryType: '0' }` | 各省汇总（`sectionSeg` 为省份名） |
| `POST /ocas-web/query/pubInfo` | `{ productId, queryType: '1', province: '河北省' }` | 该省网点明细（`bankName`） |

公示字段（来自页面模板 `informationQuery.ejs` 的表头绑定，已逐一核对）：

| 页面表头 | 字段 |
|---|---|
| 总分配数量 | `allNum` |
| 线上已预约数量 | `onlineNum` |
| **线上剩余数量** | **`onlineUnNum`** ← 剩余数量 |
| 线下已预约数量 | `outlineNum` |
| 线下剩余数量 | `outlineUnNum` |
| 已兑换数量 | `selledNum` |

汇总层字段：`allSum` / `onlineSum` / `onlineUnSum` / `selledSum` / `section`（机构名）/ `ctrDate`（数据更新时间）

**三个关键注意点：**

1. **必须带 `Origin` 头**。该站点有 WAF，缺少 `Origin` / `Referer` 会被直接拒绝（403 Forbidden），
   而静态 `.json` 资源却可以正常访问，很容易误判为"接口需要登录"。
   适配器已通过 `extraHeaders` 补齐 `X-Requested-With` / `bfw-ctrl` / `agent` / `version` / `local`。

2. **`province` 必须传中文省份名**。传编码（如 `130000`）会返回空明细，
   传名称（`河北省`）才正常。

3. **中行只承办部分省份**（本期 10 个：天津、河北、山西、辽宁、福建、河南、广西、西藏、甘肃、重庆）。
   查询其它省份返回空结果属正常，不是错误。

> **相比农行的优势**：中行 `queryType=1` 一次请求即返回该省**全部网点明细**（河北 203 个网点），
> 无需逐层下钻，因此响应很快（约 0.6 秒），也没有额度剪枝的必要。

### 接入新的银行

以建设银行为例（`src/data/banks.js` 中对应 `CCB`）：

1. 在 `server/config.js` 的 `banks` 中增加 `CCB` 配置项（接口基址、请求头、编码等）
2. 新建 `server/adapters/ccb.js`，导出两个函数：
   - `listCoins()` → `{ coins: [{ code, name, unit }] }`
   - `queryStock(params)` → `{ results: [...] }`
   - 可选：`cacheStatus()`、`clearCache()`
3. 在 `server/adapters/index.js` 的 `ADAPTERS` 中注册 `CCB: ccb`
4. 把前端 `src/data/banks.js` 中 `CCB` 的 `implemented` 改为 `true`
5. 在 `.env` 中加入 `CCB_ENABLED=true` 等配置

前端无需其他改动，多选、结果表格、播报逻辑都会自动适配。

`queryStock` 返回的 `results` 每项代表「某币种 + 某省份」的汇总，结构见上方接口一览；
`branches` 为该省下的网点明细。若新银行的数据是「一次请求返回整棵树」，
参考 `icbc.js`；若是「需要逐层下钻」，参考 `abc.js`。

## 轮询与数据刷新行为

这三个行为由 `src/composables/usePolling.js` 与 `src/App.vue` 共同实现：

### 1. 数据整体覆盖，不做拼接

每次后端返回都**整体替换** `rawList`，不做增量合并。
所以界面上看到的一定是本次请求的最新快照，不会残留上一次的条件或过期记录。

### 2. 条件变更立即重查，并清空旧数据

`App.vue` 用 `conditionKey`（银行 + 省市 + 币种 + 是否过滤空结果）做整体比较，
一旦变化就：清空结果 → 立即按新条件发起查询。

两个细节处理：

- **150ms 防抖**：切换银行时面板会先清空币种、再异步填入默认币种，
  期间会出现短暂的"空币种"中间态。防抖可合并掉这个中间态，避免发一次无效请求。
- **空条件不请求**：币种尚未加载完时不发起请求直接返回。

### 3. 竞态防护：慢的旧响应不会覆盖新数据

轮询器维护一个自增的 `generation` 版本号，每次停止或重新查询都会递增。
请求返回时通过 `isCurrent()` 校验：

```js
const res = await queryCoinStock(buildParams())
if (!isCurrent()) return   // 期间条件已变更 → 丢弃本次结果
```

这一层是必需的。条件变更会立刻发起新请求，但**新请求不一定先返回**——
网络波动时慢的旧响应可能后到，若不加校验就会把新数据覆盖掉。

### 4. 停止时强制复位 loading

`stop()` 在清定时器之外，显式把 `loading` 置为 `false`。

原因是：如果用户正好在**一次请求进行中**点击停止，
`tick()` 的 `finally` 里需要 `myGen === generation` 才复位 loading，
而此时 `generation` 已因 stop 递增，复位条件不再满足——
若不强制复位，"开始查询"按钮就会一直停留在加载状态。

## 币种列表的来源

界面上的币种**完全来自后端真实数据源**，不做本地硬编码：

- `src/data/coins.js` 中的 `COINS` 兜底列表默认为空数组
- 页面加载与切换银行时调用 `GET /api/coins`，后端逐个数据源识别实际可查期次
- 前端用 `buildCoinsByBank()` 把它整理成 `bankCode → 币种数组`，切换银行时直接取对应数组

这样设计是为了避免「界面上能选、实际查不到」的假币种。
若确实需要离线兜底项，可在 `COINS` 中按 `bankCode` 添加，
格式：`{ code, name, category, unit, faceValue, bankCode }`。

> 模拟模式（`VITE_USE_MOCK=true`）使用 `src/api/mock.js` 中独立的 `MOCK_COINS`，
> 与真实数据完全隔离，仅用于离线演示。

## 环境变量

见 `.env`，关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SERVER_PORT` | 3001 | 后端端口 |
| `VITE_USE_MOCK` | false | true 时前端走内置模拟数据，可离线演示 |
| `CACHE_TTL_MS` | 5000 | 源站数据缓存时长 |
| `CACHE_STALE_TTL_MS` | 60000 | 源站故障时陈旧数据兜底时长 |
| `HTTP_RETRIES` | 2 | 源站请求重试次数 |
| `CORS_ORIGINS` | * | 生产环境请改为具体域名 |
| `ICBC_ENABLED` | true | 是否启用工商银行数据源 |
| `ICBC_PARAM_URL` | - | 工行币种名称与参数文件（**币种名的权威来源**） |
| `ICBC_SOURCE_URL` | - | 工行网点额度数据文件 |
| `ICBC_TOKEN` | - | 工行预约链接 token，可在 `.env` 中替换而无需改代码 |
| `ABC_ENABLED` | true | 是否启用农业银行数据源 |
| `ABC_API_BASE` | - | 农行接口基址（对应页面 JS 中的 `app` 变量） |
| `ABC_MAX_DEPTH` | 5 | 农行机构树下钻最大深度 |
| `ABC_CONCURRENCY` | 16 | 农行每层并发请求数 |
| `BOC_ENABLED` | true | 是否启用中国银行数据源 |
| `BOC_API_BASE` | - | 中行接口基址（对应页面 JS 中的 `urlPrefix`） |
| `BOC_ORIGIN` | - | 中行 WAF 校验所需的 Origin，**缺失会 403** |
| `GEO_ENABLED` | true | 是否启用 IP 归属地定位（关闭后不自动选省份） |
| `GEO_PROVIDERS` | pconline,mir6 | 定位数据源，按顺序尝试 |
| `GEO_TIMEOUT_MS` | 5000 | 单个数据源超时 |

## 生产部署

```bash
npm run build
```

然后把 `.env` 中 `SERVER_SERVE_STATIC` 设为 `true`，`.env.local` 中设置 `CORS_ORIGINS` 为你的域名，执行 `npm run dev:server` 即可由后端同时托管前端静态文件与接口。

## 注意事项

- 轮询间隔建议不低于 10 秒。源站数据本身有更新延迟，过于频繁既无收益也易触发风控
- 提示音需页面有过点击交互后才能播放（浏览器自动播放策略），首次点击「开始查询」时已完成解锁
- 系统桌面通知需用户授权，未授权时自动降级为页面内通知
- 工行预约链接由源站参数拼装，token 有时效性，请在 `.env` 中按需更新
- 农行公示接口为**预约结束后的历史公示**，更新频率低，查询到「已约满」属正常现象
- 农行公示数据不含网点地址与电话，只有机构名称与层级
- 农行需要逐层下钻（单个省份约 10~30 次请求），已做并发控制与缓存，但仍建议轮询间隔不低于 30 秒
- 数据仅供参考，实际可预约额度以各银行官方渠道为准
