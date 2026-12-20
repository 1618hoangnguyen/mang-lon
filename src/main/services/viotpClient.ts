const VIOTP_BASE_URL = 'https://api.viotp.net'

export const DEFAULT_VIOTP_CARRIERS = ['VINAPHONE', 'VIETTEL'] as const

export interface ViOtpService {
  id: number
  name: string
  price: number
}

export interface ViOtpRental {
  id: number
  phone: string
  phoneLocal: string
  countryIso: string
  countryCode: string
  balance: number
  carrierUsed?: string
}

export interface ViOtpRentalStatus {
  id: number
  serviceId: number
  serviceName: string
  price: number
  /** 0: waiting for SMS · 1: completed · 2: expired, refunded */
  status: number
  content?: string
  code?: string
  isAudio?: boolean
  phone: string
  phoneLocal: string
  countryIso: string
  countryCode: string
  createdAt?: string
}

export interface ViOtpProblem {
  type?: string
  title?: string
  status?: number
  code?: string
  detail?: string
}

export class ViOtpApiError extends Error {
  public readonly status: number
  public readonly code: string
  public readonly detail: string
  public readonly retryAfterSec?: number

  constructor(status: number, code: string, detail: string, retryAfterSec?: number) {
    super(detail || code || `ViOTP HTTP ${status}`)
    this.name = 'ViOtpApiError'
    this.status = status
    this.code = code
    this.detail = detail
    this.retryAfterSec = retryAfterSec
  }
}

function buildHeaders(apiKey: string, hasBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey.trim()}`,
    Accept: 'application/json',
    'X-Lang': 'vi'
  }
  if (hasBody) {
    headers['Content-Type'] = 'application/json'
  }
  return headers
}

async function viotpRequest<T>(
  apiKey: string,
  endpoint: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number } = {}
): Promise<T> {
  const cleanKey = (apiKey || '').trim()
  if (!cleanKey) {
    throw new ViOtpApiError(401, 'invalid_token', 'Chưa nhập ViOTP API Key.')
  }

  const url = new URL(endpoint, VIOTP_BASE_URL)
  if (!url.searchParams.has('lang')) {
    url.searchParams.set('lang', 'vi')
  }

  const res = await fetch(url.toString(), {
    method: options.method || 'GET',
    headers: buildHeaders(cleanKey, options.body !== undefined),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15000)
  })

  const rawText = await res.text()
  let parsed: any = null
  if (rawText) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  if (!res.ok) {
    const retryAfterHeader = res.headers.get('retry-after')
    const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : undefined
    const problem: ViOtpProblem = parsed && typeof parsed === 'object' ? parsed : {}
    throw new ViOtpApiError(
      res.status,
      problem.code || `http_${res.status}`,
      problem.detail || problem.title || rawText || `ViOTP trả về mã HTTP ${res.status}`,
      Number.isFinite(retryAfterSec) ? retryAfterSec : undefined
    )
  }

  return parsed as T
}

export async function getViOtpBalance(apiKey: string): Promise<number> {
  const data = await viotpRequest<{ balance: number }>(apiKey, '/v1/balance')
  return Number(data?.balance ?? 0)
}

export async function getViOtpServices(apiKey: string): Promise<ViOtpService[]> {
  const data = await viotpRequest<ViOtpService[]>(apiKey, '/v1/services')
  return Array.isArray(data) ? data : []
}

/**
 * Tìm dịch vụ OpenAI / ChatGPT trong danh sách dịch vụ của ViOTP
 */
export function findOpenAiService(services: ViOtpService[]): ViOtpService | null {
  if (!Array.isArray(services) || services.length === 0) return null

  const normalized = services.map((s) => ({
    service: s,
    name: String(s.name || '').trim().toLowerCase()
  }))

  const exact = normalized.find(
    (x) =>
      x.name === 'openai' ||
      x.name === 'chatgpt' ||
      x.name === 'openai / chatgpt' ||
      x.name === 'chatgpt / openai' ||
      x.name === 'openai/chatgpt' ||
      x.name === 'chatgpt/openai'
  )
  if (exact) return exact.service

  const containsOpenAiOrChatGpt = normalized.find(
    (x) => x.name.includes('openai') || x.name.includes('chatgpt')
  )
  if (containsOpenAiOrChatGpt) return containsOpenAiOrChatGpt.service

  const containsGpt = normalized.find((x) => /\bgpt\b/i.test(x.name))
  if (containsGpt) return containsGpt.service

  return null
}

let cachedService: { apiKey: string; service: ViOtpService; fetchedAt: number } | null = null
const SERVICE_CACHE_TTL_MS = 10 * 60 * 1000

export async function resolveOpenAiService(
  apiKey: string,
  forceRefresh = false
): Promise<ViOtpService> {
  const cleanKey = apiKey.trim()
  if (
    !forceRefresh &&
    cachedService &&
    cachedService.apiKey === cleanKey &&
    Date.now() - cachedService.fetchedAt < SERVICE_CACHE_TTL_MS
  ) {
    return cachedService.service
  }

  const services = await getViOtpServices(cleanKey)
  const found = findOpenAiService(services)
  if (!found) {
    throw new ViOtpApiError(
      422,
      'service_not_found',
      'Không tìm thấy dịch vụ OpenAI / ChatGPT trong danh sách dịch vụ mở API của ViOTP.'
    )
  }

  cachedService = { apiKey: cleanKey, service: found, fetchedAt: Date.now() }
  return found
}

export function clearViOtpServiceCache(): void {
  cachedService = null
}

export async function testViOtpConnection(apiKey: string): Promise<{
  success: boolean
  balance?: number
  service?: ViOtpService | null
  message: string
}> {
  const cleanKey = (apiKey || '').trim()
  if (!cleanKey) {
    return { success: false, message: 'Vui lòng nhập ViOTP API Key.' }
  }

  try {
    const [balance, services] = await Promise.all([
      getViOtpBalance(cleanKey),
      getViOtpServices(cleanKey)
    ])
    const service = findOpenAiService(services)
    const balanceFmt = balance.toLocaleString('vi-VN')

    if (service) {
      cachedService = { apiKey: cleanKey, service, fetchedAt: Date.now() }
      const priceFmt = Number(service.price || 0).toLocaleString('vi-VN')
      return {
        success: true,
        balance,
        service,
        message: `Kết nối thành công! Số dư: ${balanceFmt}đ • Dịch vụ: ${service.name} (ID ${service.id}, ${priceFmt}đ/số)`
      }
    }

    return {
      success: true,
      balance,
      service: null,
      message: `Kết nối thành công! Số dư: ${balanceFmt}đ (Lưu ý: chưa tìm thấy dịch vụ OpenAI/ChatGPT trong ${services.length} dịch vụ)`
    }
  } catch (err: any) {
    if (err instanceof ViOtpApiError) {
      return {
        success: false,
        message: `Lỗi ViOTP (${err.code}): ${err.detail}`
      }
    }
    return {
      success: false,
      message: `Không thể kết nối ViOTP: ${err?.message || String(err)}`
    }
  }
}

/**
 * Thuê số điện thoại theo thứ tự ưu tiên nhà mạng (mặc định: VINAPHONE -> VIETTEL)
 */
export async function rentViOtpNumber(
  apiKey: string,
  serviceId: number,
  carriersPriority: readonly string[] = DEFAULT_VIOTP_CARRIERS,
  onProgress?: (msg: string) => void
): Promise<ViOtpRental> {
  const carriers = carriersPriority.length > 0 ? carriersPriority : DEFAULT_VIOTP_CARRIERS
  let lastOutOfStockErr: ViOtpApiError | null = null

  for (const carrier of carriers) {
    onProgress?.(`Đang thuê số ViOTP (nhà mạng ${carrier})...`)

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const rental = await viotpRequest<ViOtpRental>(apiKey, '/v1/rentals', {
          method: 'POST',
          body: {
            serviceId,
            carriers: [carrier]
          }
        })
        return {
          ...rental,
          carrierUsed: carrier
        }
      } catch (err: any) {
        if (err instanceof ViOtpApiError) {
          // Hết số ở nhà mạng hiện tại -> chuyển sang nhà mạng ưu tiên tiếp theo
          if (err.code === 'out_of_stock' || err.code === 'invalid_carrier') {
            lastOutOfStockErr = err
            onProgress?.(`Nhà mạng ${carrier} hết số, chuyển sang nhà mạng tiếp theo...`)
            break
          }

          // Rate limit tạm thời -> đợi Retry-After rồi thử lại 1 lần
          if (err.code === 'too_many_requests' && attempt === 0) {
            const waitMs = Math.min(Math.max((err.retryAfterSec || 2) * 1000, 1000), 5000)
            await new Promise((r) => setTimeout(r, waitMs))
            continue
          }
        }
        throw err
      }
    }
  }

  throw (
    lastOutOfStockErr ||
    new ViOtpApiError(
      422,
      'out_of_stock',
      `Hết số điện thoại khả dụng cho các nhà mạng ưu tiên (${carriers.join(' -> ')}).`
    )
  )
}

export async function getViOtpRental(
  apiKey: string,
  rentalId: number
): Promise<ViOtpRentalStatus> {
  return await viotpRequest<ViOtpRentalStatus>(apiKey, `/v1/rentals/${rentalId}`)
}

export function extractOtpFromViOtpRental(rental: ViOtpRentalStatus): string | null {
  const direct = String(rental?.code || '').trim()
  if (/^\d{4,8}$/.test(direct)) {
    return direct
  }

  const content = String(rental?.content || '')
  const match = content.match(/\b(\d{6})\b/) || content.match(/\b(\d{4,8})\b/)
  return match ? match[1] : null
}

export interface PollViOtpCodeOptions {
  apiKey: string
  rentalId: number
  phone?: string
  carrierUsed?: string
  timeoutMs?: number
  intervalMs?: number
  onProgress?: (msg: string) => void
  shouldStop?: () => boolean
}

/**
 * Poll trạng thái thuê số mỗi 5 giây (theo tài liệu ViOTP) cho đến khi có mã OTP hoặc hết hạn
 */
export async function pollViOtpCode(
  options: PollViOtpCodeOptions
): Promise<{ code: string; content?: string } | null> {
  const timeoutMs = options.timeoutMs ?? 150000
  const intervalMs = options.intervalMs ?? 5000
  const deadline = Date.now() + timeoutMs
  let attempt = 0

  while (Date.now() < deadline) {
    if (options.shouldStop?.()) return null
    attempt++

    try {
      const rental = await getViOtpRental(options.apiKey, options.rentalId)
      if (rental.status === 1) {
        const code = extractOtpFromViOtpRental(rental)
        if (code) {
          return { code, content: rental.content }
        }
      } else if (rental.status === 2) {
        // Đã hết hạn và được hoàn tiền
        return null
      }
    } catch (err: any) {
      // Lỗi xác thực / không tìm thấy rental -> dừng ngay
      if (
        err instanceof ViOtpApiError &&
        (err.status === 401 || err.status === 404 || err.code === 'invalid_token')
      ) {
        throw err
      }
      // Lỗi mạng tạm thời hoặc 429 -> tiếp tục poll
    }

    const leftSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    const phoneLabel = options.phone
      ? `${options.phone}${options.carrierUsed ? ` (${options.carrierUsed})` : ''}`
      : `#${options.rentalId}`
    options.onProgress?.(
      `Đang chờ SMS OTP từ ViOTP cho số ${phoneLabel} (lần ${attempt}, còn ${leftSec}s)...`
    )

    const sleepMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()))
    if (sleepMs <= 0) break
    await new Promise((r) => setTimeout(r, sleepMs))
  }

  return null
}
