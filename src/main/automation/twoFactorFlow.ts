import { Locator, Page } from 'playwright-core'
import { authenticator } from 'otplib'
import { BrowserPool } from './browserPool'
import { SELECTORS } from './selectors'
import { cleanTotp } from '../parsers/inputParser'

export interface TwoFactorResult {
  success: boolean
  action: 'rotate' | 'enable' | 'disable'
  newTotpSecret?: string
  recoveryCodes?: string[]
  error?: string
}

function isValidBase32(str: string): boolean {
  return str.length >= 16 && str.length <= 40 && /^[A-Z2-7]+$/.test(str)
}

/**
 * Đọc text nhanh từ phần tử mà không gây block 30 giây của Playwright
 */
async function getSafeText(locator: any, timeoutMs: number = 400): Promise<string> {
  try {
    if (await locator.isVisible({ timeout: timeoutMs })) {
      return (await locator.innerText({ timeout: timeoutMs })).trim()
    }
  } catch {}
  return ''
}

/**
 * Kiểm tra trạng thái bật/tắt của switch (hỗ trợ cả aria-checked="true"/"false" trên UI mới và data-state="checked"/"unchecked" trên UI cũ)
 */
async function isSwitchCheckedState(sw: Locator | null): Promise<boolean> {
  if (!sw) return false
  try {
    const ariaChecked = await sw.getAttribute('aria-checked')
    if (ariaChecked === 'true') return true
    if (ariaChecked === 'false') return false

    const dataState = await sw.getAttribute('data-state')
    if (dataState === 'checked') return true
    if (dataState === 'unchecked') return false
  } catch {}
  return false
}

/**
 * Kiểm tra xem switch có đang bị khóa bởi Advanced Account Security không
 */
async function isSwitchDisabledByAdvancedProtection(sw: Locator | null): Promise<boolean> {
  if (!sw) return false
  try {
    const ariaDisabled = await sw.getAttribute('aria-disabled')
    if (ariaDisabled === 'true') return true
  } catch {}
  return false
}

/**
 * Định vị switch 2FA Authenticator app trên giao diện Cài đặt Bảo mật mới (/settings/security) và cũ của ChatGPT
 */
export async function getMfaSwitch(page: Page): Promise<Locator | null> {
  // Chiến lược 1: Tìm trực tiếp qua accessible role + name "Authenticator app" (UI mới của ChatGPT gắn aria-labelledby vào label row)
  try {
    const byRoleAuth = page
      .getByRole('switch', { name: /authenticator app|ứng dụng xác thực/i })
      .first()
    if (await byRoleAuth.isVisible({ timeout: 500 }).catch(() => false)) {
      return byRoleAuth
    }
  } catch {}

  // Chiến lược 2: Tìm trong tất cả các phần tử [role="switch"] đang hiển thị trên trang hoặc trong dialog Settings
  // (Loại trừ các switch không liên quan như Lockdown mode, Push notifications, Text message, Enforce CSP, Device code)
  const switches = page.locator('[role="switch"]:visible, button[role="switch"]:visible')
  const count = await switches.count().catch(() => 0)

  let fallbackMfaSwitch: Locator | null = null

  for (let i = 0; i < count; i++) {
    const sw = switches.nth(i)
    const info = await sw
      .evaluate((el) => {
        const labelledBy = el.getAttribute('aria-labelledby')
        const describedBy = el.getAttribute('aria-describedby')
        const ariaLabel = el.getAttribute('aria-label') || ''
        const labelEl = labelledBy ? document.getElementById(labelledBy) : null
        const descEl = describedBy ? document.getElementById(describedBy) : null

        // Chỉ đi ngược lên tối đa phần tử dòng (settings-row / flex justify-between), tránh đi lên toàn bộ trang
        let row: HTMLElement | null = el.parentElement
        for (let k = 0; k < 3 && row; k++) {
          const cls = row.className || ''
          if (
            cls.includes('settings-row') ||
            (cls.includes('flex') && cls.includes('justify-between'))
          ) {
            break
          }
          row = row.parentElement
        }

        return {
          labelText: (labelEl?.innerText || ariaLabel || '').trim(),
          descText: (descEl?.innerText || '').trim(),
          rowText: (row?.innerText || '').trim()
        }
      })
      .catch(() => ({ labelText: '', descText: '', rowText: '' }))

    const combined = `${info.labelText} ${info.descText} ${info.rowText}`

    // Bỏ qua các switch chắc chắn không phải TOTP
    if (
      /lockdown mode|push notification|text message|sms|whatsapp|enforce csp|device code/i.test(
        info.labelText || info.rowText
      )
    ) {
      continue
    }

    // Ưu tiên tuyệt đối dòng "Authenticator app" / "Use one-time codes from an authenticator app"
    if (/authenticator app|ứng dụng xác thực|one-time codes/i.test(combined)) {
      return sw
    }

    // Fallback cho giao diện cũ chỉ có 1 switch "Multi-factor authentication"
    if (!fallbackMfaSwitch && /multi-factor|two-factor|xác thực hai|bảo mật hai/i.test(combined)) {
      fallbackMfaSwitch = sw
    }
  }

  return fallbackMfaSwitch
}

/**
 * Sinh mã OTP 6 số từ Secret Base32, tự động chờ nếu thời gian hiệu lực còn < 3 giây
 */
async function generateFreshOtp(secret: string): Promise<string> {
  const clean = cleanTotp(secret)
  const remaining = 30 - (Math.floor(Date.now() / 1000) % 30)
  if (remaining < 3) {
    await new Promise((r) => setTimeout(r, (remaining + 1) * 1000))
  }
  return authenticator.generate(clean)
}

/**
 * Xử lý quá trình xác thực tài khoản trên auth.openai.com hoặc các trang /auth/enroll_mfa, /auth/disable_mfa
 * Dùng chung cho cả lúc đăng nhập ban đầu và lúc ChatGPT yêu cầu xác thực lại (reauthentication) khi bật/tắt 2FA
 */
async function handleOpenAiAuthFlow(
  page: Page,
  email: string,
  password: string,
  cleanCurrentSecret?: string,
  onStep?: (step: string) => void
): Promise<{ ok: boolean; error?: string }> {
  // Chờ trang redirect từ chatgpt.com/auth/login_with sang auth.openai.com (hoặc chatgpt.com/auth/login) và hiển thị form
  const waitDeadline = Date.now() + 18000
  while (Date.now() < waitDeadline) {
    const u = page.url()
    if (u.includes('chatgpt.com') && !u.includes('/auth/')) break
    const anyReady = await BrowserPool.isAnyVisible(page, [
      ...SELECTORS.emailInputs,
      ...SELECTORS.passwordInputs,
      ...SELECTORS.otpInputs,
      'button:has-text("Confirm it’s you")',
      'button:has-text("Confirm it\'s you")',
      'button:has-text("Xác nhận đó là bạn")'
    ])
    if (anyReady) break
    await page.waitForTimeout(250)
  }

  // Nếu đang ở trang /auth/enroll_mfa hoặc /auth/disable_mfa và có nút "Confirm it's you"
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

  // Bước 1: Điền email nếu có ô email hiển thị (chỉ điền khi chưa ở màn hình password)
  const hasVisiblePasswordNow = await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)
  const emailVisible =
    !hasVisiblePasswordNow && (await BrowserPool.isAnyVisible(page, SELECTORS.emailInputs))
  if (emailVisible) {
    onStep?.('Điền email tài khoản...')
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

      // Nếu xuất phát từ chatgpt.com/auth/login?next=..., sau khi nhấn Continue nó có thể chuyển sang auth.openai.com/log-in và hỏi email thêm 1 lần nữa
      const subDeadline = Date.now() + 15000
      while (Date.now() < subDeadline) {
        if (
          await BrowserPool.isAnyVisible(page, [
            ...SELECTORS.passwordInputs,
            ...SELECTORS.emailInputs,
            ...SELECTORS.otpInputs
          ])
        ) {
          break
        }
        await page.waitForTimeout(250)
      }
      const stillOnEmailOnly =
        !(await BrowserPool.isAnyVisible(page, SELECTORS.passwordInputs)) &&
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

  // Nếu trang hiện màn hình email-verification và có nút "Continue with password", bấm vào để chuyển sang form mật khẩu
  const continueWithPwd = page
    .locator(
      'button:has-text("Continue with password"), a:has-text("Continue with password"), [role="button"]:has-text("Continue with password")'
    )
    .first()
  if (await continueWithPwd.isVisible({ timeout: 1200 }).catch(() => false)) {
    await continueWithPwd.click().catch(() => {})
    await BrowserPool.waitABit(page, 1000)
  }

  // Bước 2: Điền mật khẩu nếu có ô mật khẩu
  const pwdFilled = await BrowserPool.fillFirstVisible(
    page,
    SELECTORS.passwordInputs,
    password,
    12000
  )
  if (pwdFilled) {
    onStep?.('Điền mật khẩu xác thực...')
    await BrowserPool.waitABit(page, 300)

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
          ':is(li, div, span, p, [role="alert"]):is([class*="error" i], [role="alert"]):has-text("Incorrect"), :is(li, div, span, p, [role="alert"]):is([class*="error" i], [role="alert"]):has-text("Wrong password"), :text("Incorrect email address or password"), :text("Wrong password")'
        )
        .first()

      const pwdError = await getSafeText(pwdErrLoc, 400)
      if (pwdError && /incorrect|wrong|invalid|mật khẩu không đúng/i.test(pwdError)) {
        return { ok: false, error: `Mật khẩu không chính xác: "${pwdError}"` }
      }
    }
  }

  // Bước 3: Nếu tài khoản có nhiều phương thức MFA và hiện màn hình chọn phương thức, ưu tiên chọn Authenticator app / TOTP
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

  // Bước 4: Điền mã 2FA TOTP hiện tại nếu trang yêu cầu
  let isOtpRequested = false
  const otpDeadline = Date.now() + 6500
  while (Date.now() < otpDeadline) {
    const url = page.url()
    if (url.includes('chatgpt.com') && !url.includes('/auth/')) {
      break
    }
    for (const sel of SELECTORS.otpInputs) {
      if (
        await page
          .locator(sel)
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        isOtpRequested = true
        break
      }
    }
    if (isOtpRequested) break
    await page.waitForTimeout(300)
  }

  if (isOtpRequested) {
    if (!cleanCurrentSecret) {
      return {
        ok: false,
        error:
          'Tài khoản yêu cầu mã OTP 2FA hiện tại để xác thực nhưng bạn chưa cung cấp 2FA Secret Key cũ.'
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
        if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1500))) {
          await page.keyboard.press('Enter')
        }
        await BrowserPool.waitABit(page, 2000)
      }
    } catch (err: any) {
      return {
        ok: false,
        error: `Lỗi sinh mã OTP hiện tại: ${err?.message || err}`
      }
    }
  }

  return { ok: true }
}

/**
 * Xử lý hộp thoại xác minh danh tính nội bộ (Re-enter Password hoặc Current OTP) hoặc redirect sang auth.openai.com
 */
async function handleIdentityVerificationPrompt(
  page: Page,
  email: string,
  password: string,
  currentTotpSecret?: string,
  onStep?: (step: string) => void,
  timeoutMs: number = 6000
): Promise<boolean> {
  // Nếu ChatGPT chuyển hướng sang auth.openai.com để reauthenticate (cơ chế mới của ChatGPT khi pwd_auth_time > 4 phút hoặc khi tắt MFA)
  if (
    page.url().includes('auth.openai.com') ||
    page.url().includes('/auth/login') ||
    page.url().includes('/auth/enroll_mfa') ||
    page.url().includes('/auth/disable_mfa')
  ) {
    onStep?.('Đang xác thực lại phiên bảo mật (Re-authentication)...')
    await handleOpenAiAuthFlow(page, email, password, currentTotpSecret, onStep)
    try {
      await page.waitForURL(
        (url) => url.hostname.includes('chatgpt.com') && !url.pathname.startsWith('/auth/login'),
        { timeout: 25000 }
      )
    } catch {}
    await BrowserPool.waitABit(page, 1500)
    return true
  }

  const deadline = Date.now() + timeoutMs
  let handledAny = false

  while (Date.now() < deadline) {
    let actionTaken = false

    if (page.url().includes('auth.openai.com')) {
      await handleOpenAiAuthFlow(page, email, password, currentTotpSecret, onStep)
      try {
        await page.waitForURL(
          (url) => url.hostname.includes('chatgpt.com') && !url.pathname.startsWith('/auth/login'),
          { timeout: 25000 }
        )
      } catch {}
      await BrowserPool.waitABit(page, 1500)
      return true
    }

    // 1. Kiểm tra ô nhập mật khẩu xác nhận danh tính trong modal
    const topModal = page.locator(':is([role="alertdialog"], [role="dialog"]):visible').last()
    const pwdInput = (await topModal.isVisible().catch(() => false))
      ? topModal.locator('input[type="password"], input[name="password"]').first()
      : page.locator('input[type="password"], input[name="password"]').first()

    if (await pwdInput.isVisible().catch(() => false)) {
      try {
        await pwdInput.fill(password)
        await BrowserPool.waitABit(page, 200)
        const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.passwordButtons, 1500)
        if (!clicked) {
          await page.keyboard.press('Enter')
        }
        await BrowserPool.waitABit(page, 1500)
        handledAny = true
        actionTaken = true
      } catch {}
    }

    // 2. Kiểm tra ô nhập OTP xác nhận danh tính (chỉ khi chưa ở màn hình hiển thị QR/Secret mới hoặc màn hình "Enter the code" của 2FA mới)
    if (currentTotpSecret) {
      const hasNewQrOrEnrollTitle = await page
        .locator(
          'canvas, svg[aria-label*="QR" i], img[alt*="qr" i], [data-testid*="qr" i], h2:has-text("Add your account to the app"), h2:has-text("Set up an authenticator app"), h2:has-text("Connect your authenticator app")'
        )
        .first()
        .isVisible()
        .catch(() => false)

      if (!hasNewQrOrEnrollTitle) {
        const otpInput = (await topModal.isVisible().catch(() => false))
          ? topModal.locator('input[name="code"], input[inputmode="numeric"]').first()
          : page.locator('input[name="code"], input[inputmode="numeric"]').first()

        if (await otpInput.isVisible().catch(() => false)) {
          try {
            const otp = await generateFreshOtp(currentTotpSecret)
            await otpInput.fill(otp)
            await BrowserPool.waitABit(page, 200)
            const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1500)
            if (!clicked) {
              await page.keyboard.press('Enter')
            }
            await BrowserPool.waitABit(page, 1500)
            handledAny = true
            actionTaken = true
          } catch {}
        }
      }
    }

    if (!actionTaken) {
      break
    }
  }

  return handledAny
}

/**
 * Xử lý xác nhận Tắt 2FA (hỗ trợ cả modal "Remove authentication method?" trên UI mới và trang /auth/disable_mfa)
 */
async function handleDisableConfirmation(
  page: Page,
  email: string,
  password: string,
  currentTotpSecret?: string,
  onStep?: (step: string) => void,
  timeoutMs: number = 8000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  let handled = false

  while (Date.now() < deadline) {
    let actionTaken = false

    // Nếu bị redirect sang auth.openai.com để reauthenticate trước khi mở modal Remove
    if (
      page.url().includes('auth.openai.com') ||
      page.url().includes('/auth/login') ||
      page.url().includes('/auth/disable_mfa')
    ) {
      await handleIdentityVerificationPrompt(page, email, password, currentTotpSecret, onStep, 5000)
      actionTaken = true
    }

    const topModal = page
      .locator(
        ':is([role="alertdialog"], [role="dialog"]):not(:has(#cookie-consent-banner-title)):visible'
      )
      .last()

    if (await topModal.isVisible().catch(() => false)) {
      // Điền mật khẩu nếu có trong dialog
      const pwdInput = topModal.locator('input[type="password"], input[name="password"]').first()
      if (await pwdInput.isVisible().catch(() => false)) {
        await pwdInput.fill(password).catch(() => {})
        await BrowserPool.waitABit(page, 200)
        actionTaken = true
      }

      // Điền OTP nếu có trong dialog
      if (currentTotpSecret) {
        const otpInput = topModal
          .locator('input[name="code"], input[name="verification-code"], input[inputmode="numeric"]')
          .first()
        if (await otpInput.isVisible().catch(() => false)) {
          const otp = await generateFreshOtp(currentTotpSecret)
          await otpInput.fill(otp).catch(() => {})
          await BrowserPool.waitABit(page, 200)
          actionTaken = true
        }
      }

      // Click nút xác nhận Tắt trong dialog (UI mới dùng nút "Remove" trong dialog "Remove authentication method?")
      const confirmBtn = topModal
        .locator(
          'button:is(:has-text("Remove"), :has-text("Disable"), :has-text("Turn off"), :has-text("Gỡ"), :has-text("Xóa"), :has-text("Tắt"), :has-text("Confirm"), [type="submit"]:not(:has-text("Cancel")))'
        )
        .first()

      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click().catch(() => {})
        await BrowserPool.waitABit(page, 1500)
        handled = true
        actionTaken = true
      }
    }

    if (!actionTaken) {
      break
    }
  }

  return handled
}

/**
 * Mở trang Cài đặt Bảo mật (/settings/security) trên giao diện mới của ChatGPT (kèm fallback modal cũ)
 */
async function openSecuritySettings(
  page: Page,
  email: string,
  password: string,
  cleanCurrentSecret?: string,
  onStep?: (step: string) => void
): Promise<Locator | null> {
  await BrowserPool.dismissCookieBanner(page).catch(() => {})

  // Đóng các hộp thoại giới thiệu / onboarding nếu có (nhưng không đóng dialog Settings)
  const dismissOnboarding = page
    .locator(
      'button:has-text("Okay, let\'s go"), button:has-text("Got it"), button:has-text("Skip"), button:has-text("Maybe later")'
    )
    .first()
  if (await dismissOnboarding.isVisible({ timeout: 500 }).catch(() => false)) {
    await dismissOnboarding.click().catch(() => {})
    await BrowserPool.waitABit(page, 500)
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (page.url().includes('auth.openai.com') || page.url().includes('/auth/')) {
      onStep?.('Phát hiện yêu cầu đăng nhập lại khi vào Settings, đang tự động vượt qua...')
      await handleOpenAiAuthFlow(page, email, password, cleanCurrentSecret, onStep)
      try {
        await page.waitForURL(
          (u) =>
            u.hostname.includes('chatgpt.com') &&
            !u.pathname.startsWith('/auth/') &&
            !u.pathname.startsWith('/api/auth/'),
          { timeout: 25000 }
        )
      } catch {}
      await page.waitForTimeout(1500)
    }

    // Kiểm tra nhanh nếu đã ở sẵn trang /settings/security và có switch MFA
    let mfaSwitch = await getMfaSwitch(page)
    if (mfaSwitch) return mfaSwitch

    // Giao diện ChatGPT mới sử dụng route trực tiếp /settings/security thay vì modal /#settings/Security
    onStep?.('Điều hướng tới trang Cài đặt Bảo mật (/settings/security)...')
    if (!page.url().includes('/settings/security')) {
      await page
        .goto('https://chatgpt.com/settings/security', {
          waitUntil: 'domcontentloaded',
          timeout: 25000
        })
        .catch(() => {})
    }

    await BrowserPool.dismissCookieBanner(page).catch(() => {})

    // Chờ trang Security & Login tải xong dữ liệu MFA ("Loading security settings…" biến mất và switch xuất hiện)
    const waitDeadline = Date.now() + 12000
    let redirectedToAuth = false
    while (Date.now() < waitDeadline) {
      if (page.url().includes('auth.openai.com') || page.url().includes('/auth/')) {
        redirectedToAuth = true
        break
      }

      mfaSwitch = await getMfaSwitch(page)
      if (mfaSwitch) return mfaSwitch

      // Nếu có nút Retry do lỗi mạng tạm thời trên trang Security settings
      const retryBtn = page.locator('button:has-text("Retry"), button:has-text("Thử lại")').first()
      if (await retryBtn.isVisible({ timeout: 200 }).catch(() => false)) {
        await retryBtn.click().catch(() => {})
        await BrowserPool.waitABit(page, 1000)
      }

      await BrowserPool.waitABit(page, 400)
    }

    if (!redirectedToAuth) break
  }

  // Fallback: Thử bấm vào tab "Security and login" / "Security" trên thanh điều hướng Settings hoặc mở qua phím tắt Control+,
  onStep?.('Mở tab Bảo mật (Security and login)...')
  const clickedSecTab = await BrowserPool.clickFirstVisible(page, SELECTORS.securityTab, 2000)
  if (clickedSecTab) {
    await BrowserPool.waitABit(page, 1500)
    mfaSwitch = await getMfaSwitch(page)
    if (mfaSwitch) return mfaSwitch
  }

  // Fallback cuối cho giao diện cũ dùng modal Settings
  await page.keyboard.press('Control+,').catch(() => {})
  await BrowserPool.waitABit(page, 1200)
  await BrowserPool.clickFirstVisible(page, SELECTORS.securityTab, 2000)
  await BrowserPool.waitABit(page, 1200)

  return await getMfaSwitch(page)
}

/**
 * Trích xuất mã TOTP Secret Key từ trang bằng 6 chiến lược dự phòng:
 */
export async function extractTotpSecret(page: Page, currentSecret?: string): Promise<string> {
  const oldSecretClean = currentSecret ? cleanTotp(currentSecret) : ''

  // Strategy 0: Check otpauth:// URI in HTML source
  try {
    const html = await page.content()
    const otpMatch = html.match(/otpauth:\/\/totp\/[^"'\s<>]+[?&]secret=([A-Z2-7]{16,40})/i)
    if (otpMatch) {
      const cleaned = cleanTotp(otpMatch[1])
      if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
        return cleaned
      }
    }
  } catch {}

  // Strategy 1: Check inputs (readonly, text, value)
  try {
    const inputVals = await page.locator('input').evaluateAll((els) =>
      els.map((e) => (e as HTMLInputElement).value || e.getAttribute('value') || '')
    )
    for (const val of inputVals) {
      const cleaned = cleanTotp(val)
      if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
        return cleaned
      }
    }
  } catch {}

  // Strategy 2: Check code, pre, span[dir="ltr"] (UI mới của ChatGPT), font-mono, data-testid
  try {
    const codeTexts = await page
      .locator(
        '[data-dd-privacy="hidden"] span[dir="ltr"], span[dir="ltr"].break-all, code, pre, [data-testid*="secret" i], [data-testid*="key" i], .font-mono'
      )
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText || ''))
    for (const text of codeTexts) {
      const cleaned = cleanTotp(text)
      if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
        return cleaned
      }
    }
  } catch {}

  // Strategy 3: Check data-clipboard-text / data-copy-text
  try {
    const clipAttrs = await page
      .locator('[data-clipboard-text], [data-copy-text]')
      .evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-clipboard-text') || e.getAttribute('data-copy-text') || '')
      )
    for (const text of clipAttrs) {
      const cleaned = cleanTotp(text)
      if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
        return cleaned
      }
    }
  } catch {}

  // Strategy 4: Dialog/Modal regex search
  try {
    const dialogTexts = await page
      .locator(':is([role="dialog"], [role="alertdialog"], [data-testid*="modal" i]), body')
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText || ''))
    const base32Regex = /\b([A-Z2-7]{4}(?:\s+[A-Z2-7]{4}){3,7}|[A-Z2-7]{16,40})\b/gi
    for (const fullText of dialogTexts) {
      const matches = fullText.match(base32Regex) || []
      for (const m of matches) {
        const cleaned = cleanTotp(m)
        if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
          return cleaned
        }
      }
    }
  } catch {}

  // Strategy 5: Copy button click & clipboard read / hook
  try {
    const topModal = page.locator(':is([role="dialog"], [role="alertdialog"]):visible').last()
    const copyBtn = topModal
      .locator(
        ':is(button, [role="button"]):text-matches("copy", "i"), button[aria-label*="copy" i], [data-testid*="copy" i]'
      )
      .first()

    if (await copyBtn.isVisible().catch(() => false)) {
      await copyBtn.click({ timeout: 1000 }).catch(() => {})
      await page.waitForTimeout(300)

      const captured = await page.evaluate(() => (window as any).__capturedClipboard || '').catch(() => '')
      if (captured) {
        const cleaned = cleanTotp(captured)
        if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
          return cleaned
        }
      }

      const clipText = await page.evaluate(() => navigator.clipboard?.readText?.().catch(() => ''))
      if (clipText) {
        const cleaned = cleanTotp(clipText)
        if (isValidBase32(cleaned) && (!oldSecretClean || cleaned !== oldSecretClean)) {
          return cleaned
        }
      }
    }
  } catch {}

  return ''
}

export async function runTwoFactorFlow(
  page: Page,
  email: string,
  password: string,
  currentTotpSecret?: string,
  action: 'rotate' | 'enable' | 'disable' = 'rotate',
  onStep?: (step: string) => void
): Promise<TwoFactorResult> {
  const cleanCurrentSecret = cleanTotp(currentTotpSecret)
  let interceptedEnrollSecret = ''
  let enrollmentActivatedViaApi = false

  // Lắng nghe trực tiếp phản hồi API /accounts/mfa/enroll và /accounts/mfa/user/activate_enrollment của ChatGPT
  // Giúp lấy chính xác 100% mã Secret Key ngay khi hộp thoại mở mà không phụ thuộc vào việc đổi tab QR/Key
  const responseHandler = async (res: any) => {
    try {
      const url = res.url()
      if (url.includes('/accounts/mfa/enroll') && res.status() === 200) {
        const data = await res.json().catch(() => null)
        if (data?.secret) {
          const cleaned = cleanTotp(String(data.secret))
          if (isValidBase32(cleaned) && (!cleanCurrentSecret || cleaned !== cleanCurrentSecret)) {
            interceptedEnrollSecret = cleaned
          }
        }
      } else if (url.includes('/accounts/mfa/user/activate_enrollment') && res.status() === 200) {
        const data = await res.json().catch(() => null)
        if (data?.success) {
          enrollmentActivatedViaApi = true
        }
      }
    } catch {}
  }

  page.on('response', responseHandler)

  try {
    // =========================================================================
    // GIAI ĐOẠN 1: ĐĂNG NHẬP VÀO CHATGPT (ĐIỀU HƯỚNG THẲNG TỚI /settings/security)
    // =========================================================================
    onStep?.('Khởi tạo phiên đăng nhập ChatGPT...')
    const authEntryUrl =
      'https://chatgpt.com/auth/login_with?callback_path=%2Fsettings%2Fsecurity&screen_hint=login'

    await page.goto(authEntryUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 35000
    })
    await BrowserPool.waitABit(page, 1000)
    await BrowserPool.dismissCookieBanner(page).catch(() => {})
    await BrowserPool.handleTurnstile(page, 1500).catch(() => {})

    // Thực hiện luồng đăng nhập OpenAI (Email -> Password -> 2FA hiện tại nếu có)
    const loginAuthResult = await handleOpenAiAuthFlow(
      page,
      email,
      password,
      cleanCurrentSecret,
      onStep
    )
    if (!loginAuthResult.ok) {
      return {
        success: false,
        action,
        error: loginAuthResult.error || 'Đăng nhập thất bại'
      }
    }

    // Chờ quá trình đăng nhập hoàn tất và chuyển hướng vào lại chatgpt.com
    onStep?.('Chờ hoàn tất xác thực đăng nhập vào ChatGPT...')
    try {
      await page.waitForURL(
        (url) => url.hostname.includes('chatgpt.com') && !url.pathname.includes('/auth/'),
        { timeout: 35000 }
      )
    } catch {}
    await BrowserPool.waitABit(page, 1800)

    // =========================================================================
    // GIAI ĐOẠN 2: MỞ GIAO DIỆN CÀI ĐẶT BẢO MẬT (/settings/security) TRÊN CHATGPT
    // =========================================================================
    onStep?.('Mở giao diện Cài đặt Bảo mật (Security and login)...')
    let mfaSwitch = await openSecuritySettings(page, email, password, cleanCurrentSecret, onStep)

    // Kiểm tra xem đã đăng nhập thành công vào chatgpt.com chưa
    if (!mfaSwitch && (!page.url().includes('chatgpt.com') || page.url().includes('/auth/'))) {
      const currentUrl = page.url()
      const currentTitle = await page.title().catch(() => '')
      const pageErr = await getSafeText(
        page.locator(':is(li, div, span, p)[class*="error" i], [role="alert"]').first(),
        500
      )
      return {
        success: false,
        action,
        error: `Quá trình đăng nhập chưa hoàn tất (URL: ${currentUrl}, Tiêu đề: "${currentTitle}"${
          pageErr ? `, Thông báo: "${pageErr}"` : ''
        })`
      }
    }

    if (!mfaSwitch) {
      const currentUrl = page.url()
      const currentTitle = await page.title().catch(() => '')
      return {
        success: false,
        action,
        error: `Không tìm thấy mục Authenticator app (2FA) trong Cài đặt Bảo mật của ChatGPT (URL: ${currentUrl}, Tiêu đề: "${currentTitle}")`
      }
    }

    if (await isSwitchDisabledByAdvancedProtection(mfaSwitch)) {
      return {
        success: false,
        action,
        error:
          'Tài khoản đang bật Advanced Account Security nên không thể tắt/đổi Authenticator app trực tiếp khi chưa tắt Advanced Account Security.'
      }
    }

    // =========================================================================
    // GIAI ĐOẠN 3: THỰC HIỆN THAO TÁC 2FA (ROTATE / ENABLE / DISABLE)
    // =========================================================================

    // Nhánh Tắt 2FA cũ (Rotate hoặc Disable)
    if (action === 'rotate' || action === 'disable') {
      onStep?.('Kiểm tra trạng thái Authenticator app hiện tại...')

      mfaSwitch = await getMfaSwitch(page)
      const isSwitchChecked = await isSwitchCheckedState(mfaSwitch)

      if (isSwitchChecked && mfaSwitch) {
        onStep?.('Bấm Tắt Authenticator app cũ...')
        await mfaSwitch.click().catch(() => {})
        await BrowserPool.waitABit(page, 1200)

        // Vòng lặp xử lý reauth (nếu bị chuyển sang auth.openai.com) và bấm nút "Remove" trong dialog "Remove authentication method?"
        const disableDeadline = Date.now() + 25000
        while (Date.now() < disableDeadline) {
          await handleDisableConfirmation(
            page,
            email,
            password,
            cleanCurrentSecret,
            onStep,
            2500
          )

          // Kiểm tra xem đã quay lại trang /settings/security và switch đã về trạng thái tắt chưa
          if (page.url().includes('chatgpt.com')) {
            const curSwitch = await getMfaSwitch(page)
            if (curSwitch && !(await isSwitchCheckedState(curSwitch))) {
              break
            }
          }
          await BrowserPool.waitABit(page, 500)
        }

        // Kiểm tra lại lần cuối xem 2FA cũ đã thực sự tắt chưa
        mfaSwitch = await getMfaSwitch(page)
        if (mfaSwitch && (await isSwitchCheckedState(mfaSwitch))) {
          return {
            success: false,
            action,
            error:
              'Không thể tắt 2FA cũ (Vui lòng kiểm tra lại mật khẩu hoặc 2FA Secret Key hiện tại để xác nhận gỡ phương thức xác thực).'
          }
        }

        onStep?.('Đã gỡ 2FA cũ thành công')
        await BrowserPool.waitABit(page, 1000)
      } else {
        // Fallback kiểm tra nút Disable kiểu cũ nếu không dùng switch
        const oldDisableBtn = page.locator(SELECTORS.mfaDisableButtons.join(', ')).first()
        if (await oldDisableBtn.isVisible().catch(() => false)) {
          await oldDisableBtn.click().catch(() => {})
          await BrowserPool.waitABit(page, 1000)
          await handleDisableConfirmation(page, email, password, cleanCurrentSecret, onStep)
        }
      }

      if (action === 'disable') {
        onStep?.('2FA hiện tại đã ở trạng thái Tắt')
        return { success: true, action: 'disable' }
      }
    }

    // Nhánh Bật 2FA mới (dành cho Rotate hoặc Enable)
    onStep?.('Bắt đầu kích hoạt Authenticator app (2FA) mới...')
    interceptedEnrollSecret = ''
    enrollmentActivatedViaApi = false

    mfaSwitch = await getMfaSwitch(page)
    let isOpenedSetupModal = false

    if (mfaSwitch) {
      const isChecked = await isSwitchCheckedState(mfaSwitch)
      if (!isChecked) {
        await mfaSwitch.click().catch(() => {})
        await BrowserPool.waitABit(page, 1500)
        isOpenedSetupModal = true
      } else if (isChecked && action === 'enable') {
        onStep?.('2FA đã được bật từ trước trên tài khoản này')
        return { success: true, action: 'enable' }
      }
    }

    if (!isOpenedSetupModal) {
      const enableBtnLocator = page.locator(SELECTORS.mfaEnableButtons.join(', ')).first()
      if (await enableBtnLocator.isVisible({ timeout: 3000 }).catch(() => false)) {
        await enableBtnLocator.click().catch(() => {})
        await BrowserPool.waitABit(page, 1500)
        isOpenedSetupModal = true
      } else if (action === 'enable') {
        return { success: true, action: 'enable' }
      } else {
        return {
          success: false,
          action,
          error: 'Không tìm thấy công tắc Bật Authenticator app sau khi gỡ 2FA cũ.'
        }
      }
    }

    // Xử lý nếu ChatGPT yêu cầu xác minh lại danh tính (reauth redirect hoặc modal mật khẩu) trước khi mở hộp thoại thiết lập 2FA
    await handleIdentityVerificationPrompt(page, email, password, cleanCurrentSecret, onStep)
    await BrowserPool.waitABit(page, 800)

    // Gắn hook bắt sự kiện copy clipboard trực tiếp trên trang để tăng tỷ lệ đọc Secret Key lên 100%
    await page
      .evaluate(() => {
        ;(window as any).__capturedClipboard = ''
        if (navigator.clipboard) {
          const orig = navigator.clipboard.writeText
          navigator.clipboard.writeText = async (text: string) => {
            ;(window as any).__capturedClipboard = text
            if (orig) return orig.call(navigator.clipboard, text)
          }
        }
      })
      .catch(() => {})

    // =========================================================================
    // HỖ TRỢ CẢ 2 GIAO DIỆN THIẾT LẬP TOTP MỚI CỦA CHATGPT:
    // 1. Giao diện Guided 4 bước ("Set up an authenticator app" -> "Add your account to the app" [Key / QR code] -> "Enter the code" -> "Authenticator app added")
    // 2. Giao diện Classic Dialog ("Connect your authenticator app" -> "Can’t scan? Enter the code manually" -> "6-digit code" + "Verify")
    // =========================================================================

    // Bước A (Guided UI Step 1 - "intro"): Nếu hiển thị màn hình giới thiệu "Set up an authenticator app", bấm "Continue" để sang bước lấy mã Key/QR
    const guidedIntroHeading = page
      .locator(
        ':is([role="dialog"], [role="alertdialog"]) :is(h1, h2, h3):has-text("Set up an authenticator app"), :is([role="dialog"], [role="alertdialog"]):has-text("Apple Passwords"):has-text("Google Authenticator")'
      )
      .first()

    if (await guidedIntroHeading.isVisible({ timeout: 2500 }).catch(() => false)) {
      onStep?.('Chuyển qua bước giới thiệu ứng dụng xác thực...')
      const introContinueBtn = page
        .locator(
          ':is([role="dialog"], [role="alertdialog"]) button[type="submit"]:has-text("Continue"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Continue"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Tiếp tục")'
        )
        .first()
      if (await introContinueBtn.isVisible().catch(() => false)) {
        await introContinueBtn.click().catch(() => {})
        await BrowserPool.waitABit(page, 1000)
      }
    } else {
      // Nếu là giao diện chọn loại 2FA kiểu cũ
      const authOption = page
        .locator(SELECTORS.authenticatorOption.join(', '))
        .filter({ hasNotText: /google|microsoft|apple/i })
        .first()
      if (await authOption.isVisible({ timeout: 800 }).catch(() => false)) {
        await authOption.click().catch(() => {})
        await BrowserPool.waitABit(page, 800)
      }
    }

    // Bước B (Guided UI Step 2 - "pair" HOẶC Classic Dialog): Đọc mã Base32 Secret Key
    onStep?.('Đọc mã Secret Key 2FA mới...')

    // Chờ tối đa 4 giây để API /accounts/mfa/enroll trả về secret hoặc giao diện render xong QR/Key
    const secretWaitDeadline = Date.now() + 4500
    while (Date.now() < secretWaitDeadline && !interceptedEnrollSecret) {
      const domSecret = await extractTotpSecret(page, cleanCurrentSecret)
      if (domSecret) {
        interceptedEnrollSecret = domSecret
        break
      }
      await page.waitForTimeout(300)
    }

    let newTotpSecret = interceptedEnrollSecret || (await extractTotpSecret(page, cleanCurrentSecret))

    // Nếu chưa lấy được từ API hoặc DOM mặc định (vì mặc định trên Desktop đang chọn tab "QR code"), bấm sang tab "Key" hoặc "Can't scan? Enter the code manually"
    if (!newTotpSecret) {
      const keyTabOrCantScan = page
        .locator(
          ':is([role="dialog"], [role="alertdialog"]) :is(button, [role="tab"], [role="radio"], [role="button"]):text-is("Key"), :is([role="dialog"], [role="alertdialog"]) :is(button, [role="tab"], [role="radio"], [role="button"]):text-is("Khóa"), :is([role="dialog"], [role="alertdialog"]) :is(button, a, [role="button"], span):text-matches("can[\'\u2019]?t scan|trouble scan|manual|setup key|không thể quét", "i")'
        )
        .first()

      if (await keyTabOrCantScan.isVisible({ timeout: 2000 }).catch(() => false)) {
        await keyTabOrCantScan.click().catch(() => {})
        await BrowserPool.waitABit(page, 800)
      } else {
        await BrowserPool.clickFirstVisible(page, SELECTORS.cantScanQrButtons, 2000)
        await BrowserPool.waitABit(page, 800)
      }

      newTotpSecret = interceptedEnrollSecret || (await extractTotpSecret(page, cleanCurrentSecret))
    }

    // Nếu vẫn chưa có, thử click nút Copy ("Copy" / "Copy code" / "Copy setup key") trong dialog
    if (!newTotpSecret) {
      const copyBtn = page
        .locator(':is([role="dialog"], [role="alertdialog"])')
        .locator(
          'button[aria-label*="copy" i], :is(button, [role="button"]):text-matches("copy", "i"), [data-testid*="copy" i]'
        )
        .first()

      if (await copyBtn.isVisible().catch(() => false)) {
        await copyBtn.click().catch(() => {})
        await BrowserPool.waitABit(page, 500)

        const captured = await page
          .evaluate(() => (window as any).__capturedClipboard || '')
          .catch(() => '')
        if (captured) {
          const cleaned = cleanTotp(captured)
          if (isValidBase32(cleaned) && (!cleanCurrentSecret || cleaned !== cleanCurrentSecret)) {
            newTotpSecret = cleaned
          }
        }
      }

      if (!newTotpSecret) {
        newTotpSecret = interceptedEnrollSecret || (await extractTotpSecret(page, cleanCurrentSecret))
      }
    }

    if (!newTotpSecret) {
      const debugUrl = page.url()
      let dialogText = ''
      try {
        const d = page.locator(':is([role="dialog"], [role="alertdialog"]):visible').last()
        if (await d.isVisible()) {
          dialogText = (await d.innerText()).slice(0, 250).replace(/\s+/g, ' ')
        } else {
          dialogText = (await page.innerText('body')).slice(0, 250).replace(/\s+/g, ' ')
        }
      } catch {}

      const visibleButtons = await page
        .locator('button:visible, a:visible')
        .evaluateAll((els) =>
          els
            .map((e) => (e as HTMLElement).innerText?.trim())
            .filter(Boolean)
            .slice(0, 8)
        )
        .catch(() => [])

      return {
        success: false,
        action,
        error: `Không thể đọc mã 2FA Secret Key mới từ giao diện (Nội dung: "${
          dialogText || 'Trống'
        }" | Nút: [${visibleButtons.join(', ')}] | URL: ${debugUrl})`
      }
    }

    onStep?.(`Đã nhận Secret mới (${newTotpSecret.slice(0, 4)}***) - Đang sinh OTP kích hoạt...`)

    // Bước C (Guided UI Step 3 - "verify"): Kiểm tra xem ô nhập mã 6 số (input[name="verification-code"]) đã hiển thị chưa.
    // Trên giao diện Guided mới ("Add your account to the app"), cần bấm nút "Continue" để chuyển sang màn hình "Enter the code".
    let otpInputVisible = false
    for (const sel of SELECTORS.otpInputs) {
      if (
        await page
          .locator(sel)
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        otpInputVisible = true
        break
      }
    }

    if (!otpInputVisible) {
      const advanceToVerifyBtn = page
        .locator(
          ':is([role="dialog"], [role="alertdialog"]) button[type="submit"]:has-text("Continue"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Continue"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Next"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Tiếp tục")'
        )
        .first()

      if (await advanceToVerifyBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await advanceToVerifyBtn.click().catch(() => {})
        await BrowserPool.waitABit(page, 800)
      }
    }

    // Điền mã xác thực 6 số và gửi xác nhận (hỗ trợ tự động thử lại 1 lần nếu mã OTP vừa chạm ranh giới 30 giây)
    for (let attempt = 0; attempt < 2; attempt++) {
      const newOtpCode = await generateFreshOtp(newTotpSecret)
      const filledNewOtp = await BrowserPool.fillFirstVisible(
        page,
        SELECTORS.otpInputs,
        newOtpCode,
        8000
      )

      if (filledNewOtp) {
        const verifySubmitBtn = page
          .locator(
            ':is([role="dialog"], [role="alertdialog"]) button[type="submit"]:is(:has-text("Verify"), :has-text("Continue"), :has-text("Enable"), :has-text("Turn on"), :has-text("Xác minh"), :has-text("Tiếp tục")), :is([role="dialog"], [role="alertdialog"]) button[type="submit"]'
          )
          .first()

        if (await verifySubmitBtn.isVisible().catch(() => false)) {
          await verifySubmitBtn.click().catch(() => {})
        } else if (!(await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 2000))) {
          await page.keyboard.press('Enter')
        }
        await BrowserPool.waitABit(page, 2200)
      }

      if (enrollmentActivatedViaApi) break

      // Kiểm tra nếu đã chuyển sang bước hoàn tất ("Authenticator app added") hoặc modal đã đóng và switch đã bật
      const successHeading = page
        .locator('h2:has-text("Authenticator app added"), [role="dialog"]:has-text("Authenticator app added")')
        .first()
      if (await successHeading.isVisible({ timeout: 500 }).catch(() => false)) {
        break
      }

      const curSwitch = await getMfaSwitch(page)
      if (curSwitch && (await isSwitchCheckedState(curSwitch))) {
        break
      }

      // Kiểm tra thông báo lỗi nếu mã OTP bị từ chối
      const errorAlertLoc = page
        .locator('[role="alert"], [data-testid*="error" i], .text-danger, .text-red-500')
        .first()
      const errorAlert = await getSafeText(errorAlertLoc, 400)
      if (
        errorAlert &&
        /invalid|incorrect|failed|verify|couldn’t verify|couldn't verify|hết hạn|không đúng/i.test(
          errorAlert
        )
      ) {
        if (attempt === 0) {
          onStep?.('Mã OTP chạm mốc đổi phiên, đang thử lại với mã OTP mới...')
          await page.waitForTimeout(3000)
          continue
        }
        return {
          success: false,
          action,
          error: `Mã OTP xác nhận kích hoạt 2FA không được chấp nhận: "${errorAlert}"`
        }
      }
      break
    }

    // Thu thập danh sách Recovery Codes dự phòng (nếu giao diện có hiển thị)
    const recoveryCodes: string[] = []
    const hasRecoverySection = await page
      .locator(':text-matches("recovery code|recovery key|mã khôi phục", "i")')
      .first()
      .isVisible({ timeout: 500 })
      .catch(() => false)

    if (hasRecoverySection) {
      onStep?.('Thu thập mã khôi phục (Recovery Codes)...')
      for (const sel of SELECTORS.recoveryCodeElements) {
        try {
          const text = await page.locator(sel).allInnerTexts()
          for (const t of text) {
            const parts = t
              .split(/\s+/)
              .filter(
                (p) =>
                  p.length >= 8 &&
                  p.length <= 24 &&
                  /^[A-Za-z0-9-]+$/.test(p) &&
                  /\d/.test(p) &&
                  cleanTotp(p) !== newTotpSecret
              )
            recoveryCodes.push(...parts)
          }
          if (recoveryCodes.length > 0) break
        } catch {}
      }
    }

    // Bước D (Guided UI Step 4 - "success"): Bấm nút "Done" trên màn hình "Authenticator app added" để đóng hộp thoại
    const doneBtn = page
      .locator(
        ':is([role="dialog"], [role="alertdialog"]) button[type="submit"]:has-text("Done"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Done"), :is([role="dialog"], [role="alertdialog"]) button:has-text("Hoàn tất")'
      )
      .first()
    if (await doneBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await doneBtn.click().catch(() => {})
      await BrowserPool.waitABit(page, 800)
    } else {
      await BrowserPool.clickFirstVisible(page, SELECTORS.doneButtons, 2000)
    }

    // Nếu sau khi bật TOTP xong, ChatGPT mở gợi ý thêm số điện thoại SMS backup ("Add your phone number"), bấm Cancel để đóng
    const smsBackupModal = page
      .locator(':is([role="dialog"], [role="alertdialog"]):has-text("Add your phone number")')
      .first()
    if (await smsBackupModal.isVisible({ timeout: 800 }).catch(() => false)) {
      await smsBackupModal
        .locator('button:has-text("Cancel"), button:has-text("Hủy")')
        .first()
        .click()
        .catch(() => {})
    }

    onStep?.('Thao tác 2FA hoàn tất thành công!')

    return {
      success: true,
      action,
      newTotpSecret,
      recoveryCodes: recoveryCodes.length > 0 ? Array.from(new Set(recoveryCodes)) : undefined
    }
  } catch (err: any) {
    return { success: false, action, error: err?.message || String(err) }
  } finally {
    page.off('response', responseHandler)
  }
}
