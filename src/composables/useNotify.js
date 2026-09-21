import { ElNotification } from 'element-plus'

let audioCtx = null
let unlocked = false

/** 浏览器要求音频上下文需在用户交互后解锁 */
export function unlockAudio() {
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext
      if (!Ctx) return
      audioCtx = new Ctx()
    }
    if (audioCtx.state === 'suspended') audioCtx.resume()
    unlocked = true
  } catch (e) {
    console.warn('音频初始化失败', e)
  }
}

/** 播放“叮咚”双音提示音，无需音频文件 */
export function playBeep(times = 2) {
  if (!unlocked || !audioCtx) unlockAudio()
  if (!audioCtx) return

  const base = audioCtx.currentTime
  for (let i = 0; i < times; i++) {
    const t = base + i * 0.34
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()

    osc.type = 'sine'
    osc.frequency.setValueAtTime(880, t)
    osc.frequency.setValueAtTime(1245, t + 0.12)

    gain.gain.setValueAtTime(0.0001, t)
    gain.gain.exponentialRampToValueAtTime(0.22, t + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28)

    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start(t)
    osc.stop(t + 0.3)
  }
}

/** 请求系统通知权限 */
export async function requestDesktopPermission() {
  if (!('Notification' in window)) return 'unsupported'
  if (Notification.permission === 'granted') return 'granted'
  if (Notification.permission === 'denied') return 'denied'
  const res = await Notification.requestPermission()
  return res
}

/** 弹出系统桌面通知 */
export function sendDesktopNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false
  try {
    const n = new Notification(title, { body, tag: 'coin-stock-hit', renotify: true })
    setTimeout(() => n.close(), 12000)
    return true
  } catch {
    return false
  }
}

/** 页面内醒目通知 */
export function showHitNotification(hitCount, sampleText) {
  ElNotification({
    title: `发现 ${hitCount} 条有货记录`,
    dangerouslyUseHTMLString: true,
    message: sampleText,
    type: 'success',
    duration: 10000,
    position: 'bottom-right'
  })
}

/** 浏览器标签页标题闪烁提醒 */
let titleTimer = null
const ORIGINAL_TITLE = '纪念币剩余数量与地区查询'

export function flashTitle(count) {
  clearInterval(titleTimer)
  let on = false
  let loops = 0
  titleTimer = setInterval(() => {
    document.title = on ? `【有货 ${count}】点击查看` : ORIGINAL_TITLE
    on = !on
    loops += 1
    if (loops > 16) {
      clearInterval(titleTimer)
      document.title = ORIGINAL_TITLE
    }
  }, 550)
}

export function stopFlashTitle() {
  clearInterval(titleTimer)
  document.title = ORIGINAL_TITLE
}
