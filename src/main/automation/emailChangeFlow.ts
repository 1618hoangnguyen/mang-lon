import { Page } from 'playwright-core'
import { authenticator } from 'otplib'
import { BrowserPool } from './browserPool'
import { SELECTORS } from './selectors'
import { cleanTotp } from '../parsers/inputParser'
import { settingsManager } from '../store/settings'
import {
  buildEmailLookupConfig,
  fetchEmailOtpOnce,
  hasEmailLookupSource
} from '../services/emailOtpClient'

export interface EmailChangeAccountInput {
  oldEmail: string
  newEmail: string
  password?: string
  totpSecret?: string
}

export interface EmailChangeOptions {
  workerUrl?: string
  workerApiKey?: string
  isCancelled?: () => boolean
}

export interface EmailChangeResult {
  success: boolean
  oldEmail: string
  newEmail: string
  error?: string
  needsManual?: boolean
}

async function getSafeText(locator: any, timeoutMs: number = 400): Promise<string> {
  try {
    if (await locator.isVisible({ timeout: timeoutMs })) {
      return (await locator.innerText({ timeout: timeoutMs })).trim()
    }
  } catch {}
  return ''
}

async function generateFreshOtp(secret: string): Promise<string> {
  const clean = cleanTotp(secret)
  const remaining = 30 - (Math.floor(Date.now() / 1000) % 30)
  if (remaining < 3) {
    await new Promise((r) => setTimeout(r, (remaining + 1) * 1000))
  }
  return authenticator.generate(clean)
}

async function waitForAnyInputOrRedirect(
  page: Page,
  selectors: string[],
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const url = page.url()
    if (url.includes('chatgpt.com') && !url.includes('/auth/')) {
      return false
    }
    for (const sel of selectors) {
      try {
        if (await page.locator(sel).first().isVisible()) {
          return true
        }
      } catch {}
    }
    await page.waitForTimeout(250)
  }
  return false
}

const SWITCH_TO_PASSWORD_SELECTORS = [
  'button:has-text("Continue with password")',
  'a:has-text("Continue with password")',
  'button:has-text("Log in with password")',
  'a:has-text("Log in with password")',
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

async function tryClickSwitchToPassword(
  page: Page,
  timeoutMs = 1800,
  onStep?: (step: string) => void
): Promise<boolean> {
  const clicked = await BrowserPool.clickFirstVisible(page, SWITCH_TO_PASSWORD_SELECTORS, timeoutMs)
  if (clicked) {
    onStep?.('Chuyển sang đăng nhập bằng mật khẩu...')
    await page.waitForTimeout(900)
    await BrowserPool.handleTurnstile(page, 1500).catch(() => {})
    return true
  }
  return false
}

async function handleOpenAiAuthFlow(
  page: Page,
  email: string,
  password: string,
  cleanCurrentSecret?: string,
  onStep?: (step: string) => void,
  workerCfg?: { workerUrl?: string; apiKey?: string }
): Promise<{ ok: boolean; error?: string; needsManual?: boolean }> {
  // Chờ trang redirect từ chatgpt.com/auth/login_with sang auth.openai.com (hoặc chatgpt.com/auth/login) và hiển thị form
  const initialSelectors = [
    ...SELECTORS.emailInputs,
    ...SELECTORS.passwordInputs,
    ...SELECTORS.otpInputs,
    'button:has-text("Confirm it’s you")',
    'button:has-text("Confirm it\'s you")',
    'button:has-text("Xác nhận đó là bạn")'
  ]
  await waitForAnyInputOrRedirect(page, initialSelectors, 18000)

  const confirmItsYouBtn = page
    .locator(
      'button:has-text("Confirm it’s you"), button:has-text("Confirm it\'s you"), button:has-text("Xác nhận đó là bạn")'
    )
    .first()
  if (await confirmItsYouBtn.isVisible({ timeout: 800 }).catch(() => false)) {
    onStep?.('Xác nhận danh tính lại theo yêu cầu của ChatGPT...')
    await confirmItsYouBtn.click().catch(() => {})
    await BrowserPool.waitABit(page, 1200)
  }

  // Nếu đang ở trang chatgpt.com/auth/login (có ô Email address) hoặc auth.openai.com/log-in:
  // Lưu ý: Trên trang /log-in/password của auth.openai.com cũng có 1 ô email (readonly/display), nên chỉ điền email khi CHƯA ở màn hình password
  const hasVisiblePasswordNow = await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)
  const emailVisible =
    !hasVisiblePasswordNow && (await BrowserPool.isAnyVisible(page, SELECTORS.emailInputs))

  if (emailVisible) {
    onStep?.(`Điền email tài khoản (${email})...`)
    const emailFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.emailInputs, email, 10000)
    if (emailFilled) {
      await page.waitForTimeout(250)
      const emailInputLoc = page
        .locator('input[name="email"], input[type="email"], input[placeholder*="email" i]')
        .first()
      const submitEmailBtn = page
        .locator(
          'button[type="submit"][value="email"], button[name="intent"][value="email"], button[type="submit"]:has-text("Continue"):not(:has-text("Google")):not(:has-text("Apple")):not(:has-text("Microsoft")):not(:has-text("phone")):not(:has-text("Phone"))'
        )
        .first()

      if (await submitEmailBtn.isVisible().catch(() => false)) {
        await submitEmailBtn.click().catch(() => {})
      } else if (await emailInputLoc.isVisible().catch(() => false)) {
        await emailInputLoc.press('Enter').catch(() => {})
      } else if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.emailButtons, 1500))) {
        await page.keyboard.press('Enter')
      }

      await BrowserPool.waitABit(page, 1500)
      await BrowserPool.dismissCookieBanner(page).catch(() => {})
      await BrowserPool.handleTurnstile(page, 1500).catch(() => {})

      // Nếu xuất phát từ chatgpt.com/auth/login?next=..., sau khi nhấn Continue ở chatgpt.com nó có thể chuyển tiếp sang auth.openai.com/log-in và hỏi email thêm 1 lần nữa
      await waitForAnyInputOrRedirect(
        page,
        [...SELECTORS.passwordInputs, ...SELECTORS.emailInputs, ...SELECTORS.otpInputs],
        15000
      )
      const stillOnEmailOnly =
        !(await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)) &&
        !(await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs)) &&
        !page.url().includes('email-verification') &&
        (await BrowserPool.isAnyVisible(page, SELECTORS.emailInputs)) &&
        page.url().includes('auth.openai.com')

      if (stillOnEmailOnly) {
        const secondFill = await BrowserPool.fillFirstVisible(
          page,
          SELECTORS.emailInputs,
          email,
          5000
        )
        if (secondFill) {
          await page.waitForTimeout(250)
          await page.keyboard.press('Enter').catch(() => {})
          await BrowserPool.waitABit(page, 1500)
        }
      }

      const emailErrLoc = page
        .locator('[role="alert"], div.error-message, span#error-element-username')
        .first()
      const emailError = await getSafeText(emailErrLoc, 300)
      if (
        emailError &&
        /invalid|wrong|not exist|blocked|disabled|không hợp lệ|không tồn tại/i.test(emailError)
      ) {
        return { ok: false, error: `Lỗi email: "${emailError}"` }
      }
    }
  }

  // Chờ ô mật khẩu hoặc nút chuyển từ Email OTP sang mật khẩu (tối đa 8 giây)
  const waitPwdOrSwitchUntil = Date.now() + 8000
  while (Date.now() < waitPwdOrSwitchUntil) {
    if (await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)) break
    if (await tryClickSwitchToPassword(page, 400, onStep)) break
    const curU = page.url()
    if (curU.includes('chatgpt.com') && !curU.includes('/auth/')) break
    await page.waitForTimeout(250)
  }

  let pwdFilled = await BrowserPool.fillFirstVisible(
    page,
    SELECTORS.passwordInputs,
    password,
    10000
  )
  if (!pwdFilled) {
    if (await tryClickSwitchToPassword(page, 2000, onStep)) {
      pwdFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.passwordInputs, password, 8000)
    }
  }

  if (pwdFilled) {
    onStep?.('Điền mật khẩu xác thực...')
    await page.waitForTimeout(300)

    const submitBtn = page
      .locator(
        'form:not([hidden]) button[type="submit"][value="validate"], form:not([hidden]) button[type="submit"]:has-text("Continue")'
      )
      .first()

    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click().catch(() => {})
    } else if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.passwordButtons, 1500))) {
      await page
        .locator('input[type="password"]')
        .first()
        .press('Enter')
        .catch(() => {})
    }

    await BrowserPool.waitABit(page, 1200)
    await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

    if (page.url().includes('/log-in/password') || page.url().includes('/password')) {
      const pwdErrLoc = page
        .locator(
          ':is(li, div, span, p, [role="alert"]):is([class*="error" i], [role="alert"]):has-text("Incorrect"), :is(li, div, span, p, [role="alert"]):is([class*="error" i], [role="alert"]):has-text("Wrong password"), :text("Incorrect email address or password"), :text("Wrong password"), .react-aria-FieldError'
        )
        .first()

      const pwdError = await getSafeText(pwdErrLoc, 400)
      if (pwdError && /incorrect|wrong|invalid|mật khẩu không đúng/i.test(pwdError)) {
        return { ok: false, error: `Mật khẩu không chính xác: "${pwdError}"` }
      }
    }
  } else {
    const curUrl = page.url()
    if (!(curUrl.includes('chatgpt.com') && !curUrl.includes('/auth/'))) {
      if (curUrl.includes('email-verification') || curUrl.includes('email-otp')) {
        return {
          ok: false,
          needsManual: true,
          error: `OpenAI yêu cầu xác minh Email OTP cho ${email} và không cho chuyển sang mật khẩu (trang: ${curUrl.split('?')[0]})`
        }
      }
      const errText = await getSafeText(page.locator('[role="alert"], .react-aria-FieldError').first(), 300)
      return {
        ok: false,
        error: errText
          ? `Không tới được bước mật khẩu: "${errText}"`
          : `Không tìm thấy ô nhập mật khẩu khi đăng nhập (trang: ${curUrl.split('?')[0]})`
      }
    }
  }

  const chooseTotpBtn = page
    .locator(
      'button[value*="totp" i], button:has-text("Authenticator app"), button:has-text("verification code"), a:has-text("Try another method"), button:has-text("Try another method")'
    )
    .first()
  if (
    page.url().includes('auth.openai.com') &&
    (await chooseTotpBtn.isVisible({ timeout: 600 }).catch(() => false))
  ) {
    const txt = await getSafeText(chooseTotpBtn, 200)
    if (/authenticator|verification code/i.test(txt)) {
      await chooseTotpBtn.click().catch(() => {})
      await BrowserPool.waitABit(page, 800)
    }
  }

  // Chờ bước 2FA TOTP (chỉ nhận khi KHÔNG ở trang email-verification) HOẶC redirect về chatgpt.com
  let isTotpRequested = false
  let isEmailOtpRequested = false
  const otpDeadline = Date.now() + 12000
  while (Date.now() < otpDeadline) {
    const url = page.url().toLowerCase()
    if (url.includes('chatgpt.com') && !url.includes('/auth/')) {
      break
    }
    if (url.includes('email-verification') || url.includes('email-otp')) {
      isEmailOtpRequested = true
      break
    }
    if (await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs)) {
      isTotpRequested = true
      break
    }
    await page.waitForTimeout(300)
  }

  if (isTotpRequested) {
    if (!cleanCurrentSecret) {
      return {
        ok: false,
        needsManual: true,
        error: 'Tài khoản yêu cầu mã OTP 2FA hiện tại nhưng chưa cung cấp 2FA Secret Key'
      }
    }

    onStep?.('Điền mã OTP 2FA hiện tại...')
    try {
      const currentOtp = await generateFreshOtp(cleanCurrentSecret)
      const filledOtp = await BrowserPool.fillFirstVisible(
        page,
        SELECTORS.otpInputs,
        currentOtp,
        8000
      )
      if (filledOtp) {
        await page.waitForTimeout(250)
        if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1500))) {
          await page.keyboard.press('Enter')
        }
        await page.waitForTimeout(1500)
        await BrowserPool.handleTurnstile(page, 1500).catch(() => {})
      }
    } catch (err: any) {
      return {
        ok: false,
        error: `Lỗi sinh mã OTP hiện tại: ${err?.message || err}`
      }
    }
  }

  // Sau khi nhập TOTP, kiểm tra xem OpenAI có yêu cầu thêm bước Email OTP không
  if (!isEmailOtpRequested) {
    const postTotpCheckUntil = Date.now() + 3500
    while (Date.now() < postTotpCheckUntil) {
      const u = page.url().toLowerCase()
      if (u.includes('chatgpt.com') && !u.includes('/auth/')) break
      if (u.includes('email-verification')) {
        isEmailOtpRequested = true
        break
      }
      await page.waitForTimeout(250)
    }
  }

  if (isEmailOtpRequested) {
    const appSettings = await settingsManager.get().catch(() => null)
    const lookupCfg = buildEmailLookupConfig({
      ...appSettings,
      emailWorkerUrl: workerCfg?.workerUrl || appSettings?.emailWorkerUrl,
      emailWorkerApiKey: workerCfg?.apiKey || appSettings?.emailWorkerApiKey
    })
    // Nếu có Worker hoặc Gmail IMAP thì thử đọc OTP tối đa 45s
    if (hasEmailLookupSource(lookupCfg)) {
      onStep?.(`OpenAI yêu cầu thêm mã Email OTP gửi về ${email}, đang thử đọc tự động...`)
      const since = Date.now() - 20000
      let emailOtp: string | null = null
      const waitUntil = Date.now() + 45000
      while (Date.now() < waitUntil) {
        if (!page.url().toLowerCase().includes('email-verification')) break
        try {
          emailOtp = await fetchEmailOtpOnce(lookupCfg, email, since, 20000)
          if (emailOtp) break
        } catch {}
        await page.waitForTimeout(2500)
      }
      if (emailOtp) {
        onStep?.(`Đã nhận mã Email OTP (${emailOtp}) cho ${email}, đang điền...`)
        const filled = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, emailOtp, 4000)
        if (filled) {
          if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1500))) {
            await page.keyboard.press('Enter')
          }
          await page.waitForTimeout(1500)
        }
      } else if (page.url().toLowerCase().includes('email-verification')) {
        return {
          ok: false,
          needsManual: true,
          error: `OpenAI yêu cầu xác minh Email OTP gửi về email cũ (${email}) — không nhận được mã từ Cloudflare Worker (domain không thuộc Worker hoặc email bị chặn).`
        }
      }
    } else {
      return {
        ok: false,
        needsManual: true,
        error: `OpenAI yêu cầu xác minh Email OTP gửi về email cũ (${email}) trước khi vào Settings.`
      }
    }
  }

  // QUAN TRỌNG: Chờ quá trình OAuth callback từ auth.openai.com hoàn tất và trả về chatgpt.com
  // Không gọi page.goto() sớm làm huỷ luồng nhận cookie phiên đăng nhập!
  onStep?.('Đang chờ hoàn tất đồng bộ phiên đăng nhập về ChatGPT...')
  let landedOnChatGpt = false
  try {
    await page.waitForURL(
      (u) =>
        u.hostname.includes('chatgpt.com') &&
        !u.pathname.startsWith('/auth/') &&
        !u.pathname.startsWith('/api/auth/'),
      { timeout: 30000 }
    )
    landedOnChatGpt = true
  } catch {
    const finalUrl = page.url()
    if (finalUrl.includes('chatgpt.com') && !finalUrl.includes('/auth/')) {
      landedOnChatGpt = true
    }
  }
  await page.waitForTimeout(1500)

  if (!landedOnChatGpt) {
    const finalUrl = page.url().split('?')[0]
    const errText = await getSafeText(
      page.locator('[role="alert"], .react-aria-FieldError, .error-message').first(),
      300
    )
    return {
      ok: false,
      error: errText
        ? `Đăng nhập chưa hoàn tất (${finalUrl}): "${errText}"`
        : `Đăng nhập chưa chuyển về được ChatGPT (đang kẹt ở: ${finalUrl})`
    }
  }

  return { ok: true }
}

async function openAccountSettingsPage(
  page: Page,
  oldEmail: string,
  password: string,
  cleanCurrentSecret: string | undefined,
  onProgress?: (step: string) => void,
  workerCfg?: { workerUrl?: string; apiKey?: string }
): Promise<{ ok: boolean; error?: string }> {
  onProgress?.('Đang mở trang Cài đặt tài khoản (Settings -> Account)...')

  for (let attempt = 0; attempt < 3; attempt++) {
    const curUrl = page.url()

    // Nếu bị đẩy về trang login của chatgpt.com hoặc auth.openai.com thì thực hiện đăng nhập ngay
    if (curUrl.includes('auth.openai.com') || curUrl.includes('/auth/')) {
      onProgress?.('Phát hiện yêu cầu đăng nhập lại khi vào Settings, đang tự động vượt qua...')
      const authRes = await handleOpenAiAuthFlow(
        page,
        oldEmail,
        password,
        cleanCurrentSecret,
        onProgress,
        workerCfg
      )
      if (!authRes.ok) return { ok: false, error: authRes.error }
    }

    // Nếu chưa ở /settings/account thì điều hướng tới /settings/account
    if (!page.url().includes('/settings/account')) {
      await page
        .goto('https://chatgpt.com/settings/account', {
          waitUntil: 'domcontentloaded',
          timeout: 25000
        })
        .catch(() => {})
    }

    // Chờ nút "Change email" xuất hiện HOẶC phát hiện nếu bị client-side redirect sang /auth/login
    const waitDeadline = Date.now() + 14000
    let redirectedToAuth = false
    while (Date.now() < waitDeadline) {
      const u = page.url()
      if (u.includes('auth.openai.com') || u.includes('/auth/')) {
        redirectedToAuth = true
        break
      }

      const changeBtnVisible = await page
        .locator(
          'button[aria-label*="Change email" i], button[aria-label*="Edit email" i], button[aria-label*="Đổi email" i], button[aria-label*="Add email" i]'
        )
        .first()
        .isVisible()
        .catch(() => false)

      if (changeBtnVisible) {
        return { ok: true }
      }

      await page.waitForTimeout(400)
    }

    if (!redirectedToAuth) {
      // Nếu không bị redirect sang auth, thử bấm tab Account trên sidebar Settings nếu có
      const accountTab = page
        .locator('button[aria-label="Account"], a[href="/settings/account"], button:has-text("Account")')
        .first()
      if (await accountTab.isVisible({ timeout: 1000 }).catch(() => false)) {
        await accountTab.click().catch(() => {})
        await page.waitForTimeout(1500)
      }
      return { ok: true }
    }
  }

  const finalUrl = page.url().split('?')[0]
  if (finalUrl.includes('/auth/') || finalUrl.includes('auth.openai.com')) {
    return {
      ok: false,
      error: `Không thể mở Settings -> Account do bị chuyển hướng về đăng nhập (${finalUrl})`
    }
  }
  return { ok: true }
}

async function clickChangeEmailButton(page: Page): Promise<boolean> {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const byAria = page
      .locator(
        'button[aria-label*="Change email" i], button[aria-label*="Edit email" i], button[aria-label*="Đổi email" i], button[aria-label*="Add email" i]'
      )
      .first()
    if (await byAria.isVisible().catch(() => false)) {
      await byAria.click()
      return true
    }

    const byRole = page
      .getByRole('button', {
        name: /change email|edit email|đổi email|thay đổi email|add email|thêm email/i
      })
      .first()
    if (await byRole.isVisible().catch(() => false)) {
      await byRole.click()
      return true
    }

    const emailRowBtn = page
      .locator('div, section, li')
      .filter({ hasText: /^Email/i })
      .locator('button[aria-haspopup="dialog"], button')
      .first()
    if (await emailRowBtn.isVisible().catch(() => false)) {
      await emailRowBtn.click()
      return true
    }

    await page.waitForTimeout(300)
  }

  return false
}

export async function runEmailChangeJob(
  page: Page,
  account: EmailChangeAccountInput,
  options: EmailChangeOptions,
  onProgress?: (step: string) => void
): Promise<EmailChangeResult> {
  const { oldEmail, newEmail, password, totpSecret } = account
  const cleanCurrentSecret = totpSecret ? cleanTotp(totpSecret) : undefined
  const workerCfg = { workerUrl: options.workerUrl, apiKey: options.workerApiKey }

  if (!password) {
    return {
      success: false,
      oldEmail,
      newEmail,
      error: 'Cần có mật khẩu để đăng nhập và xác thực đổi Email'
    }
  }

  let verifySuccessViaApi = false
  let beginErrorFromApi: string | null = null
  let cooldownDetected = false

  const responseListener = async (res: any) => {
    try {
      const url: string = res.url()
      if (url.includes('/accounts/change_email/begin') || url.includes('/accounts/add_email/begin')) {
        if (!res.ok() && res.status() !== 401) {
          const data = await res.json().catch(() => null)
          const errCode = data?.error?.code || data?.detail?.code || data?.code || ''
          const errMsg =
            data?.error?.message ||
            data?.detail?.message ||
            (typeof data?.detail === 'string' ? data.detail : '')
          if (errCode === 'sensitive_action_cooldown') {
            cooldownDetected = true
          } else if (errMsg) {
            beginErrorFromApi = errMsg
          }
        }
      } else if (
        url.includes('/accounts/change_email/verify') ||
        url.includes('/accounts/add_email/verify')
      ) {
        if (res.ok()) {
          verifySuccessViaApi = true
        }
      }
    } catch {
      // ignore
    }
  }

  page.on('response', responseListener)

  try {
    onProgress?.(`Đang mở trang đăng nhập ChatGPT (${oldEmail})...`)
    const authEntryUrl =
      'https://chatgpt.com/auth/login_with?callback_path=%2Fsettings%2Faccount&screen_hint=login'
    await page.goto(authEntryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await BrowserPool.waitABit(page, 1200)
    await BrowserPool.dismissCookieBanner(page).catch(() => {})

    const authResult = await handleOpenAiAuthFlow(
      page,
      oldEmail,
      password,
      cleanCurrentSecret,
      onProgress,
      workerCfg
    )
    if (!authResult.ok) {
      return {
        success: false,
        oldEmail,
        newEmail,
        needsManual: authResult.needsManual,
        error: authResult.error || 'Không thể đăng nhập vào ChatGPT'
      }
    }

    onProgress?.('Đăng nhập thành công! Đang mở mục Đổi Email...')
    const settingsRes = await openAccountSettingsPage(
      page,
      oldEmail,
      password,
      cleanCurrentSecret,
      onProgress,
      workerCfg
    )
    if (!settingsRes.ok) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: settingsRes.error || 'Không thể vào trang Settings -> Account'
      }
    }

    const clickedChange = await clickChangeEmailButton(page)
    if (!clickedChange) {
      const curUrl = page.url().split('?')[0]
      return {
        success: false,
        oldEmail,
        newEmail,
        error: `Không tìm thấy nút "Change email" trong Settings -> Account (URL hiện tại: ${curUrl})`
      }
    }

    await page.waitForTimeout(1000)

    const pwdRequiredDialog = page
      .locator('[role="dialog"]')
      .filter({ hasText: /Add a password first|Thêm mật khẩu trước/i })
      .first()
    if (await pwdRequiredDialog.isVisible({ timeout: 800 }).catch(() => false)) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: 'Tài khoản tạo qua Google/Microsoft chưa có mật khẩu riêng trên OpenAI'
      }
    }

    const cooldownDialog = page
      .locator('[role="dialog"]')
      .filter({ hasText: /wait 24 hours|can’t change your email yet|can't change your email yet/i })
      .first()
    if (cooldownDetected || (await cooldownDialog.isVisible({ timeout: 600 }).catch(() => false))) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: 'OpenAI tạm khoá đổi email 24h trên tài khoản này (sensitive_action_cooldown)'
      }
    }

    const newEmailInput = page
      .locator('[role="dialog"] input[name="email"], [role="dialog"] input[type="email"]')
      .first()
    await newEmailInput.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    if (!(await newEmailInput.isVisible().catch(() => false))) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: 'Không tìm thấy ô nhập địa chỉ email mới trong hộp thoại'
      }
    }

    const otpRequestTimestampMs = Date.now() - 60000
    beginErrorFromApi = null
    onProgress?.(`Đang nhập email mới (${newEmail}) và yêu cầu gửi mã xác minh...`)
    await newEmailInput.fill(newEmail)
    await page.waitForTimeout(300)

    const sendBtn = page
      .locator('[role="dialog"]')
      .getByRole('button', {
        name: /send verification email|gửi email xác minh|send|tiếp tục|continue/i
      })
      .first()
    if (await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click()
    } else {
      const submitBtn = page.locator('[role="dialog"] button[type="submit"]').first()
      if (await submitBtn.isVisible().catch(() => false)) {
        await submitBtn.click()
      } else {
        await newEmailInput.press('Enter')
      }
    }

    const codeInput = page
      .locator(
        '[role="dialog"] input[name="verification_code"], [role="dialog"] input[autocomplete="one-time-code"], [role="dialog"] input[inputmode="numeric"]'
      )
      .first()

    // Chờ API /backend-api/accounts/change_email/begin xử lý xong (thường mất 4-7 giây) và hiện ô nhập mã 6 số
    onProgress?.(`Đã bấm gửi mã xác minh tới ${newEmail}, đang chờ hộp thoại nhập mã 6 số...`)
    const verifyStepDeadline = Date.now() + 25000
    let codeInputReady = false

    while (Date.now() < verifyStepDeadline) {
      if (await codeInput.isVisible().catch(() => false)) {
        codeInputReady = true
        break
      }

      if (page.url().includes('auth.openai.com') || page.url().includes('/auth/')) {
        onProgress?.('ChatGPT yêu cầu xác minh lại danh tính trước khi gửi OTP tới email mới...')
        const reauth = await handleOpenAiAuthFlow(
          page,
          oldEmail,
          password,
          cleanCurrentSecret,
          onProgress
        )
        if (!reauth.ok) {
          return {
            success: false,
            oldEmail,
            newEmail,
            error: reauth.error || 'Xác minh lại danh tính thất bại'
          }
        }
        await openAccountSettingsPage(page, oldEmail, password, cleanCurrentSecret, onProgress)
        if (!(await codeInput.isVisible().catch(() => false))) {
          const reopened = await clickChangeEmailButton(page)
          if (reopened) {
            await newEmailInput.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
            if (await newEmailInput.isVisible().catch(() => false)) {
              await newEmailInput.fill(newEmail)
              await page.waitForTimeout(300)
              const submitRetry = page.locator('[role="dialog"] button[type="submit"]').first()
              if (await submitRetry.isVisible().catch(() => false)) {
                await submitRetry.click()
              } else {
                await newEmailInput.press('Enter')
              }
            }
          }
        }
      }

      if (cooldownDetected || (await cooldownDialog.isVisible().catch(() => false))) {
        return {
          success: false,
          oldEmail,
          newEmail,
          error: 'OpenAI tạm khoá đổi email 24h trên tài khoản này (sensitive_action_cooldown)'
        }
      }

      if (beginErrorFromApi) {
        return {
          success: false,
          oldEmail,
          newEmail,
          error: `OpenAI từ chối email mới: ${beginErrorFromApi}`
        }
      }

      const dialogAlert = page.locator('[role="dialog"] [role="alert"]').first()
      if (await dialogAlert.isVisible().catch(() => false)) {
        const alertText = (await dialogAlert.textContent())?.trim()
        if (alertText) {
          return {
            success: false,
            oldEmail,
            newEmail,
            error: `Lỗi từ ChatGPT: ${alertText}`
          }
        }
      }

      await page.waitForTimeout(400)
    }

    if (!codeInputReady && !(await codeInput.isVisible().catch(() => false))) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: 'Không thấy ô nhập mã xác minh 6 số sau khi gửi yêu cầu đổi email'
      }
    }

    let otpCode: string | null = null
    const pollTimeoutMs = 95000
    const pollStart = Date.now()
    let attempt = 0

    while (Date.now() - pollStart < pollTimeoutMs) {
      if (options.isCancelled?.()) {
        return { success: false, oldEmail, newEmail, error: 'Đã huỷ bởi người dùng' }
      }

      if (verifySuccessViaApi) {
        return { success: true, oldEmail, newEmail }
      }

      attempt++
      try {
        const appSettings = await settingsManager.get().catch(() => null)
        const lookupCfg = buildEmailLookupConfig({
          ...appSettings,
          emailWorkerUrl: options.workerUrl || appSettings?.emailWorkerUrl,
          emailWorkerApiKey: options.workerApiKey || appSettings?.emailWorkerApiKey
        })
        otpCode = await fetchEmailOtpOnce(lookupCfg, newEmail, otpRequestTimestampMs)
        if (otpCode) {
          onProgress?.(`Đã nhận mã OTP (${otpCode}) tự động!`)
          break
        }
      } catch {
        // ignore
      }

      const typedVal = await codeInput.inputValue().catch(() => '')
      if (/^\d{6}$/.test(typedVal.trim())) {
        otpCode = typedVal.trim()
        break
      }

      const remainingSec = Math.max(0, Math.ceil((pollTimeoutMs - (Date.now() - pollStart)) / 1000))
      onProgress?.(
        options.workerUrl?.trim()
          ? `Đang chờ mã OTP 6 số gửi về ${newEmail} qua Cloudflare Worker (lần #${attempt}, còn ${remainingSec}s)...`
          : `Đang chờ bạn nhập mã OTP 6 số gửi về ${newEmail} trên trình duyệt (còn ${remainingSec}s)...`
      )

      await page.waitForTimeout(3000)
    }

    if (!otpCode && !verifySuccessViaApi) {
      return {
        success: false,
        oldEmail,
        newEmail,
        needsManual: true,
        error: `Quá thời gian chờ mã OTP 6 số cho ${newEmail}`
      }
    }

    if (otpCode && !verifySuccessViaApi) {
      onProgress?.(`Đang điền mã xác minh ${otpCode} và xác nhận đổi sang ${newEmail}...`)
      await codeInput.fill(otpCode)
      await page.waitForTimeout(300)

      const verifyBtn = page
        .locator('[role="dialog"]')
        .getByRole('button', { name: /verify|xác minh|xác nhận|submit|continue/i })
        .first()
      if (await verifyBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await verifyBtn.click()
      } else {
        const submitBtn = page.locator('[role="dialog"] button[type="submit"]').first()
        if (await submitBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
          await submitBtn.click()
        } else {
          await codeInput.press('Enter')
        }
      }

      const verifyStart = Date.now()
      while (Date.now() - verifyStart < 20000) {
        if (verifySuccessViaApi) break

        const currUrl = page.url()
        if (
          currUrl.includes('logout') ||
          currUrl.includes('auth.openai.com') ||
          currUrl.includes('/auth/login')
        ) {
          verifySuccessViaApi = true
          break
        }

        const errEl = page.locator('[role="dialog"] [role="alert"]').first()
        if (await errEl.isVisible({ timeout: 300 }).catch(() => false)) {
          const errText = (await errEl.textContent())?.trim()
          if (errText) {
            return {
              success: false,
              oldEmail,
              newEmail,
              error: `Mã OTP không hợp lệ hoặc lỗi xác nhận: ${errText}`
            }
          }
        }

        // Nếu sau 3s mà hộp thoại nhập mã đã đóng hoàn toàn và không có thông báo lỗi -> Đã xác nhận thành công
        if (
          Date.now() - verifyStart > 3000 &&
          !(await codeInput.isVisible().catch(() => false)) &&
          !(await page.locator('[role="dialog"]').isVisible().catch(() => false))
        ) {
          verifySuccessViaApi = true
          break
        }

        await page.waitForTimeout(500)
      }
    }

    if (!verifySuccessViaApi) {
      return {
        success: false,
        oldEmail,
        newEmail,
        error: 'Chưa xác nhận được trạng thái đổi Email hoàn tất từ máy chủ OpenAI'
      }
    }

    onProgress?.(`Đã đổi email thành công: ${oldEmail} -> ${newEmail}!`)
    return {
      success: true,
      oldEmail,
      newEmail
    }
  } catch (err: any) {
    return {
      success: false,
      oldEmail,
      newEmail,
      error: err?.message || String(err)
    }
  } finally {
    page.off('response', responseListener)
  }
}
