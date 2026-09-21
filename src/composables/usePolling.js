import { ref, onUnmounted } from 'vue'

/**
 * 轮询调度器
 *
 * 设计要点：
 *  1. 等待上一次请求结束后再计时，避免请求堆积
 *  2. stop() 会强制复位 loading，避免请求进行中点停止导致按钮永久转圈
 *  3. 每次请求带自增版本号，回调返回时若版本已过期则丢弃结果，
 *     防止「改了条件立即重查」时旧请求的响应覆盖新数据
 *  4. 组件卸载自动清理
 */
export function usePolling() {
  const polling = ref(false)
  const loading = ref(false)
  const tickCount = ref(0)
  const lastTickAt = ref(null)

  let timer = null
  let intervalMs = 10000
  let handler = null

  /** 请求版本号：每次 stop / 重新开始时递增，用于丢弃过期响应 */
  let generation = 0

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  async function tick() {
    if (!polling.value || !handler) return

    const myGen = generation
    loading.value = true

    try {
      // 把「本次请求是否仍然有效」交给 handler 判断。
      // 这一点很关键：条件变更会使正在进行的请求作废，
      // 若 handler 不加判断直接写入结果，慢的旧响应会覆盖新数据。
      const isCurrent = () => myGen === generation
      await handler(isCurrent)

      if (!isCurrent()) return
      tickCount.value += 1
      lastTickAt.value = new Date()
    } catch (err) {
      // 错误交由 handler 内部处理，轮询继续
      console.warn('[polling] 本次查询失败：', err?.message || err)
    } finally {
      // 只有仍属于当前轮次时才复位 loading，
      // 否则会把新一轮刚开始的 loading 状态错误地关掉
      if (myGen === generation) {
        loading.value = false
        if (polling.value) {
          clearTimer()
          timer = setTimeout(tick, intervalMs)
        }
      }
    }
  }

  /** 立即执行一次（不等间隔），随后进入定时轮询 */
  function start(fn, intervalSeconds = 10) {
    handler = fn
    intervalMs = Math.max(3, Number(intervalSeconds) || 10) * 1000
    generation += 1

    polling.value = true
    tickCount.value = 0
    clearTimer()
    tick()
  }

  /** 保持轮询，仅更新间隔并重置计时 */
  function setInterval_(intervalSeconds) {
    intervalMs = Math.max(3, Number(intervalSeconds) || 10) * 1000
    if (polling.value) {
      clearTimer()
      timer = setTimeout(tick, intervalMs)
    }
  }

  /**
   * 停止轮询
   * 关键：立即复位 loading，因为可能正好在一次请求进行中点的停止，
   * 那时 finally 里的复位条件（generation 相同）已不再满足
   */
  function stop() {
    polling.value = false
    generation += 1
    clearTimer()
    loading.value = false
  }

  /**
   * 立即重新查询（用于条件变更场景）
   * 会作废正在进行的请求结果，并立刻发起一次新查询
   */
  function refetchNow(fn, intervalSeconds) {
    if (fn) handler = fn
    if (intervalSeconds != null) {
      intervalMs = Math.max(3, Number(intervalSeconds) || 10) * 1000
    }
    generation += 1
    clearTimer()
    polling.value = true
    // 注意：这里不复位 tickCount，保持「已执行 N 次」的连续性
    tick()
  }

  onUnmounted(() => {
    polling.value = false
    generation += 1
    clearTimer()
    loading.value = false
  })

  return {
    polling,
    loading,
    tickCount,
    lastTickAt,
    start,
    stop,
    refetchNow,
    setInterval: setInterval_
  }
}
