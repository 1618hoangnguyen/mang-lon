import { settingsManager } from '../store/settings'

const REPEAT_AFTER_MS = 6 * 60 * 60 * 1000
const lastSent = new Map<string, number>()

export function maskEmails(text: string): string {
  return text.replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@/g, '$1***@')
}

/** Gửi cảnh báo Telegram. Lấy cấu hình trong Cài đặt, thiếu thì lấy biến môi trường. */
export async function sendSeatAlert(
  message: string,
  now = Date.now(),
  title = 'Auto-Rotate Seat',
  // Khoá chống lặp, dùng khi nội dung có số liệu đổi theo từng chu kỳ.
  key = message
): Promise<boolean> {
  const settings = await settingsManager.get()
  const token = (settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '').trim()
  const chatId = (settings.telegramChatId || process.env.TELEGRAM_CHAT_ID || '').trim()
  if (!token || !chatId) return false

  const text = maskEmails(message).slice(0, 500)
  // Cùng một lỗi lặp lại mỗi chu kỳ thì chỉ báo lại sau 6 giờ
  const repeatKey = `${title}:${key}`
  if (now - (lastSent.get(repeatKey) ?? 0) < REPEAT_AFTER_MS) return false

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `[${title}] ${text}` }),
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) {
      console.warn(`[SeatAlert] Telegram trả HTTP ${res.status}`)
      return false
    }
    lastSent.set(repeatKey, now)
    return true
  } catch {
    // Không log lỗi gốc vì URL có chứa bot token
    console.warn('[SeatAlert] Không gửi được cảnh báo Telegram')
    return false
  }
}
