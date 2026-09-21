<template>
  <div class="card">
    <div class="card-title">
      查询条件
      <el-tag v-if="healthText" :type="healthType" size="small" effect="plain">
        {{ healthText }}
      </el-tag>
    </div>

    <el-form :model="form" label-width="96px" label-position="right">
      <!-- 银行选择：单选 -->
      <el-form-item label="选择银行" required>
        <div class="bank-group">
          <div
            v-for="b in BANKS"
            :key="b.code"
            class="bank-card"
            :class="{
              active: form.bank === b.code,
              disabled: !b.implemented
            }"
            @click="selectBank(b)"
          >
            <span
              class="bank-dot"
              :style="{ background: b.implemented ? b.color : '#c8ccd4' }"
            ></span>
            <span class="bank-name">{{ b.name }}</span>
            <el-tooltip v-if="!b.implemented" :content="b.note" placement="top">
              <el-icon class="warn-icon"><Warning /></el-icon>
            </el-tooltip>
          </div>
        </div>
        <div class="tip">灰色银行暂未接入数据源，暂不可选</div>
      </el-form-item>

      <!-- 地区：省份必选，城市可选 -->
      <el-form-item label="省份">
        <el-select
          v-model="form.provinceCode"
          placeholder="不选则查询全国"
          filterable
          clearable
          style="width: 240px"
          @change="onProvinceChange"
        >
          <el-option v-for="p in REGIONS" :key="p.code" :label="p.name" :value="p.code" />
        </el-select>
        <el-tag v-if="geoLocated" size="small" type="success" effect="plain" class="geo-tag">
          已定位：{{ geoLocated }}{{ geoFrom ? `（${geoFrom}）` : '' }}
        </el-tag>
        <span class="tip">{{ provinceTip }}</span>
      </el-form-item>

      <el-form-item label="城市">
        <el-select
          v-model="form.cityCode"
          placeholder="不选则查询该省全部城市"
          filterable
          clearable
          :disabled="!form.provinceCode"
          style="width: 240px"
          @change="onCityChange"
        >
          <el-option v-for="c in cityOptions" :key="c.code" :label="c.name" :value="c.code" />
        </el-select>
        <el-tag v-if="cityAutoSelected" size="small" type="success" effect="plain" class="geo-tag">
          已自动选中
        </el-tag>
        <span class="tip">{{ cityTip }}</span>
      </el-form-item>

      <!-- 纪念币：随所选银行动态更新，支持多选 -->
      <el-form-item label="纪念币种类" required>
        <el-select
          v-model="form.coins"
          multiple
          collapse-tags
          collapse-tags-tooltip
          :max-collapse-tags="3"
          :placeholder="coinPlaceholder"
          filterable
          :loading="coinsLoading"
          :disabled="!form.bank || !bankCoins.length"
          style="width: 100%; max-width: 720px"
        >
          <el-option-group v-for="group in coinGroups" :key="group.label" :label="group.label">
            <el-option v-for="c in group.items" :key="c.code" :label="c.name" :value="c.code">
              <span>{{ c.name }}</span>
              <span class="option-meta">
                {{ c.totalRemaining != null ? `全国剩余 ${c.totalRemaining}` : c.faceValue }}
              </span>
            </el-option>
          </el-option-group>
        </el-select>
        <div class="quick-actions">
          <el-button
            link
            type="primary"
            size="small"
            :disabled="!bankCoins.length"
            @click="selectAllCoins"
          >
            全选
          </el-button>
          <el-button
            link
            type="primary"
            size="small"
            :disabled="!form.coins.length"
            @click="form.coins = []"
          >
            清空
          </el-button>
          <el-button link type="primary" size="small" :loading="coinsLoading" @click="loadCoins(true)">
            <el-icon><Refresh /></el-icon>
            刷新币种
          </el-button>
        </div>
        <div v-if="coinHint" class="tip">{{ coinHint }}</div>
      </el-form-item>

      <el-form-item label="轮询间隔">
        <el-input-number
          v-model="form.intervalSeconds"
          :min="3"
          :max="600"
          :step="1"
          controls-position="right"
          style="width: 150px"
        />
        <span class="tip">秒 / 次（最小 3 秒）</span>
      </el-form-item>

      <el-form-item label="查询选项">
        <el-checkbox v-model="form.onlyAvailable">仅保留有剩余库存的结果</el-checkbox>
        <el-checkbox v-model="form.notifySound">命中时播放提示音</el-checkbox>
        <el-checkbox v-model="form.notifyDesktop">命中时弹出系统通知</el-checkbox>
      </el-form-item>

      <el-form-item>
        <el-button
          v-if="!polling"
          type="danger"
          size="large"
          :loading="loading"
          @click="$emit('start')"
        >
          <el-icon><Search /></el-icon>
          开始查询
        </el-button>
        <el-button v-else type="warning" size="large" @click="$emit('stop')">
          <el-icon><VideoPause /></el-icon>
          停止轮询
        </el-button>
        <el-button size="large" :disabled="polling" @click="reset">重置条件</el-button>
        <el-button size="large" :disabled="polling || loading" @click="$emit('clear-cache')">
          <el-icon><Refresh /></el-icon>
          清缓存回源
        </el-button>
      </el-form-item>
    </el-form>
  </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { BANKS, BANK_MAP } from '@/data/banks'
import { REGIONS, getCities } from '@/data/regions'
import { buildCoinsByBank } from '@/data/coins'
import { matchProvinceCode, matchCityCode } from '@/utils/geoMatch'
import { fetchCoins, checkHealth, fetchGeoProvinceSmart } from '@/api/coin'

const props = defineProps({
  polling: { type: Boolean, default: false },
  loading: { type: Boolean, default: false }
})

const emit = defineEmits(['start', 'stop', 'clear-cache', 'update:form', 'bank-change'])

const form = reactive({
  // 银行单选，存单个编码；提交时仍以数组形式传给后端，保持接口兼容
  bank: 'ICBC',
  provinceCode: '',
  cityCode: '',
  coins: [],
  intervalSeconds: 10,
  onlyAvailable: true,
  notifySound: true,
  notifyDesktop: false
})

/** bankCode -> 币种数组 */
const coinsByBank = ref({})
const coinsLoading = ref(false)
const healthText = ref('')
const healthType = ref('info')
const coinHint = ref('')

/** 自动定位到的省份名（用于展示提示标签） */
const geoLocated = ref('')
/** 定位来源：浏览器直连 / 后端定位（便于排查定位为何失效） */
const geoFrom = ref('')
/** 城市是否为定位自动选中（仅用于提示，用户改动后即失效） */
const cityAutoSelected = ref(false)
/** 用户是否手动改过省份——改过之后就不再被自动定位覆盖 */
let provinceTouched = false

const cityOptions = computed(() => (form.provinceCode ? getCities(form.provinceCode) : []))

/** 当前所选银行下的币种 */
const bankCoins = computed(() => coinsByBank.value[form.bank] || [])

const coinGroups = computed(() => {
  const map = new Map()
  for (const c of bankCoins.value) {
    const key = c.category || '其他'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(c)
  }
  return [...map.entries()].map(([label, items]) => ({ label, items }))
})

const coinPlaceholder = computed(() => {
  if (!form.bank) return '请先选择银行'
  if (coinsLoading.value) return '正在获取币种…'
  if (!bankCoins.value.length) return '该银行暂无可查询币种'
  return '请选择一种或多种纪念币'
})

/**
 * 省份提示：农行数据需逐层下钻，全国范围只返回省级汇总。
 * 这里明确告知用户，选省份才能看到具体网点的剩余额度。
 */
const provinceTip = computed(() => {
  if (form.bank === 'ABC') {
    return '留空仅显示各省汇总；选择省份可查看该省各网点的剩余额度'
  }
  return '留空表示查询全国范围'
})

/** 城市提示：区分「定位自动选中」与「用户未选」两种状态 */
const cityTip = computed(() => {
  if (!form.provinceCode) return '请先选择省份'
  if (cityAutoSelected.value) return '已根据定位自动选中；清空则可查询该省全部城市'
  return '城市为可选项，留空表示查询所选省份下所有城市'
})

// ------------------------------------------------------------ 币种加载

async function loadCoins(manual = false) {
  coinsLoading.value = true
  if (manual) coinHint.value = ''
  try {
    const { banks } = await fetchCoins()
    coinsByBank.value = buildCoinsByBank(banks)

    // 当前银行是否拉到真实数据
    const target = banks.find((b) => b.bankCode === form.bank)
    if (target && !target.coins?.length) {
      coinHint.value = target.error
        ? `该银行数据源获取失败：${target.error}`
        : target.message || '该银行当前没有可查询的币种'
    } else {
      coinHint.value = ''
    }
  } catch (err) {
    console.warn('获取币种列表失败', err)
    // 接口不可用时退回本地兜底列表，保证界面仍可用
    coinsByBank.value = buildCoinsByBank([])
    coinHint.value = `获取币种列表失败：${err.message}`
  } finally {
    coinsLoading.value = false
  }
}

/** 切换银行：清空已选币种，重新拉取该银行的币种 */
async function selectBank(bank) {
  if (!bank.implemented) {
    ElMessage.warning(`${bank.name} 暂未接入数据源`)
    return
  }
  if (bank.code === form.bank) return

  form.bank = bank.code
  form.coins = []
  coinHint.value = ''

  // 切换后立即刷新币种，使列表与该银行对应
  await loadCoins()

  // 默认选中该银行下第一个可用币种
  const first = bankCoins.value.find((c) => c.available) || bankCoins.value[0]
  if (first) form.coins = [first.code]

  emit('bank-change', bank.code)
}

/** 兜底：本地列表变化时自动纠正已选币种 */
watch(bankCoins, (list) => {
  const valid = new Set(list.map((c) => c.code))
  const kept = form.coins.filter((c) => valid.has(c))
  if (kept.length !== form.coins.length) form.coins = kept
})

onMounted(async () => {
  // 自动定位省份：与币种加载并行，不阻塞界面渲染
  autoLocateProvince()

  // 探测后端可用性
  try {
    const health = await checkHealth()
    if (health?.status === 'up') {
      healthText.value = '后端已连接'
      healthType.value = 'success'
    } else if (health?.status === 'mock') {
      healthText.value = '模拟数据模式'
      healthType.value = 'warning'
    }
  } catch (err) {
    healthText.value = '后端未连接'
    healthType.value = 'danger'
    return
  }

  await loadCoins()

  // 默认选中第一个可用币种
  const first = bankCoins.value.find((c) => c.available) || bankCoins.value[0]
  if (first && !form.coins.length) form.coins = [first.code]
})

// ------------------------------------------------------------ 表单操作

function onProvinceChange() {
  // 用户手动改过省份后，不再让自动定位覆盖它
  provinceTouched = true
  geoLocated.value = ''
  geoFrom.value = ''
  cityAutoSelected.value = false
  form.cityCode = ''
}

/** 用户手动改过城市后，去掉「已自动选中」提示 */
function onCityChange() {
  cityAutoSelected.value = false
}

/**
 * 自动定位所在省份并选中（失败则静默保持不选）
 *
 * 定位走「浏览器直连优先 + 后端代理兜底」两级链路，
 * 因此本地开发环境（后端看到的是 127.0.0.1）同样可以定位成功。
 */
async function autoLocateProvince() {
  // 用户已经手动选过省份就不打扰
  if (provinceTouched || form.provinceCode) return

  try {
    const geo = await fetchGeoProvinceSmart()

    // 定位过程中用户可能已经手动选了，再次确认
    if (provinceTouched || form.provinceCode) return
    if (!geo?.located || !geo.province) return

    const provCode = matchProvinceCode(geo.province)
    if (!provCode) return

    form.provinceCode = provCode

    // 城市：能明确匹配到本省城市才选中；匹配不到就保持全省查询，
    // 宁可范围大一点，也不要把用户定位到错误的城市
    const cityCode = matchCityCode(provCode, geo.city)
    form.cityCode = cityCode
    cityAutoSelected.value = !!cityCode

    geoFrom.value = geo.provider === 'mir6-direct' ? '浏览器直连' : '后端定位'

    if (geo.city && cityCode) {
      geoLocated.value = `${geo.province} ${geo.city}`
    } else if (geo.city) {
      geoLocated.value = `${geo.province}（城市「${geo.city}」未匹配到，已按全省查询）`
    } else {
      geoLocated.value = geo.province
    }
  } catch (err) {
    // 定位属于增强功能，失败不影响正常使用
    console.warn('省份自动定位失败：', err?.message || err)
  }
}

function selectAllCoins() {
  form.coins = bankCoins.value.map((c) => c.code)
}

function reset() {
  form.bank = 'ICBC'
  form.provinceCode = ''
  form.cityCode = ''
  form.coins = []
  form.intervalSeconds = 10
  form.onlyAvailable = true
  form.notifySound = true
  form.notifyDesktop = false

  const first = bankCoins.value.find((c) => c.available) || bankCoins.value[0]
  if (first) form.coins = [first.code]

  // 重置后重新做一次自动定位
  provinceTouched = false
  geoLocated.value = ''
  geoFrom.value = ''
  cityAutoSelected.value = false
  autoLocateProvince()
}

/** 校验并提交 */
function submitCheck() {
  if (!form.bank) {
    ElMessage.warning('请选择银行')
    return false
  }
  if (!bankCoins.value.length) {
    ElMessage.warning(`${BANK_MAP[form.bank]?.name || '该银行'} 当前没有可查询的纪念币`)
    return false
  }
  if (!form.coins.length) {
    ElMessage.warning('请至少选择一种纪念币')
    return false
  }
  if (!form.intervalSeconds || form.intervalSeconds < 3) {
    ElMessage.warning('轮询间隔不得小于 3 秒')
    return false
  }
  return true
}

/** 对外暴露的提交数据：bank 转为数组以兼容后端接口 */
function getSubmitData() {
  return {
    banks: [form.bank],
    provinceCode: form.provinceCode,
    cityCode: form.cityCode,
    coins: [...form.coins],
    intervalSeconds: form.intervalSeconds,
    onlyAvailable: form.onlyAvailable,
    notifySound: form.notifySound,
    notifyDesktop: form.notifyDesktop
  }
}

watch(
  () => ({ ...form }),
  () => {
    emit('update:form', getSubmitData())
  },
  { deep: true, immediate: true }
)

defineExpose({ form, submitCheck, reset, loadCoins, getSubmitData })
</script>

<style scoped>
.bank-group {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.bank-card {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border: 1px solid #dcdfe6;
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.18s;
  background: #fff;
  user-select: none;
}

.bank-card:hover:not(.disabled) {
  border-color: #c9302c;
  box-shadow: 0 0 0 2px rgba(201, 48, 44, 0.08);
}

.bank-card.active {
  border-color: #c9302c;
  background: #fdeceb;
  box-shadow: 0 0 0 2px rgba(201, 48, 44, 0.12);
}

.bank-card.active .bank-name {
  color: #c9302c;
  font-weight: 600;
}

.bank-card.disabled {
  cursor: not-allowed;
  opacity: 0.55;
  background: #fafafa;
}

.bank-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.bank-name {
  font-size: 13px;
  color: #3a4150;
}

.warn-icon {
  color: #e6a23c;
  font-size: 13px;
}

.quick-actions {
  margin-top: 4px;
}

.tip {
  margin-left: 10px;
  font-size: 12px;
  color: #909399;
}

.geo-tag {
  margin-left: 10px;
}

.quick-actions + .tip {
  margin-left: 0;
}

.option-meta {
  float: right;
  color: #a8abb2;
  font-size: 12px;
  margin-left: 16px;
}
</style>
