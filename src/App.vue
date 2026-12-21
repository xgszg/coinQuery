<template>
  <div class="page">
    <header class="app-header">
      <div>
        <h1>纪念币剩余数量与地区查询</h1>
        <div class="sub">
          支持工、农、中、建、交、邮储六大行 · 按省份城市查询 · 持续轮询自动盯盘
        </div>
      </div>
      <div class="header-right">
        <el-tag type="success" effect="dark" size="small">实时数据模式</el-tag>
        <div class="clock">{{ nowText }}</div>
      </div>
    </header>

    <main class="container">
      <QueryPanel
        ref="panelRef"
        :polling="polling"
        :loading="loading"
        @start="handleStart"
        @stop="handleStop"
        @clear-cache="handleClearCache"
        @update:form="handleFormUpdate"
      />

      <!-- 轮询状态条 -->
      <div v-if="polling" class="card poll-card">
        <div class="poll-left">
          <span class="pulse-dot"></span>
          <span class="poll-text">
            正在轮询查询，每 <b>{{ queryForm.intervalSeconds }}</b> 秒一次
          </span>
          <el-tag size="small" type="info" effect="plain"
            >已执行 {{ tickCount }} 次</el-tag
          >
          <el-tag v-if="lastTickAt" size="small" type="info" effect="plain">
            上次 {{ lastTickText }}
          </el-tag>
          <el-tag v-if="loading" size="small" type="warning" effect="plain"
            >查询中…</el-tag
          >
          <el-tag
            v-if="failStreak >= 3"
            size="small"
            type="danger"
            effect="dark"
          >
            连续失败 {{ failStreak }} 次
          </el-tag>
        </div>
        <div class="poll-right">
          <el-tag v-if="availableCount" type="success" effect="dark">
            当前有货 {{ availableCount }} 条
          </el-tag>
          <el-tag v-else type="info" effect="plain">暂无有货记录</el-tag>
          <el-button size="small" type="warning" plain @click="handleStop"
            >停止</el-button
          >
        </div>
      </div>

      <ResultTable
        :rows="tableRows"
        :hit-ids="hitIds"
        :bank-errors="bankErrors"
        :fetched-at="fetchedAt"
        :stale="stale"
        :data-update-time="dataUpdateTime"
      />

      <footer class="footer">
        <span>数据仅供参考，实际可预约额度以各银行官方渠道为准。</span>
        <span>接口地址：{{ apiBase }}</span>
      </footer>
    </main>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onUnmounted, watch } from "vue";
import { ElMessage } from "element-plus";
import axios from "axios";
import QueryPanel from "@/components/QueryPanel.vue";
import ResultTable from "@/components/ResultTable.vue";
import { usePolling } from "@/composables/usePolling";
import {
  unlockAudio,
  playBeep,
  requestDesktopPermission,
  sendDesktopNotification,
  showHitNotification,
  flashTitle,
  stopFlashTitle,
} from "@/composables/useNotify";
import { queryCoinStock, notifyError } from "@/api/coin";
import { getCities, PROVINCE_MAP } from "@/data/regions";

const apiBase = import.meta.env.VITE_API_BASE || "/coin-api";

const panelRef = ref(null);
const {
  polling,
  loading,
  tickCount,
  lastTickAt,
  start,
  stop,
  refetchNow,
  setInterval: setPollingInterval,
} = usePolling();

const queryForm = reactive({
  banks: [],
  provinceCode: "",
  cityCode: "",
  coins: [],
  intervalSeconds: 10,
  onlyAvailable: true,
  notifySound: true,
  notifyDesktop: false,
});

/**
 * 查询条件指纹：银行 / 省市 / 币种 / 是否过滤空结果。
 * 轮询中一旦它发生变化，就立即按新条件重查。
 */
const conditionKey = computed(() =>
  JSON.stringify([
    queryForm.banks,
    queryForm.provinceCode,
    queryForm.cityCode,
    queryForm.coins,
    queryForm.onlyAvailable,
  ]),
);

const rawList = ref([]);
const hitIds = ref([]);
const bankErrors = ref([]);
const fetchedAt = ref("");
const stale = ref(false);
const dataUpdateTime = ref("");
const failStreak = ref(0);
const nowText = ref("");
const lastTickText = ref("");

let clockTimer = null;

/** 命中高亮的清除定时器 */
let hitHighlightTimer = null;

const availableCount = computed(
  () => rawList.value.filter((r) => r.remaining > 0).length,
);

const tableRows = computed(() => {
  const list = queryForm.onlyAvailable
    ? rawList.value.filter((r) => r.remaining > 0)
    : rawList.value;
  return [...list].sort((a, b) => b.remaining - a.remaining);
});

function keyOf(item) {
  return `${item.bankCode}|${item.cityName}|${item.coinCode}`;
}

function updateClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  nowText.value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  if (lastTickAt.value) {
    const s = Math.floor((Date.now() - lastTickAt.value.getTime()) / 1000);
    lastTickText.value = s < 60 ? `${s} 秒前` : `${Math.floor(s / 60)} 分钟前`;
  }
}

onMounted(() => {
  updateClock();
  clockTimer = setInterval(updateClock, 1000);
});

onUnmounted(() => {
  clearInterval(clockTimer);
  stop();
  stopFlashTitle();
});

/** 轮询过程中用户修改间隔，只需调整计时，无需重查 */
watch(
  () => panelRef.value?.form?.intervalSeconds,
  (sec) => {
    if (polling.value && sec) {
      queryForm.intervalSeconds = sec;
      setPollingInterval(sec);
    }
  },
);

/**
 * 条件变更处理：立即按新条件重查，并清空上一次的结果。
 *
 * 说明：
 *  - 用 conditionKey 做整体比较，避免银行/省市/币种任一变化被漏掉
 *  - 切换银行时面板会先清空币种、再异步填入默认币种，
 *    为避免用「空币种」发一次无效请求，这里做 150ms 防抖合并
 *  - 走 refetchNow 而不是重新 start，可保持「已执行 N 次」的连续性
 */
let conditionTimer = null;

watch(conditionKey, () => {
  if (!polling.value) return;

  clearTimeout(conditionTimer);

  // 旧条件的结果立刻清空，让界面明确反映「正在按新条件查询」
  resetResultState();

  conditionTimer = setTimeout(() => {
    conditionTimer = null;
    if (!polling.value) return;
    // 条件为空（如币种尚未加载完）时不发起无效请求
    if (!queryForm.banks.length || !queryForm.coins.length) return;
    refetchNow(pollRunner, queryForm.intervalSeconds);
  }, 150);
});

/**
 * 把查询面板的表单变化同步到 queryForm。
 *
 * 这一步是「轮询中改条件立即生效」的前提：
 * conditionKey 由 queryForm 计算，queryForm 不更新则指纹不变，
 * 上面的条件变更 watch 永远不会触发（此前就漏了这一环）。
 *
 * 注意：notifySound / notifyDesktop 不在 conditionKey 内，
 * 因此修改它们只影响播报方式，不会触发多余的重查。
 */
function handleFormUpdate(data) {
  if (!data) return;

  const wasDesktop = queryForm.notifyDesktop;

  queryForm.banks = data.banks || [];
  queryForm.provinceCode = data.provinceCode || "";
  queryForm.cityCode = data.cityCode || "";
  queryForm.coins = data.coins || [];
  queryForm.onlyAvailable = data.onlyAvailable !== false;
  queryForm.intervalSeconds = data.intervalSeconds || queryForm.intervalSeconds;
  queryForm.notifySound = data.notifySound !== false;
  queryForm.notifyDesktop = !!data.notifyDesktop;

  // 轮询途中才打开桌面通知时，需要补一次授权申请；
  // 用 wasDesktop 判断，避免表单每次变化都重复弹权限框
  if (!wasDesktop && queryForm.notifyDesktop) {
    requestDesktopPermission().then((perm) => {
      if (perm !== "granted") {
        queryForm.notifyDesktop = false;
        ElMessage.warning("系统通知权限未授予，已关闭桌面通知");
      }
    });
  }
}

/** 组装请求参数（后端按名称匹配省市） */
function buildParams() {
  const province = PROVINCE_MAP[queryForm.provinceCode];
  const cityName = queryForm.cityCode
    ? getCities(queryForm.provinceCode).find(
        (c) => c.code === queryForm.cityCode,
      )?.name || ""
    : "";

  return {
    banks: [...queryForm.banks],
    coins: [...queryForm.coins],
    province: province?.name || "",
    city: cityName,
    // 「仅保留有剩余库存的结果」取消勾选时，需要把剩余为 0 的记录也取回来
    includeExhausted: !queryForm.onlyAvailable,
  };
}

/** 命中播报：提示音 + 系统通知 + 页面通知 + 标题闪烁 */
function announce(hitItems) {
  if (!hitItems.length) return;

  if (queryForm.notifySound) playBeep(2);
  flashTitle(hitItems.length);

  const sample = hitItems
    .slice(0, 6)
    .map(
      (h) =>
        `<div style="margin:3px 0">· ${h.cityName} / ${h.coinName}：<b style="color:#10893e">${h.remaining.toLocaleString()}</b> ${h.unit}（${h.branches.length}个网点）</div>`,
    )
    .join("");
  showHitNotification(hitItems.length, sample);

  if (queryForm.notifyDesktop) {
    sendDesktopNotification(
      `纪念币有货提醒（${hitItems.length}条）`,
      hitItems
        .slice(0, 3)
        .map((h) => `${h.cityName} ${h.coinName}：剩余${h.remaining}${h.unit}`)
        .join("\n"),
    );
  }
}

/**
 * 单次查询
 *
 * 两条关键约定：
 *  1. 后端返回的数据**整体覆盖**，不做任何拼接，保证展示最新实时数据
 *  2. 请求返回后先校验有效性：若期间条件已变更或已停止，
 *     则丢弃本次结果，避免慢的旧响应覆盖新数据
 *
 * @param {() => boolean} isCurrent 本次请求是否仍然有效
 */
async function fetchOnce(isCurrent = () => true) {
  const res = await queryCoinStock(buildParams());

  // 请求期间条件变了或已停止 → 本次结果已过期，直接丢弃
  if (!isCurrent()) return;

  failStreak.value = 0;

  // 直接覆盖：后端返回什么就展示什么
  rawList.value = res.list || [];
  bankErrors.value = (res.banks || []).filter((b) => !b.ok);
  fetchedAt.value = res.queryTime || "";
  stale.value = !!res.banks?.some((b) => b.ok && b.stale);
  dataUpdateTime.value = res.dataUpdateTime || "";

  // 本轮只要有货就播报，**不做去重**。
  // 盯盘场景下「A 网点这一轮还有货」本身就是有效信息，
  // 只报新出现的会让持续有货的网点静默，反而让人以为程序停了。
  const hits = rawList.value.filter((r) => r.remaining > 0);

  if (hits.length) {
    hitIds.value = hits.map(keyOf);
    announce(hits);
    clearTimeout(hitHighlightTimer);
    hitHighlightTimer = setTimeout(() => {
      hitIds.value = [];
    }, 2400);
  }
}

/**
 * 轮询每次执行的动作（统一入口，避免多处重复）
 * @param {() => boolean} isCurrent 本次请求是否仍有效（条件未变更、未被停止）
 */
async function pollRunner(isCurrent = () => true) {
  try {
    await fetchOnce(isCurrent);
  } catch (err) {
    if (!isCurrent()) return;
    failStreak.value += 1;
    notifyError(err);
  }
}

/** 开始轮询 */
async function handleStart() {
  const panel = panelRef.value;
  if (!panel || !panel.submitCheck()) return;

  // 注意：必须用 getSubmitData() 而不是 panel.form。
  // panel.form 里银行字段是 bank（字符串），
  // 直接 Object.assign 会让 queryForm.banks（数组）保持初始空值，
  // 导致请求发出 banks: [] ，后端只好把两家银行都查一遍。
  Object.assign(queryForm, panel.getSubmitData());

  // 音频解锁必须发生在用户点击事件内，否则自动播放策略会拦截
  if (queryForm.notifySound) unlockAudio();

  if (queryForm.notifyDesktop) {
    const perm = await requestDesktopPermission();
    if (perm !== "granted") {
      queryForm.notifyDesktop = false;
      ElMessage.warning("系统通知权限未授予，已关闭桌面通知");
    }
  }

  // 全新一轮查询：清空旧数据与播报记录
  resetResultState();
  stopFlashTitle();

  ElMessage.success(`开始轮询查询，每 ${queryForm.intervalSeconds} 秒刷新一次`);

  start(pollRunner, queryForm.intervalSeconds);
}

/** 清空查询结果相关的所有状态 */
function resetResultState() {
  rawList.value = [];
  hitIds.value = [];
  bankErrors.value = [];
  fetchedAt.value = "";
  stale.value = false;
  dataUpdateTime.value = "";
  failStreak.value = 0;
  clearTimeout(hitHighlightTimer);
  stopFlashTitle();
}

function handleStop() {
  // 清掉待执行的条件变更查询，避免停止后又冒出一次请求
  clearTimeout(conditionTimer);
  conditionTimer = null;

  stop();
  stopFlashTitle();
  ElMessage.info("已停止轮询");
}

/** 清理后端缓存，强制下次回源取最新数据 */
async function handleClearCache() {
  try {
    await axios.post(`${apiBase}/api/cache/clear`);
    ElMessage.success("缓存已清理，下次查询将重新回源");
  } catch (err) {
    ElMessage.error(err?.response?.data?.message || "清理缓存失败");
  }
}
</script>

<style scoped>
.page {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 14px;
}

.clock {
  font-family: "Consolas", monospace;
  font-size: 13px;
  opacity: 0.9;
}

.container {
  flex: 1;
  padding: 16px 24px 24px;
  max-width: 1500px;
  width: 100%;
  margin: 0 auto;
}

.poll-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 20px;
}

.poll-left,
.poll-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.poll-text {
  font-size: 14px;
  color: #3a4150;
}

.pulse-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #10893e;
  animation: pulse 1.6s infinite;
}

@keyframes pulse {
  0% {
    box-shadow: 0 0 0 0 rgba(16, 137, 62, 0.6);
  }
  70% {
    box-shadow: 0 0 0 0 rgba(16, 137, 62, 0);
  }
  100% {
    box-shadow: 0 0 0 0 rgba(16, 137, 62, 0);
  }
}

.footer {
  margin-top: 18px;
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #9aa1b0;
  padding: 0 4px;
}
</style>
