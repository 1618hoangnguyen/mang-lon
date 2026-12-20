import { createHash } from 'crypto'
import {
  GmailImapConfig,
  fetchGmailInviteLinkOnce,
  fetchGmailOtpOnce,
  isGmailImapConfigured
} from './gmailImapClient'

export interface EmailWorkerConfig {
  workerUrl: string
  apiKey?: string
  gmailImap?: GmailImapConfig
}

export function buildEmailLookupConfig(settings?: {
  emailWorkerUrl?: string
  emailWorkerApiKey?: string
  gmailImapEmail?: string
  gmailImapAppPassword?: string
  gmailImapHost?: string
} | null): EmailWorkerConfig {
  const gmailImap: GmailImapConfig | undefined =
    settings?.gmailImapEmail?.trim() && settings?.gmailImapAppPassword?.trim()
      ? {
          email: settings.gmailImapEmail.trim(),
          appPassword: settings.gmailImapAppPassword.trim(),
          host: (settings.gmailImapHost || 'imap.gmail.com').trim()
        }
      : undefined
  return {
    workerUrl: (settings?.emailWorkerUrl || '').trim(),
    apiKey: (settings?.emailWorkerApiKey || '').trim(),
    gmailImap
  }
}

export function hasEmailLookupSource(config?: EmailWorkerConfig | null): boolean {
  return Boolean(config?.workerUrl?.trim() || isGmailImapConfigured(config?.gmailImap))
}

export function getRelayTopic(apiKey: string | undefined, email: string): string {
  const cleanEmail = (email || '').trim().toLowerCase()
  const cleanKey = (apiKey || '').trim() || 'public'
  const digest = createHash('sha256')
    .update(`codex_otp_v1:${cleanKey}:${cleanEmail}`)
    .digest('hex')
  return `codex_otp_${digest.slice(0, 28)}`
}

async function fetchRelayOtpOnce(
  apiKey: string | undefined,
  email: string,
  afterTimestampMs: number,
  skewMs: number = 5 * 60 * 1000
): Promise<string | null> {
  const topics = [getRelayTopic(apiKey, email)]
  if (apiKey?.trim()) {
    topics.push(getRelayTopic('', email))
  }

  for (const topic of topics) {
    try {
      const res = await fetch(`https://ntfy.sh/${topic}/json?poll=1`, {
        method: 'GET',
        headers: { Accept: 'application/x-ndjson, application/json, text/plain' },
        signal: AbortSignal.timeout(6000)
      })
      if (!res.ok) continue

      const text = await res.text()
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)

      let latestCode: string | null = null
      let latestTime = 0

      for (const line of lines) {
        try {
          const ev = JSON.parse(line)
          if (ev?.event !== 'message' || !ev?.message) continue
          const msgTimeMs = typeof ev.time === 'number' ? ev.time * 1000 : Date.now()
          let payload: any = null
          try {
            payload = JSON.parse(ev.message)
          } catch {
            payload = { code: String(ev.message).trim(), receivedAt: msgTimeMs }
          }

          const code = String(payload?.code || payload?.otp || '').trim()
          const receivedAt = Number(payload?.receivedAt || msgTimeMs || 0)
          // Cho phép lệch đồng hồ lên đến 5 phút giữa máy tính và máy chủ Cloudflare
          const maxAgeMs = 15 * 60 * 1000
          const minAllowedTime = afterTimestampMs > 0 ? afterTimestampMs - skewMs : Date.now() - maxAgeMs
          if (
            /^\d{6,8}$/.test(code) &&
            receivedAt >= minAllowedTime &&
            receivedAt >= latestTime
          ) {
            latestCode = code
            latestTime = receivedAt
          }
        } catch {
          // ignore malformed line
        }
      }

      if (latestCode) return latestCode
    } catch {
      // ignore relay error
    }
  }

  return null
}

export interface PollEmailOtpOptions extends EmailWorkerConfig {
  email: string
  afterTimestampMs: number
  timeoutMs?: number
  intervalMs?: number
  onProgress?: (msg: string) => void
  isCancelled?: () => boolean
}

function normalizeWorkerBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '').replace(/\/(otp|health)$/i, '')
}

function buildHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json'
  }
  const key = apiKey?.trim()
  if (key) {
    headers['Authorization'] = `Bearer ${key}`
    headers['X-API-Key'] = key
  }
  return headers
}

export async function testEmailWorkerConnection(
  config: EmailWorkerConfig
): Promise<{ success: boolean; kvBound?: boolean; message: string }> {
  const baseUrl = normalizeWorkerBaseUrl(config.workerUrl || '')
  if (!baseUrl) {
    return { success: false, message: 'Chưa nhập URL Cloudflare Email Worker.' }
  }

  try {
    const url = new URL(`${baseUrl}/health`)
    if (config.apiKey?.trim()) {
      url.searchParams.set('key', config.apiKey.trim())
    }

    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: buildHeaders(config.apiKey),
      signal: AbortSignal.timeout(8000)
    })

    if (res.status === 401 || res.status === 403) {
      return {
        success: false,
        message: 'Kết nối thất bại (401): Sai hoặc thiếu API Key của Worker.'
      }
    }

    const text = await res.text()
    try {
      const data = JSON.parse(text)
      if (data?.ok || data?.success || res.ok) {
        const isProtected = Boolean(data?.authProtected || config.apiKey?.trim())
        return {
          success: true,
          kvBound: Boolean(data?.kvBound),
          message: `Kết nối thành công! ${
            isProtected ? '🔒 Đã bật bảo mật API Key' : '⚠️ Chưa đặt API Key (Khuyên bật)'
          }`
        }
      }
    } catch {
      if (res.ok) {
        return { success: true, message: 'Kết nối Worker HTTP thành công!' }
      }
    }

    return {
      success: false,
      message: `Worker trả về mã HTTP ${res.status}`
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Không thể kết nối tới Worker: ${err?.message || String(err)}`
    }
  }
}

export async function fetchEmailOtpOnce(
  config: EmailWorkerConfig,
  email: string,
  afterTimestampMs: number,
  // Độ lệch đồng hồ cho phép giữa máy tính và Cloudflare. Mặc định 5 phút (luồng Đổi Email);
  // luồng đăng nhập truyền giá trị nhỏ hơn để không lấy nhầm mã cũ của lần thử trước.
  skewMs: number = 5 * 60 * 1000
): Promise<string | null> {
  const baseUrl = normalizeWorkerBaseUrl(config.workerUrl || '')
  if (baseUrl) {
    try {
      const url = new URL(`${baseUrl}/otp`)
      url.searchParams.set('email', email.trim().toLowerCase())
      if (afterTimestampMs > 0) {
        url.searchParams.set('after', String(Math.max(0, afterTimestampMs - skewMs)))
      }
      if (config.apiKey?.trim()) {
        url.searchParams.set('key', config.apiKey.trim())
      }

      const res = await fetch(url.toString(), {
        method: 'GET',
        headers: buildHeaders(config.apiKey),
        signal: AbortSignal.timeout(6000)
      })

      if (res.ok) {
        const text = await res.text()
        try {
          const json = JSON.parse(text)
          const candidate =
            json?.code ||
            json?.otp ||
            json?.data?.code ||
            json?.data?.otp ||
            (typeof json?.result === 'string' ? json.result : null)

          // Worker bản cũ có thể trả mã cũ hơn mốc yêu cầu: kiểm tra lại phía client
          const receivedAt = Number(json?.receivedAt || 0)
          const tooOld =
            afterTimestampMs > 0 && receivedAt > 0 && receivedAt < afterTimestampMs - skewMs

          if (!tooOld && typeof candidate === 'string' && /^\d{6,8}$/.test(candidate.trim())) {
            return candidate.trim()
          }
        } catch {
          const match = text.trim().match(/^\d{6,8}$/)
          if (match) return match[0]
        }
      }
    } catch {
      // Fallback sang kênh đồng bộ cross-isolate bên dưới
    }
  }

  if (isGmailImapConfigured(config.gmailImap)) {
    const gmailCode = await fetchGmailOtpOnce(
      config.gmailImap!,
      email,
      afterTimestampMs,
      skewMs
    ).catch(() => null)
    if (gmailCode) return gmailCode
  }

  return await fetchRelayOtpOnce(config.apiKey, email, afterTimestampMs, skewMs)
}

/** Lấy link mời Workspace từ Email Worker hoặc Gmail IMAP. fatal = chờ thêm cũng vô ích. */
export async function fetchInviteLink(
  config: EmailWorkerConfig,
  email: string,
  afterTimestampMs: number
): Promise<{ link?: string; error?: string; fatal?: boolean }> {
  const baseUrl = normalizeWorkerBaseUrl(config.workerUrl || '')
  const hasGmail = isGmailImapConfigured(config.gmailImap)
  const isGmailTarget = /@(gmail|googlemail)\.com$/i.test((email || '').trim())

  // Nếu tài khoản là Gmail và đã cấu hình Gmail IMAP -> ưu tiên đọc trực tiếp từ Gmail trước
  if (hasGmail && (!baseUrl || isGmailTarget)) {
    const gmailRes = await fetchGmailInviteLinkOnce(config.gmailImap!, email, afterTimestampMs)
    if (gmailRes.link || !baseUrl || gmailRes.fatal) {
      return gmailRes
    }
  }

  if (!baseUrl) {
    return { error: 'chưa cấu hình URL Email Worker hoặc Gmail IMAP', fatal: true }
  }
  try {
    const url = new URL(`${baseUrl}/invite`)
    url.searchParams.set('email', email.trim().toLowerCase())
    url.searchParams.set('after', String(Math.max(0, afterTimestampMs)))
    if (config.apiKey?.trim()) {
      url.searchParams.set('key', config.apiKey.trim())
    }
    const res = await fetch(url.toString(), {
      headers: buildHeaders(config.apiKey),
      signal: AbortSignal.timeout(6000)
    })
    if (res.status === 404) {
      return { error: 'Worker bản cũ, cần deploy lại code Worker ở trang Đổi Email', fatal: true }
    }
    if (res.status === 401 || res.status === 403) return { error: 'sai API Key của Worker', fatal: true }
    // Worker không có /invite có thể vẫn trả 200 kèm chữ thường cho mọi đường dẫn lạ.
    const data: any = await res.json().catch(() => null)
    if (!data) return { error: 'Worker chưa có /invite, cần cập nhật code Worker', fatal: true }
    if (typeof data.link === 'string' && data.link) return { link: data.link }
    // Fallback sang Gmail IMAP nếu cả hai cùng bật (vd: forward domain về Gmail)
    if (hasGmail && !isGmailTarget) {
      const gmailRes = await fetchGmailInviteLinkOnce(config.gmailImap!, email, afterTimestampMs)
      if (gmailRes.link) return gmailRes
    }
    return { error: 'chưa thấy thư mời gửi tới' }
  } catch (err: any) {
    return { error: `không gọi được Worker: ${err?.message || String(err)}` }
  }
}

export async function pollEmailOtp(options: PollEmailOtpOptions): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 90000
  const intervalMs = options.intervalMs ?? 3000
  const deadline = Date.now() + timeoutMs
  let attempt = 0

  while (Date.now() < deadline) {
    if (options.isCancelled?.()) return null
    attempt++

    try {
      const code = await fetchEmailOtpOnce(
        { workerUrl: options.workerUrl, apiKey: options.apiKey },
        options.email,
        options.afterTimestampMs
      )
      if (code) {
        return code
      }
    } catch {
      // Bỏ qua lỗi mạng tạm thời trong khi đang poll
    }

    const remainingSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    options.onProgress?.(
      `Đang chờ mã OTP gửi về ${options.email} (lần thử #${attempt}, còn ${remainingSec}s)...`
    )

    await new Promise((r) => setTimeout(r, intervalMs))
  }

  return null
}
