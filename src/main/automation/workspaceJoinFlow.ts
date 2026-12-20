import { Page } from 'playwright-core'
import { authenticator } from 'otplib'
import { BrowserPool } from './browserPool'
import { SELECTORS } from './selectors'
import { settingsManager } from '../store/settings'
import {
  buildEmailLookupConfig,
  fetchEmailOtpOnce,
  hasEmailLookupSource
} from '../services/emailOtpClient'
import { cleanTotp } from '../parsers/inputParser'
import { describePage } from './loginFlow'

export interface WorkspaceJoinResult {
  success: boolean
  email: string
  error?: string
}

const ACCEPT_INVITE_BUTTONS = [
  'button:has-text("Accept invite")',
  'button:has-text("Accept invitation")',
  'button:has-text("Join workspace")',
  'button:has-text("Join team")',
  'button:has-text("Join")',
  'button:has-text("Accept")',
  'button:has-text("Chấp nhận lời mời")',
  'button:has-text("Tham gia")',
  'a:has-text("Accept invite")',
  'a:has-text("Join workspace")',
  'a:has-text("Chấp nhận lời mời")',
  'a:has-text("Tham gia")'
]

/** Link lấy từ email là dữ liệu ngoài: chỉ mở trang của OpenAI, vì phiên đang đăng nhập. */
export function isTrustedInviteLink(link: string): boolean {
  try {
    const u = new URL(link)
    return u.protocol === 'https:' && /(^|\.)(openai|chatgpt)\.com$/.test(u.hostname)
  } catch {
    return false
  }
}

/**
 * Tự động đăng nhập ChatGPT Web và chấp nhận lời mời vào Workspace (Auto-Join Seat)
 */
export async function runWorkspaceJoinFlow(
  page: Page,
  email: string,
  password: string,
  totpSecret?: string,
  onStep?: (step: string) => void,
  // Có link từ thư mời thì mở link đó; người gọi tự xác nhận seat qua danh sách thành viên.
  inviteLink?: string
): Promise<WorkspaceJoinResult> {
  try {
    if (inviteLink && !isTrustedInviteLink(inviteLink)) {
      const host = URL.canParse(inviteLink) ? new URL(inviteLink).hostname : 'không đọc được'
      return { success: false, email, error: `Link mời trỏ tới ${host}, không phải trang OpenAI nên không mở` }
    }

    onStep?.(`[Auto-Join] Mở chatgpt.com để đăng nhập ${email}...`)
    await page.goto('https://chatgpt.com/auth/login', {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    })
    await BrowserPool.dismissCookieBanner(page).catch(() => {})
    await BrowserPool.handleTurnstile(page, 2000).catch(() => {})

    // Nếu trang hiển thị nút "Log in" trước khi vào form email
    const loginTrigger = page
      .locator('button[data-testid="login-button"], button:has-text("Log in")')
      .first()
    if (await loginTrigger.isVisible({ timeout: 2500 }).catch(() => false)) {
      await loginTrigger.click().catch(() => {})
      await page.waitForTimeout(1200)
    }

    // Bước 1: Điền email
    onStep?.(`[Auto-Join] Điền email ${email}...`)
    const emailFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.emailInputs, email, 12000)
    if (emailFilled) {
      const clickedEmail = await BrowserPool.clickFirstVisible(page, SELECTORS.emailButtons, 1500)
      if (!clickedEmail) await page.keyboard.press('Enter')
      await page.waitForTimeout(1000)
      await BrowserPool.handleTurnstile(page, 2000).catch(() => {})
    }

    // Bước 2: Điền mật khẩu
    const continueWithPwd = page
      .locator(
        'button:has-text("Continue with password"), a:has-text("Continue with password")'
      )
      .first()
    if (await continueWithPwd.isVisible({ timeout: 1200 }).catch(() => false)) {
      await continueWithPwd.click().catch(() => {})
      await page.waitForTimeout(800)
    }

    onStep?.(`[Auto-Join] Điền mật khẩu...`)
    const pwdFilled = await BrowserPool.fillFirstVisible(page, SELECTORS.passwordInputs, password, 10000)
    if (pwdFilled) {
      const clickedPwd = await BrowserPool.clickFirstVisible(page, SELECTORS.passwordButtons, 1500)
      if (!clickedPwd) await page.keyboard.press('Enter')
      await page.waitForTimeout(1200)
      await BrowserPool.handleTurnstile(page, 2000).catch(() => {})
    }

    // Bước 3: Chờ xử lý Email OTP / 2FA TOTP và vào trang ChatGPT chính
    const appSettings = await settingsManager.get().catch(() => null)
    const workerCfg = buildEmailLookupConfig(appSettings)

    const authDeadline = Date.now() + 75000
    let totpTried = 0
    let emailOtpSince = 0

    while (Date.now() < authDeadline) {
      const url = page.url().toLowerCase()
      if (url.includes('chatgpt.com') && !url.includes('/auth/')) {
        break
      }

      await BrowserPool.handleTurnstile(page, 600).catch(() => {})

      // Email OTP
      if (url.includes('email-verification') || url.includes('email-otp')) {
        if (!emailOtpSince) emailOtpSince = Date.now()
        if (hasEmailLookupSource(workerCfg)) {
          onStep?.(`[Auto-Join] Chờ mã Email OTP cho ${email}...`)
          const code = await fetchEmailOtpOnce(workerCfg, email, emailOtpSince, 20000).catch(() => null)
          if (code) {
            const filled = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, code, 2500)
            if (filled) {
              const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1000)
              if (!clicked) await page.keyboard.press('Enter')
              await page.waitForTimeout(1500)
              continue
            }
          }
        }
        await page.waitForTimeout(2500)
        continue
      }

      // 2FA TOTP
      if (totpSecret && totpTried < 2 && (await BrowserPool.isAnyVisible(page, SELECTORS.otpInputs))) {
        onStep?.(`[Auto-Join] Điền mã 2FA TOTP...`)
        const secret = cleanTotp(totpSecret)
        const remaining = 30 - (Math.floor(Date.now() / 1000) % 30)
        if (remaining < 3) await page.waitForTimeout((remaining + 1) * 1000)
        const code = authenticator.generate(secret)
        const filled = await BrowserPool.fillFirstVisible(page, SELECTORS.otpInputs, code, 2500)
        if (filled) {
          const clicked = await BrowserPool.clickFirstVisible(page, SELECTORS.otpButtons, 1000)
          if (!clicked) await page.keyboard.press('Enter')
          totpTried++
          await page.waitForTimeout(1500)
          continue
        }
      }

      await page.waitForTimeout(500)
    }

    const landed = page.url().toLowerCase()
    if (!landed.includes('chatgpt.com') || landed.includes('/auth/')) {
      return { success: false, email, error: `Chưa đăng nhập được ChatGPT, kẹt ở trang: ${await describePage(page)}` }
    }

    if (inviteLink) {
      onStep?.(`[Auto-Join] Mở link trong thư mời...`)
      await page.goto(inviteLink, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForTimeout(3000)
      const clicked = await BrowserPool.clickFirstVisible(page, ACCEPT_INVITE_BUTTONS, 5000)
      if (clicked) await page.waitForTimeout(3000)
      // Lời mời có thể tự nhận khi mở link, nên người gọi vẫn kiểm tra danh sách thành viên; lỗi này chỉ để biết kẹt ở trang nào.
      return clicked
        ? { success: true, email }
        : { success: false, email, error: `không thấy nút tham gia ở trang: ${await describePage(page)}` }
    }

    // Bước 4: Quét và bấm nút Accept Invite / Join Workspace trên chatgpt.com
    onStep?.(`[Auto-Join] Kiểm tra lời mời Workspace cho ${email}...`)
    await page.waitForTimeout(2000)

    let accepted = false
    const joinDeadline = Date.now() + 20000
    while (Date.now() < joinDeadline) {
      const clicked = await BrowserPool.clickFirstVisible(page, ACCEPT_INVITE_BUTTONS, 1200)
      if (clicked) {
        accepted = true
        onStep?.(`[Auto-Join] Đã bấm chấp nhận lời mời vào Workspace, đang hoàn tất...`)
        await page.waitForTimeout(2500)
        // Một số luồng có thêm nút "Continue" / "Okay, let's go" sau khi bấm Accept
        await BrowserPool.clickFirstVisible(
          page,
          ['button:has-text("Continue")', 'button:has-text("Okay")', 'button:has-text("Get started")'],
          1500
        ).catch(() => {})
        await page.waitForTimeout(1500)
        break
      }
      await page.waitForTimeout(600)
    }

    if (!accepted) {
      // Thử mở trang invites/workspace trực tiếp nếu modal không tự bật
      await page.goto('https://chatgpt.com/?invite=1', {
        waitUntil: 'domcontentloaded',
        timeout: 20000
      }).catch(() => {})
      await page.waitForTimeout(2000)
      accepted = await BrowserPool.clickFirstVisible(page, ACCEPT_INVITE_BUTTONS, 3000)
    }

    if (!accepted) {
      return {
        success: false,
        email,
        error:
          'Đã đăng nhập được ChatGPT nhưng không thấy nút "Accept invite / Join workspace" (có thể tài khoản đã tham gia hoặc lời mời chưa tới).'
      }
    }

    onStep?.(`[Auto-Join] ${email} đã tham gia Workspace thành công!`)
    return { success: true, email }
  } catch (err: any) {
    return {
      success: false,
      email,
      error: err?.message || String(err)
    }
  }
}
