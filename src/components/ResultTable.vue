<template>
  <div class="card">
    <div class="card-title">
      查询结果
      <el-tag v-if="flatRows.length" type="info" size="small" effect="plain">
        共 {{ flatRows.length }} 条明细
      </el-tag>
      <el-tag v-if="availableCount" type="success" size="small" effect="dark">
        有货 {{ availableCount }} 条
      </el-tag>
      <el-tag v-if="stale" type="warning" size="small" effect="plain">
        使用缓存兜底数据
      </el-tag>
    </div>

    <el-alert
      v-if="bankErrors.length"
      type="warning"
      :closable="false"
      show-icon
      class="bank-alert"
    >
      <template #title>
        部分银行查询失败：{{ bankErrors.map((e) => e.bankCode).join('、') }}
      </template>
      <div v-for="e in bankErrors" :key="e.bankCode" class="bank-alert-line">
        {{ e.bankCode }}：{{ e.message }}
      </div>
    </el-alert>

    <!-- 结果统计条 -->
    <div v-if="flatRows.length" class="stat-bar">
      <div class="stat-item">
        <span class="stat-label">总剩余</span>
        <span class="stat-value">{{ totalRemaining.toLocaleString() }}</span>
        <span class="stat-unit">枚/张</span>
      </div>
      <el-divider direction="vertical" />
      <div class="stat-item">
        <span class="stat-label">覆盖城市</span>
        <span class="stat-value">{{ cityCount }}</span>
        <span class="stat-unit">个</span>
      </div>
      <el-divider direction="vertical" />
      <div class="stat-item">
        <span class="stat-label">网点数</span>
        <span class="stat-value">{{ branchCount }}</span>
        <span class="stat-unit">个</span>
      </div>
      <el-divider direction="vertical" />
      <div class="stat-item">
        <span class="stat-label">查询时间</span>
        <span class="stat-time">{{ formatTime(fetchedAt) }}</span>
      </div>
      <template v-if="dataUpdateTime">
        <el-divider direction="vertical" />
        <div class="stat-item">
          <span class="stat-label">源站更新</span>
          <span class="stat-time">{{ dataUpdateTime }}</span>
        </div>
      </template>
    </div>

    <!-- 平铺明细表：所有网点直接展示，无需展开 -->
    <el-table
      ref="tableRef"
      :data="flatRows"
      border
      stripe
      height="620"
      :row-class-name="rowClassName"
      empty-text="暂无数据，请设置条件后点击「开始查询」"
    >
      <el-table-column label="银行" width="140" fixed="left">
        <template #default="{ row }">
          <span class="bank-dot" :style="{ background: bankColor(row.bankCode) }"></span>
          {{ row.bankLabel || bankName(row.bankCode) }}
        </template>
      </el-table-column>

      <el-table-column prop="coinName" label="纪念币" min-width="170" show-overflow-tooltip />

      <el-table-column prop="provinceName" label="省份" width="110" show-overflow-tooltip />

      <el-table-column prop="cityName" label="城市" width="110" show-overflow-tooltip />

      <el-table-column prop="district" label="区县" width="120" show-overflow-tooltip>
        <template #default="{ row }">
          <span :class="{ 'stock-zero': !row.district }">{{ row.district || '—' }}</span>
        </template>
      </el-table-column>

      <el-table-column
        prop="branchName"
        label="网点名称"
        min-width="260"
        show-overflow-tooltip
      />

      <el-table-column
        label="剩余数量"
        width="140"
        align="right"
        sortable
        :sort-method="(a, b) => a.remaining - b.remaining"
        fixed="right"
      >
        <template #default="{ row }">
          <span :class="row.remaining > 0 ? 'stock-num' : 'stock-zero'">
            {{ row.remaining.toLocaleString() }}
          </span>
          <span class="unit">{{ row.unit }}</span>
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>

<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { BANK_MAP } from '@/data/banks'

const props = defineProps({
  rows: { type: Array, default: () => [] },
  hitIds: { type: Array, default: () => [] },
  bankErrors: { type: Array, default: () => [] },
  fetchedAt: { type: String, default: '' },
  stale: { type: Boolean, default: false },
  /** 源站数据更新时间 */
  dataUpdateTime: { type: String, default: '' }
})

const tableRef = ref(null)

/**
 * 把后端「一行一城市」的聚合结果**平铺**成网点级明细。
 *
 * 这样查询结果直接展示所有网点，不需要用户逐行展开。
 *  - 有 branches 的行 → 每个网点一行
 *  - 无 branches 的行（如农行未指定省份时的省级汇总）→ 仍保留一行，
 *    网点相关字段留空，避免这类数据被完全隐藏
 */
const flatRows = computed(() => {
  const out = []

  for (const r of props.rows) {
    const aggKey = `${r.bankCode}|${r.cityName}|${r.coinCode}`
    const common = {
      _aggKey: aggKey,
      bankCode: r.bankCode,
      bankLabel: r.bankLabel,
      coinName: r.coinName,
      unit: r.unit || '枚',
      provinceName: r.provinceName
    }

    if (r.branches?.length) {
      for (const b of r.branches) {
        out.push({
          ...common,
          _id: `${aggKey}|${b.branchCode || b.branchName}`,
          cityName: b.city || r.cityName || '',
          district: b.district || '',
          branchName: b.branchName || '—',
          remaining: b.remaining ?? 0
        })
      }
    } else {
      // 无网点明细：保留该行，网点名标注为汇总口径，避免数据被隐藏
      out.push({
        ...common,
        _id: aggKey,
        cityName: r.cityName || '',
        district: '',
        branchName: '（省级汇总，未包含网点明细）',
        remaining: r.remaining ?? 0
      })
    }
  }

  // 默认按剩余量降序，有货的排在最前
  return out.sort((a, b) => b.remaining - a.remaining)
})

const availableCount = computed(() => flatRows.value.filter((r) => r.remaining > 0).length)
const totalRemaining = computed(() => props.rows.reduce((s, r) => s + (r.remaining || 0), 0))
const cityCount = computed(
  () => new Set(flatRows.value.map((r) => r.cityName).filter(Boolean)).size
)
const branchCount = computed(() => props.rows.reduce((s, r) => s + (r.branches?.length || 0), 0))

function bankName(code) {
  return BANK_MAP[code]?.name || code
}

function bankColor(code) {
  return BANK_MAP[code]?.color || '#909399'
}

function formatTime(iso) {
  if (!iso) return '-'
  const d = new Date(iso)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 命中高亮：按聚合 key 匹配，同一城市下所有网点一起闪 */
function rowClassName({ row }) {
  return props.hitIds.includes(row._aggKey) ? 'row-hit' : ''
}

// 数据变化后重算列宽，避免平铺后固定列错位
watch(
  () => flatRows.value.length,
  () => nextTick(() => tableRef.value?.doLayout())
)

defineExpose({ tableRef })
</script>

<style scoped>
.stat-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  margin-bottom: 12px;
  background: #f8f9fc;
  border-radius: 8px;
  border: 1px solid #eef0f5;
  flex-wrap: wrap;
}

.stat-item {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.stat-label {
  font-size: 12px;
  color: #7c8496;
}

.stat-value {
  font-size: 18px;
  font-weight: 700;
  color: #1f2430;
  font-family: 'Consolas', monospace;
}

.stat-unit {
  font-size: 12px;
  color: #9aa1b0;
}

.stat-time {
  font-size: 13px;
  color: #3a4150;
  font-family: 'Consolas', monospace;
}

.bank-alert {
  margin-bottom: 12px;
}

.bank-alert-line {
  font-size: 12px;
  line-height: 1.7;
}

.bank-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
  vertical-align: middle;
}

.unit {
  font-size: 12px;
  color: #9aa1b0;
  margin-left: 3px;
}
</style>
