import { Page } from 'playwright-core'
import { authenticator } from 'otplib'
import { BrowserPool } from './browserPool'
import { SELECTORS } from './selectors'
import { buildAuthUrl, exchangeCode, decodeJwt, OAuthTokenResponse } from '../oauth/client'
import { callbackServer } from '../oauth/callbackServer'
import { settingsManager } from '../store/settings'
import {
  buildEmailLookupConfig,
  fetchEmailOtpOnce
} from '../services/emailOtpClient'
import { isGmailImapConfigured } from '../services/gmailImapClient'
import {
  DEFAULT_VIOTP_CARRIERS,
  ViOtpApiError,
  pollViOtpCode,
  rentViOtpNumber,
  resolveOpenAiService
} from '../services/viotpClient'

export interface LoginResult {
  success: boolean
  tokens?: OAuthTokenResponse
  email?: string
  accountId?: string
  planType?: string
  error?: string
  retryable?: boolean
  webOnly?: boolean
}

function isChatGptHome(url: string): boolean {
  try {
    const u = new URL(url)
    return u.hostname === 'chatgpt.com' && !/^\/(auth|api\/auth)\b/.test(u.pathname)
  } catch {
    return false
  }
}

/**
 * Trích xuất nhanh thông báo lỗi hiển thị trên trang của OpenAI mà không gây treo
 */
async function getPageErrorText(page: Page): Promise<string> {
  const errorSelectors = [
    '.react-aria-FieldError',
    '[role="alert"]',
    '.error-message',
    'div[data-error]',
    'p.error',
    'span.error',
    'div:has-text("Too many requests")',
    'div:has-text("Wrong password")',
    'div:has-text("Incorrect username or password")',
    'div:has-text("Your account is locked")',
    'div:has-text("Access denied")'
  ]

  for (const sel of errorSelectors) {
    try {
      const loc = page.locator(sel).first()
      if (await loc.isVisible({ timeout: 150 })) {
        const text = (await loc.innerText({ timeout: 150 })).trim()
        if (text && text.length > 2 && text.length < 250) {
          return text
        }
      }
    } catch {}
  }
  return ''
}

const SWITCH_TO_PASSWORD_SELECTORS = [
  'button:has-text("Log in with password")',
  'a:has-text("Log in with password")',
  'button:has-text("Continue with password")',
  'a:has-text("Continue with password")',
  'button:has-text("Sign in with password")',
  'a:has-text("Sign in with password")',
  'button:has-text("Use password")',
  'a:has-text("Use password")',
  'button:has-text("Enter password")',
  'a:has-text("Enter password")',
  '[role="button"]:has-text("with password")',
  'button:has-text("Đăng nhập bằng mật khẩu")',
  'a:has-text("Đăng nhập bằng mật khẩu")'
]

/**
 * Thử bấm nút chuyển từ đăng nhập Email OTP sang đăng nhập bằng mật khẩu (nếu trang có nút này)
 */
async function trySwitchToPasswordLogin(
  page: Page,
  timeoutMs = 1500,
  onStep?: (step: string) => void
): Promise<boolean> {
  const clicked = await BrowserPool.clickFirstVisible(page, SWITCH_TO_PASSWORD_SELECTORS, timeoutMs)
  if (clicked) {
    onStep?.('Chuyển sang đăng nhập bằng mật khẩu...')
    await page.waitForTimeout(800)
    await BrowserPool.handleTurnstile(page, 1500).catch(() => {})
    return true
  }
  return false
}

function getPagePath(page: Page): string {
  try {
    return new URL(page.url()).pathname || '/'
  } catch {
    return ''
  }
}

// Chỉ lấy path (query của callback chứa mã đăng nhập), kèm tiêu đề và chữ đầu trang để chẩn đoán.
export async function describePage(page: Page): Promise<string> {
  const title = await page.title().catch(() => '')
  const text = await page
    .locator('body')
    .innerText({ timeout: 1000 })
    .catch(() => '')
  return `${getPagePath(page)} | "${title}" | ${text.replace(/\s+/g, ' ').trim().slice(0, 160)}`
}

// Mở thẳng trang session như khi lấy tay. seen chỉ chứa mã HTTP, tên field và tiêu đề, không chứa giá trị.
async function readWebSession(page: Page): Promise<{ accessToken: string; seen: string }> {
  let seen = ''
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await page.goto('https://chatgpt.com/api/auth/session', {
        waitUntil: 'domcontentloaded',
        timeout: 20000
      })
      const data: any = await res?.json().catch(() => null)
      if (typeof data?.accessToken === 'string' && data.accessToken) {
        return { accessToken: data.accessToken, seen: '' }
      }
      seen = data
        ? `HTTP ${res?.status()}, field: ${Object.keys(data).join(',') || 'trống'}`
        : `HTTP ${res?.status()}, không phải JSON: "${await page.title().catch(() => '')}"`
    } catch (err: any) {
      seen = String(err?.message || err).split('\n')[0]
    }
    await page.waitForTimeout(2500)
  }
  return { accessToken: '', seen }
}

/**
 * Chọn mã quốc gia Việt Nam (+84) trên form xác minh số điện thoại của OpenAI.
 * Trả về true nếu đã chọn (hoặc đang là) Việt Nam (+84), false nếu form không có bộ chọn mã quốc gia.
 */
async function selectVietnamCountryCode(page: Page): Promise<boolean> {
  // 1. Kiểm tra thẻ <select> chuẩn
  for (const sel of [...SELECTORS.phoneCountrySelects, 'select']) {
    try {
      const loc = page.locator(sel).first()
      if (await loc.isVisible({ timeout: 250 })) {
        const vnValue = await loc
          .evaluate((el) => {
            const selectEl = el as HTMLSelectElement
            const opts = Array.from(selectEl.options || [])
            const match = opts.find((o) => {
              const txt = `${o.text} ${o.value}`.toLowerCase()
              return txt.includes('vietnam') || txt.includes('+84') || o.value.toUpperCase() === 'VN'
            })
            return match ? match.value : null
          })
          .catch(() => null)

        if (vnValue !== null) {
          await loc.selectOption(vnValue).catch(() => {})
          await page.waitForTimeout(250)
          return true
        }
      }
    } catch {}
  }

  // 2. Kiểm tra custom dropdown / combobox
  for (const sel of SELECTORS.phoneCountryButtons) {
    try {
      const btn = page.locator(sel).first()
      if (!(await btn.isVisible({ timeout: 250 }))) continue

      const currentText = ((await btn.innerText({ timeout: 250 }).catch(() => '')) || '').trim()
      if (/\+84|vietnam|\bvn\b/i.test(currentText)) {
        return true
      }

      await btn.click({ timeout: 1000 }).catch(() => {})
      await page.waitForTimeout(350)

      // Nếu dropdown có ô tìm kiếm thì gõ "Vietnam"
      const searchInput = page
        .locator(
          '[role="listbox"] input, [role="dialog"] input[type="search"], [role="dialog"] input[placeholder*="search" i], input[placeholder*="search" i], input[aria-label*="search" i]'
        )
        .first()
      if (await searchInput.isVisible({ timeout: 300 }).catch(() => false)) {
        await searchInput.fill('Vietnam', { timeout: 800 }).catch(() => {})
        await page.waitForTimeout(250)
      }

      const vnOptionSelectors = [
        '[role="option"]:has-text("Vietnam")',
        '[role="option"]:has-text("+84")',
        'li:has-text("Vietnam")',
        'li:has-text("+84")',
        'div[role="menuitem"]:has-text("Vietnam")',
        'button:has-text("Vietnam")'
      ]
      const clickedVn = await BrowserPool.clickFirstVisible(page, vnOptionSelectors, 1500)
      if (clickedVn) {
        await page.waitForTimeout(250)
        return true
      }

      // Đóng dropdown nếu không tìm thấy để không che ô nhập
      await page.keyboard.press('Escape').catch(() => {})
    } catch {}
  }

  return false
}

/**
 * Kiểm tra xem ô nhập SĐT đã có sẵn tiền tố +84 bên cạnh hay chưa
 */
async function hasVisiblePlus84Prefix(page: Page): Promise<boolean> {
  try {
    const loc = page.locator('text=+84').first()
    return await loc.isVisible({ timeout: 200 }).catch(() => false)
  } catch {
    return false
  }
}

/**
 * Xử lý toàn bộ bước xác minh số điện thoại bằng ViOTP (ưu tiên VINAPHONE -> VIETTEL)
 */
async function handlePhoneVerificationStep(
  page: Page,
  viotpApiKey: string,
  onStep?: (step: string) => void
): Promise<{ ok: boolean; error?: string; retryable?: boolean }> {
  if (!viotpApiKey) {
    return {
      ok: false,
      error:
        'Tài khoản yêu cầu xác minh số điện thoại nhưng chưa cấu hình ViOTP API Key (vui lòng nhập API Key ở trang Auto Login hoặc Cài đặt).'
    }
  }

  onStep?.('Phát hiện yêu cầu xác minh số điện thoại, đang tra cứu dịch vụ OpenAI trên ViOTP...')

  let serviceId: number
  let serviceName: string
  try {
    const svc = await resolveOpenAiService(viotpApiKey)
    serviceId = svc.id
    serviceName = svc.name
  } catch (err: any) {
    const msg =
      err instanceof ViOtpApiError
        ? `Lỗi ViOTP (${err.code}): ${err.detail}`
        : err?.message || String(err)
    return { ok: false, error: msg, retryable: true }
  }

  const maxPhoneAttempts = 2
  let lastError = 'Không thể xác minh số điện thoại qua ViOTP'

  for (let attempt = 1; attempt <= maxPhoneAttempts; attempt++) {
    // 1. Thuê số từ ViOTP (ưu tiên VINAPHONE -> VIETTEL)
    let rental
    try {
      rental = await rentViOtpNumber(
        viotpApiKey,
        serviceId,
        DEFAULT_VIOTP_CARRIERS,
        (msg) => onStep?.(`[ViOTP - ${serviceName}] ${msg}`)
      )
    } catch (err: any) {
      if (err instanceof ViOtpApiError) {
        const retryable = ['out_of_stock', 'too_many_requests', 'busy', 'maintenance'].includes(
          err.code
        )
        return {
          ok: false,
          error: `Lỗi thuê số ViOTP (${err.code}): ${err.detail}`,
          retryable
        }
      }
      return { ok: false, error: `Lỗi thuê số ViOTP: ${err?.message || String(err)}`, retryable: true }
    }

    const carrierTag = rental.carrierUsed ? ` (${rental.carrierUsed})` : ''
    onStep?.(`Đã thuê số ${rental.phone}${carrierTag} từ ViOTP, đang điền vào OpenAI...`)

    // 2. Chọn mã quốc gia Việt Nam (+84) và điền số điện thoại
    const selectedVn = await selectVietnamCountryCode(page)
    const hasPlus84 = selectedVn || (await hasVisiblePlus84Prefix(page))
    const phoneToFill = hasPlus84
      ? rental.phoneLocal
      : `+${rental.countryCode || '84'}${rental.phoneLocal}`

    const phoneFilled = await BrowserPool.fillFirstVisible(
      page,
      SELECTORS.phoneInputs,
      phoneToFill,
      5000
    )
    if (!phoneFilled) {
      return {
        ok: false,
        error: `Không tìm thấy ô nhập số điện thoại trên trang (${getPagePath(page)})`,
        retryable: true
      }
    }

    await page.waitForTimeout(300)

    // 3. Bấm nút gửi mã SMS
    const clickedSend = await BrowserPool.clickFirstVisible(page, SELECTORS.phoneSubmitButtons, 2000)
    if (!clickedSend) {
      await page.keyboard.press('Enter')
    }

    await page.waitForTimeout(1200)
    await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

    // 4. Chờ tối đa 8s để chuyển sang ô nhập mã OTP SMS hoặc phát hiện lỗi từ chối số điện thoại
    let otpInputReady = false
    let phoneRejectedErr = ''
    const waitOtpFormUntil = Date.now() + 8000
    while (Date.now() < waitOtpFormUntil) {
      const urlNow = page.url().toLowerCase()
      if (urlNow.includes('localhost:1455') || urlNow.includes('/auth/callback')) {
        return { ok: true }
      }
      if (await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs)) {
        otpInputReady = true
        break
      }
      const errText = await getPageErrorText(page)
      if (
        errText &&
        /phone|number|unsupported|maximum|already|invalid|try another|số điện thoại/i.test(errText)
      ) {
        phoneRejectedErr = errText
        break
      }
      await page.waitForTimeout(400)
    }

    if (phoneRejectedErr) {
      lastError = `OpenAI từ chối số ${rental.phone}${carrierTag}: "${phoneRejectedErr}"`
      if (attempt < maxPhoneAttempts) {
        onStep?.(`${lastError} — đang thử thuê số mới (lần ${attempt + 1}/${maxPhoneAttempts})...`)
        await page.waitForTimeout(1000)
        continue
      }
      return { ok: false, error: lastError, retryable: true }
    }

    // 5. Poll ViOTP mỗi 5 giây để lấy mã SMS OTP
    onStep?.(`Đã gửi yêu cầu SMS tới ${rental.phone}${carrierTag}, đang chờ mã OTP từ ViOTP...`)
    let smsResult: { code: string; content?: string } | null = null
    try {
      smsResult = await pollViOtpCode({
        apiKey: viotpApiKey,
        rentalId: rental.id,
        phone: rental.phone,
        carrierUsed: rental.carrierUsed,
        timeoutMs: 150000,
        intervalMs: 5000,
        onProgress: (msg) => onStep?.(msg),
        shouldStop: () => {
          const u = page.url().toLowerCase()
          return u.includes('localhost:1455') || u.includes('/auth/callback')
        }
      })
    } catch (err: any) {
      return {
        ok: false,
        error: `Lỗi khi lấy mã SMS từ ViOTP: ${err?.message || String(err)}`,
        retryable: true
      }
    }

    // Nếu trong lúc chờ trang đã tự chuyển về callback thì coi như xong
    const urlAfterPoll = page.url().toLowerCase()
    if (urlAfterPoll.includes('localhost:1455') || urlAfterPoll.includes('/auth/callback')) {
      return { ok: true }
    }

    if (!smsResult?.code) {
      lastError = `Quá thời gian chờ SMS OTP từ ViOTP cho số ${rental.phone}${carrierTag} (ViOTP sẽ tự hoàn tiền nếu không có SMS).`
      if (attempt < maxPhoneAttempts) {
        // Nếu có nút đổi số / quay lại để thử số khác
        const changePhoneBtn = page
          .locator(
            'button:has-text("Change phone"), a:has-text("Change phone"), button:has-text("Edit"), button:has-text("Back"), a:has-text("Back")'
          )
          .first()
        if (await changePhoneBtn.isVisible({ timeout: 500 }).catch(() => false)) {
          await changePhoneBtn.click().catch(() => {})
          await page.waitForTimeout(800)
          if (await BrowserPool.isAnyVisible(page, SELECTORS.phoneInputs)) {
            onStep?.(`${lastError} Đang thử thuê số khác...`)
            continue
          }
        }
      }
      return { ok: false, error: lastError, retryable: true }
    }

    // 6. Điền mã SMS OTP và xác nhận
    onStep?.(`Đã nhận mã SMS OTP (${smsResult.code}) từ ViOTP, đang điền xác nhận...`)
    if (!otpInputReady) {
      await page.waitForTimeout(500)
    }
    const filledOtp = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, smsResult.code, 4000)
    if (!filledOtp) {
      return {
        ok: false,
        error: `Đã nhận mã SMS OTP (${smsResult.code}) nhưng không tìm thấy ô nhập mã trên trang (${getPagePath(page)})`,
        retryable: true
      }
    }

    const clickedVerify = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1500)
    if (!clickedVerify) {
      await page.keyboard.press('Enter')
    }

    await page.waitForTimeout(1500)
    await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

    const verifyErr = await getPageErrorText(page)
    if (verifyErr && /invalid|incorrect|expired|wrong|sai|hết hạn/i.test(verifyErr)) {
      return {
        ok: false,
        error: `Mã SMS OTP (${smsResult.code}) bị từ chối: "${verifyErr}"`,
        retryable: true
      }
    }

    onStep?.('Xác minh số điện thoại thành công, tiếp tục hoàn tất đăng nhập...')
    return { ok: true }
  }

  return { ok: false, error: lastError, retryable: true }
}

export async function runLoginFlow(
  page: Page,
  email: string,
  password: string,
  totpSecret?: string,
  onStep?: (step: string) => void,
  // useViotp: chỉ trang Auto Login được bật. web: đăng nhập chatgpt.com thay vì OAuth Codex.
  options: { useViotp?: boolean; web?: boolean } = {}
): Promise<LoginResult> {
  const oauth = buildAuthUrl()
  const { verifier, state } = oauth
  const authUrl = options.web ? 'https://chatgpt.com/auth/login_with' : oauth.url

  // Đồng hồ chờ callback phải dài hơn tổng thời gian các bước trình duyệt (kể cả chờ Email OTP
  // hoặc SMS OTP ViOTP tối đa ~150s). Thời hạn thực tế do vòng lặp bên dưới kiểm soát.
  const callbackPromise = options.web ? undefined : callbackServer.registerState(state, 300000)
  // Tránh "unhandled rejection" khi luồng thoát sớm; lỗi vẫn được bắt ở nơi await bên dưới.
  callbackPromise?.catch(() => {})

  try {
    onStep?.(options.web ? 'Mở trang đăng nhập ChatGPT web...' : 'Mở trang xác thực OpenAI OAuth...')
    await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await BrowserPool.dismissCookieBanner(page).catch(() => {})
    await BrowserPool.handleTurnstile(page, 1500).catch(() => {})

    // BƯỚC 1: Điền email
    onStep?.('Điền email...')
    let emailFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.emailInputs, email, options.web ? 18000 : 6000)
    if (!emailFilled) {
      await BrowserPool.handleTurnstile(page, 2500).catch(() => {})
      emailFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.emailInputs, email, 4000)

      if (!emailFilled) {
        const err = await getPageErrorText(page)
        const seen = await describePage(page)
        callbackServer.cancelState(state)
        return {
          success: false,
          error: err || `Không tìm thấy ô nhập email (trang: ${seen})`,
          retryable: true
        }
      }
    }

    // Submit email
    const clickedEmailBtn = await BrowserPool.clickFirstVisible(page, SELECTORS.emailButtons, 1000)
    if (!clickedEmailBtn) {
      await page.keyboard.press('Enter')
    }

    await page.waitForTimeout(400)
    await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

    // Kiểm tra nhanh lỗi tài khoản sau khi gửi email
    const afterEmailErr = await getPageErrorText(page)
    if (afterEmailErr && (afterEmailErr.includes('not exist') || afterEmailErr.includes('blocked'))) {
      callbackServer.cancelState(state)
      return { success: false, error: afterEmailErr }
    }

    // BƯỚC 2: Chờ và điền mật khẩu (nếu OpenAI nhảy sang Email OTP trước thì ưu tiên bấm chuyển sang mật khẩu)
    onStep?.('Chờ và điền mật khẩu...')
    const waitPwdOrSwitchUntil = Date.now() + 5000
    while (Date.now() < waitPwdOrSwitchUntil) {
      if (await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)) break
      if (await trySwitchToPasswordLogin(page, 250, onStep)) break
      await page.waitForTimeout(200)
    }

    let pwdFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.passwordInputs, password, 6000)
    if (!pwdFilled) {
      // Nếu trang vừa chuyển sang /email-verification nhưng có nút "Log in with password" / "Continue with password"
      const switched = await trySwitchToPasswordLogin(page, 1500, onStep)
      if (switched) {
        pwdFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.passwordInputs, password, 5000)
      }
    }
    if (!pwdFilled) {
      await BrowserPool.handleTurnstile(page, 2500).catch(() => {})
      await trySwitchToPasswordLogin(page, 800, onStep)
      pwdFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.passwordInputs, password, 4000)
    }

    // Có luồng chuyển thẳng sang bước xác minh qua Email hoặc SĐT (không qua ô mật khẩu): xử lý ở vòng lặp bên dưới
    const jumpedToEmailVerify =
      !pwdFilled && /email-verification|email-otp/i.test(page.url())
    const jumpedToPhoneVerify =
      !pwdFilled &&
      (/phone-verification|verify-phone|add-phone|phone-number|sms-verification|\/phone\b/i.test(
        page.url()
      ) ||
        (await BrowserPool.isAnyVisible(page, SELECTORS.phoneInputs)))

    if (!pwdFilled && !jumpedToEmailVerify && !jumpedToPhoneVerify) {
      const errText = await getPageErrorText(page)
      callbackServer.cancelState(state)
      return {
        success: false,
        error: errText || `Không tìm thấy ô nhập mật khẩu (trang: ${getPagePath(page)})`
      }
    }

    let pwdSubmitted = false
    if (pwdFilled) {
      // Submit password
      const clickedPwdBtn = await BrowserPool.clickFirstVisible(page, SELECTORS.passwordButtons, 1000)
      if (!clickedPwdBtn) {
        await page.keyboard.press('Enter')
      }
      pwdSubmitted = true

      await page.waitForTimeout(600)
      await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

      // Kiểm tra nhanh lỗi mật khẩu không chính xác
      if (page.url().includes('/log-in/password') || page.url().includes('/password')) {
        const pwdErr = await getPageErrorText(page)
        if (pwdErr) {
          callbackServer.cancelState(state)
          return { success: false, error: `Mật khẩu không chính xác: "${pwdErr}"` }
        }
      }
    }

    // Mã Email OTP: đọc từ Cloudflare Email Worker hoặc Gmail IMAP (cấu hình ở Cài đặt / Đổi Email).
    const appSettings = await settingsManager.get().catch(() => null)
    const workerCfg = buildEmailLookupConfig(appSettings)
    const routedDomains: string[] = (appSettings?.emailDomains || []).map((d: string) =>
      String(d).toLowerCase()
    )
    const accountDomain = (email.split('@')[1] || '').toLowerCase()
    const viotpApiKey = options.useViotp ? (appSettings?.viotpApiKey || '').trim() : ''

    // BƯỚC 3 & 4: Vòng lặp phát hiện trạng thái (Email OTP, Phone Verify, 2FA, Authorize hoặc Callback)
    onStep?.('Đang xử lý xác thực & ủy quyền...')
    let deadline = Date.now() + 40000
    let otpAttempts = 0
    let lastOtpAt = 0
    let lastOtpCode = ''
    let lastPath = ''
    let consentClicks = 0
    let emailOtpAttempts = 0
    let emailOtpSince = 0
    let phoneVerifyAttempts = 0
    const rejectedEmailCodes = new Set<string>()

    while (Date.now() < deadline) {
      const currentUrl = page.url().toLowerCase()

      // Đã redirect thành công về callback server
      if (
        options.web
          ? isChatGptHome(currentUrl)
          : currentUrl.includes('localhost:1455') || currentUrl.includes('/auth/callback')
      ) {
        break
      }

      // Ghi lại trang hiện tại mỗi khi đổi để biết luồng đang kẹt ở đâu
      const path = getPagePath(page)
      if (path && path !== lastPath) {
        lastPath = path
        onStep?.(`Đang xử lý xác thực (trang: ${path})...`)
      }

      await BrowserPool.handleTurnstile(page, 600).catch(() => {})

      // 0. Trang xác minh qua Email:
      // Lưu ý: nếu đang ở URL trung gian /api/accounts/email-otp/send (Cloudflare check đang redirect),
      // chờ thêm một nhịp thay vì cắt ngang quá sớm!
      if (currentUrl.includes('/api/accounts/email-otp/send')) {
        await page.waitForTimeout(1000)
        continue
      }

      const onEmailVerify =
        currentUrl.includes('email-verification') ||
        (currentUrl.includes('email-otp') && (await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs)))
      if (onEmailVerify) {
        if (!pwdSubmitted && (await trySwitchToPasswordLogin(page, 1200, onStep))) {
          const filledPwdLater = await BrowserPool.fillFirstVisible(
            page,
            SELECTORS.passwordInputs,
            password,
            5000
          )
          if (filledPwdLater) {
            const clickedBtn = await BrowserPool.clickFirstVisible(
              page,
              SELECTORS.passwordButtons,
              1000
            )
            if (!clickedBtn) await page.keyboard.press('Enter')
            pwdSubmitted = true
            await page.waitForTimeout(800)
            await BrowserPool.handleTurnstile(page, 1500).catch(() => {})
            deadline = Math.max(deadline, Date.now() + 30000)
            continue
          }
        }

        if (emailOtpAttempts >= 2) {
          const otpErr = await getPageErrorText(page)
          callbackServer.cancelState(state)
          return {
            success: false,
            error: `Mã Email OTP bị từ chối 2 lần${otpErr ? `: "${otpErr}"` : ''}`
          }
        }
        const hasWorker = Boolean(workerCfg.workerUrl)
        const hasGmail = isGmailImapConfigured(workerCfg.gmailImap)
        if (!hasWorker && !hasGmail) {
          callbackServer.cancelState(state)
          return {
            success: false,
            error:
              'Tài khoản yêu cầu mã xác minh qua Email nhưng chưa cấu hình Gmail IMAP (mục Cài đặt) hoặc Cloudflare Email Worker (mục Đổi Email).'
          }
        }
        const canUseWorker =
          hasWorker && (routedDomains.length === 0 || routedDomains.includes(accountDomain))
        if (!canUseWorker && !hasGmail) {
          callbackServer.cancelState(state)
          return {
            success: false,
            error: `Tài khoản yêu cầu mã Email OTP nhưng domain @${accountDomain} không nằm trong danh sách domain đã route về Worker (${routedDomains.join(', ')}), và chưa cấu hình Gmail IMAP.`
          }
        }

        if (!emailOtpSince) emailOtpSince = Date.now()
        const waitUntil = Date.now() + 75000
        let emailCode: string | null = null
        let attemptPoll = 0
        while (Date.now() < waitUntil) {
          // Nếu trang đã rời khỏi bước xác minh (đã tự nhập tay ở chế độ hiện trình duyệt) thì thôi chờ
          if (!page.url().toLowerCase().includes('email-verification') &&
              !page.url().toLowerCase().includes('email-otp')) {
            break
          }
          attemptPoll++
          try {
            // Chỉ nhận mã đến sau thời điểm gặp trang này (cho phép lệch đồng hồ 20s)
            const c = await fetchEmailOtpOnce(workerCfg, email, emailOtpSince, 20000)
            if (c && !rejectedEmailCodes.has(c)) {
              emailCode = c
              break
            }
          } catch {
            // lỗi mạng tạm thời -> thử lại
          }
          const left = Math.max(0, Math.ceil((waitUntil - Date.now()) / 1000))
          onStep?.(`Tài khoản yêu cầu mã Email OTP, đang chờ Worker nhận mã gửi về ${email} (lần ${attemptPoll}, còn ${left}s)...`)
          await page.waitForTimeout(2500)
        }

        if (emailCode) {
          onStep?.('Đã nhận mã Email OTP từ Worker, đang điền...')
          const filled = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, emailCode, 3000)
          if (filled) {
            const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1000)
            if (!clicked) {
              await page.keyboard.press('Enter')
            }
            emailOtpAttempts++
            rejectedEmailCodes.add(emailCode)
            await page.waitForTimeout(1500)
            // Cho thêm thời gian cho các bước sau khi nhập mã
            deadline = Math.max(deadline, Date.now() + 30000)
            continue
          }
        } else if (
          page.url().toLowerCase().includes('email-verification') ||
          page.url().toLowerCase().includes('email-otp')
        ) {
          callbackServer.cancelState(state)
          return {
            success: false,
            error: `Quá thời gian chờ mã Email OTP gửi về ${email}. Kiểm tra Worker (nút Test kết nối) và Email Routing của domain @${accountDomain}.`,
            retryable: true
          }
        }
        // Trang đã đổi (không còn là bước email) hoặc không điền được -> quay vòng kiểm tra tiếp
        continue
      }

      // 0.5. Trang xác minh số điện thoại: tự động thuê số & lấy mã SMS OTP qua ViOTP (ưu tiên VINAPHONE -> VIETTEL)
      const onPhoneUrl =
        /phone-verification|verify-phone|add-phone|phone-number|sms-verification|\/phone\b/i.test(
          currentUrl
        )
      const hasPhoneInput = await BrowserPool.isAnyVisible(page, SELECTORS.phoneInputs)
      if ((onPhoneUrl || hasPhoneInput) && (!options.useViotp || phoneVerifyAttempts < 2)) {
        if (options.web) {
          return { success: false, error: 'ChatGPT web cũng yêu cầu xác minh số điện thoại' }
        }
        phoneVerifyAttempts++
        const phoneRes = options.useViotp
          ? await handlePhoneVerificationStep(page, viotpApiKey, onStep)
          : { ok: false, error: 'Tài khoản yêu cầu xác minh số điện thoại' }
        if (!phoneRes.ok) {
          callbackServer.cancelState(state)
          const phoneError = phoneRes.error || 'Xác minh số điện thoại thất bại'
          onStep?.(`${phoneError} → chuyển sang chỉ lấy session web...`)
          // Xoá cookie để không bị dẫn lại đúng trang verify của phiên OAuth dở dang.
          await page.context().clearCookies()
          const webRes = await runLoginFlow(page, email, password, totpSecret, onStep, { web: true })
          return webRes.success
            ? webRes
            : { success: false, error: `${phoneError}; lấy session web cũng lỗi: ${webRes.error}` }
        }
        // Gia hạn thời gian chờ các bước tiếp theo (2FA / Authorize / Callback)
        deadline = Math.max(deadline, Date.now() + 45000)
        continue
      }

      // 1. Ô nhập 2FA TOTP: cho phép thử lại 1 lần với mã của chu kỳ 30s kế tiếp nếu bị từ chối
      const isOtpVisible = await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs)
      if (isOtpVisible && (otpAttempts === 0 || Date.now() - lastOtpAt > 4000)) {
        if (!totpSecret) {
          callbackServer.cancelState(state)
          return {
            success: false,
            error: 'Tài khoản yêu cầu mã 2FA nhưng chưa lưu 2FA Secret trong Vault.'
          }
        }

        if (otpAttempts >= 2) {
          const otpErr = await getPageErrorText(page)
          callbackServer.cancelState(state)
          return {
            success: false,
            error: `Mã 2FA bị từ chối 2 lần${otpErr ? `: "${otpErr}"` : ''} — kiểm tra lại 2FA Secret của tài khoản.`
          }
        }

        onStep?.(
          otpAttempts === 0
            ? 'Đang sinh và điền mã xác thực 2FA (TOTP)...'
            : 'Mã 2FA lần trước chưa được chấp nhận, thử lại với mã mới...'
        )
        try {
          const secret = totpSecret.replace(/\s+/g, '')
          let otpCode = authenticator.generate(secret)
          const remaining = 30 - (Math.floor(Date.now() / 1000) % 30)
          // Gần hết chu kỳ, hoặc trùng mã vừa thử -> đợi sang chu kỳ mới
          if (remaining < 3 || otpCode === lastOtpCode) {
            await page.waitForTimeout((remaining + 1) * 1000)
            otpCode = authenticator.generate(secret)
          }

          const filled = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, otpCode, 2500)
          if (filled) {
            const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1000)
            if (!clicked) {
              await page.keyboard.press('Enter')
            }
            otpAttempts++
            lastOtpAt = Date.now()
            lastOtpCode = otpCode
            await page.waitForTimeout(800)
            await BrowserPool.handleTurnstile(page, 1500).catch(() => {})
          }
        } catch (err: any) {
          console.warn('[LoginFlow] Lỗi khi sinh mã TOTP:', err?.message)
        }
        continue
      }

      // 2. Nút Ủy quyền (Consent / Authorize): chỉ bấm khi KHÔNG còn ô nhập 2FA.
      // Trước đây selector "Continue" cũng khớp nút Continue của trang 2FA nên bị bấm lặp
      // và log nhầm là "Đã xác nhận ủy quyền".
      if (!isOtpVisible) {
        const clickedConsent = await BrowserPool.clickFirstVisible(page, SELECTORS.consentButtons, 400)
        if (clickedConsent) {
          consentClicks++
          if (consentClicks === 1) {
            onStep?.(`Đã bấm nút xác nhận ủy quyền (trang: ${getPagePath(page)})...`)
          }
          await page.waitForTimeout(600)
        }
      }

      // 3. Lỗi invalid_state
      if (currentUrl.includes('invalid_state')) {
        callbackServer.cancelState(state)
        return {
          success: false,
          error: 'Lỗi invalid_state (OAuth session timeout)',
          retryable: true
        }
      }

      // 4. Lỗi giới hạn tốc độ / bị chặn
      const sysErr = await getPageErrorText(page)
      if (
        sysErr &&
        (sysErr.toLowerCase().includes('rate limit') ||
          sysErr.toLowerCase().includes('too many') ||
          sysErr.toLowerCase().includes('try again later'))
      ) {
        callbackServer.cancelState(state)
        return { success: false, error: sysErr }
      }

      await page.waitForTimeout(300)
    }

    if (options.web) {
      if (!isChatGptHome(page.url())) {
        const seen = await describePage(page)
        return {
          success: false,
          error: seen.includes('"Just a moment')
            ? `Cloudflare chặn trình duyệt tự động (${getPagePath(page)}). Đăng nhập bằng trình duyệt thật rồi dán session vào trang Import.`
            : `Không vào được ChatGPT web, kẹt ở trang: ${seen}`
        }
      }
      const { accessToken, seen } = await readWebSession(page)
      if (!accessToken) {
        return {
          success: false,
          error: `ChatGPT web không trả access token (${seen})`
        }
      }
      const web = decodeJwt(accessToken)
      onStep?.('Đã lấy session web (không dùng được cho Codex/proxy)')
      return {
        success: true,
        webOnly: true,
        tokens: {
          access_token: accessToken,
          expires_in: web.exp ? Math.max(0, web.exp - Math.floor(Date.now() / 1000)) : undefined
        },
        email: web.email || email,
        accountId: web.accountId,
        planType: web.planType
      }
    }

    // Chờ callbackServer nhận mã code; nếu hết hạn thì báo rõ đang kẹt ở trang nào
    onStep?.('Đang nhận mã code OAuth callback...')
    let code: string
    try {
      code = await callbackPromise!
    } catch (cbErr: any) {
      const pageErr = await getPageErrorText(page)
      const where = await describePage(page)
      callbackServer.cancelState(state)
      return {
        success: false,
        error: `${cbErr?.message || 'Không nhận được callback OAuth'} — kẹt ở trang: ${where}${
          pageErr ? ` | Thông báo: "${pageErr}"` : ''
        }${consentClicks > 0 ? ` | Đã bấm xác nhận ${consentClicks} lần` : ''}`,
        retryable: true
      }
    }

    // Đổi code lấy bộ token OAuth
    onStep?.('Đang trao đổi mã lấy bộ token...')
    const { tokens, error: exchangeErr } = await exchangeCode(code, verifier)
    if (exchangeErr || !tokens) {
      return { success: false, error: exchangeErr || 'Lỗi đổi mã token' }
    }

    const info = decodeJwt(tokens.access_token)
    onStep?.('Đăng nhập thành công!')

    return {
      success: true,
      tokens,
      email: info.email || email,
      accountId: info.accountId,
      planType: info.planType
    }
  } catch (err: any) {
    callbackServer.cancelState(state)
    return { success: false, error: err?.message || String(err) }
  }
}
