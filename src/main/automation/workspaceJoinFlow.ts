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
  /** OpenAI báo Workspace không còn seat trống (vd: Your requested seat has been filled / On hold) */
  seatFilled?: boolean
  error?: string
}

const ACCEPT_INVITE_BUTTONS = [
  'button:has-text("Accept invite")',
  'button:has-text("Accept invitation")',
  'button:has-text("Join workspace")',
  'button:has-text("Join team")',
  'button:has-text("Join now")',
  'button:has-text("Accept")',
  'button:has-text("Chấp nhận lời mời")',
  'button:has-text("Tham gia")',
  'a:has-text("Accept invite")',
  'a:has-text("Join workspace")',
  'a:has-text("Chấp nhận lời mời")',
  'a:has-text("Tham gia")'
]

const TRY_AGAIN_BUTTONS = [
  'button:has-text("Try again")',
  'button:has-text("Retry")',
  'button:has-text("Thử lại")'
]

const FOLLOWUP_JOIN_BUTTONS = [
  'button:has-text("Continue")',
  'button:has-text("Confirm")',
  'button:has-text("Start with")',
  'button:has-text("Start fresh")',
  'button:has-text("Keep personal")',
  'button:has-text("Skip")',
  'button:has-text("Okay")',
  'button:has-text("Get started")',
  'button:has-text("Tiếp tục")',
  'button:has-text("Xác nhận")'
]

const ACCEPT_INVITE_TIMEOUT_MS = 35000
const MAX_TRY_AGAIN_CLICKS = 3

export interface AcceptInviteTimings {
  settleMs?: number
  initialWaitMs?: number
  pollMs?: number
  afterClickMs?: number
  afterTryAgainMs?: number
  timeoutMs?: number
}

/**
 * Mở link mời Workspace và chờ trang /accept-invite xử lý xong hoàn toàn:
 * - Đợi qua trạng thái spinner "Joining workspace…" (không đóng trình duyệt giữa chừng)
 * - Tự bấm "Try again" tối đa 3 lần nếu OpenAI báo lỗi tạm "Couldn't finish accepting your invite"
 * - Bấm nút Accept/Join và các bước xác nhận tiếp theo (nếu có) cho đến khi rời khỏi /accept-invite
 */
export async function acceptInviteOnPage(
  page: Page,
  email: string,
  inviteLink: string,
  onStep?: (step: string) => void,
  timings: AcceptInviteTimings = {}
): Promise<WorkspaceJoinResult> {
  const settleMs = timings.settleMs ?? 1500
  const initialWaitMs = timings.initialWaitMs ?? 2000
  const pollMs = timings.pollMs ?? 1500
  const afterClickMs = timings.afterClickMs ?? 2500
  const afterTryAgainMs = timings.afterTryAgainMs ?? 3000
  const timeoutMs = timings.timeoutMs ?? ACCEPT_INVITE_TIMEOUT_MS

  // Đợi session chatgpt.com sau đăng nhập ổn định trước khi nhảy sang /accept-invite
  await page.waitForLoadState('networkidle', { timeout: Math.max(1000, settleMs * 3) }).catch(() => {})
  if (settleMs > 0) await page.waitForTimeout(settleMs)

  onStep?.(`[Auto-Join] Mở link trong thư mời...`)
  await page.goto(inviteLink, { waitUntil: 'domcontentloaded', timeout: 30000 })
  if (initialWaitMs > 0) await page.waitForTimeout(initialWaitMs)

  const deadline = Date.now() + timeoutMs
  let tryAgainCount = 0
  let loggedJoining = false

  while (Date.now() < deadline) {
    const curUrl = (page.url() || '').toLowerCase()
    const bodyText = ((await page.innerText('body').catch(() => '')) || '').toLowerCase()

    const onAcceptPage =
      curUrl.includes('/accept-invite') ||
      curUrl.includes('accept_wid=') ||
      bodyText.includes('accept invite') ||
      bodyText.includes('joining workspace') ||
      bodyText.includes('accepting your invite') ||
      bodyText.includes('accepting invite')

    // Đã rời khỏi trang /accept-invite và không bị đẩy ngược về /auth/ -> hoàn tất
    if (curUrl.includes('chatgpt.com') && !curUrl.includes('/auth/') && !onAcceptPage) {
      await BrowserPool.clickFirstVisible(page, FOLLOWUP_JOIN_BUTTONS, 1200).catch(() => false)
      if (settleMs > 0) await page.waitForTimeout(settleMs)
      return { success: true, email }
    }

    // 1. OpenAI báo seat đã đầy / đang bị giữ (On hold) -> dừng ngay, không bấm nhầm "Send a request to the owner to join"
    const isSeatFilled =
      bodyText.includes('requested seat has been filled') ||
      bodyText.includes('seat has been filled') ||
      bodyText.includes('no available seats') ||
      bodyText.includes('no seats available') ||
      bodyText.includes('send a request to the owner to join')
    if (isSeatFilled) {
      return {
        success: false,
        email,
        seatFilled: true,
        error: `Workspace không còn seat trống (OpenAI báo: Your requested seat has been filled / seat đang bị giữ On hold): ${await describePage(page)}`
      }
    }

    // 2. Đang quay spinner "Joining workspace…" -> kiên nhẫn chờ, không đóng trình duyệt
    const isJoiningSpinner =
      bodyText.includes('joining workspace') ||
      bodyText.includes('accepting invite') ||
      bodyText.includes('đang tham gia')
    if (isJoiningSpinner) {
      if (!loggedJoining) {
        onStep?.(`[Auto-Join] Đang chờ ChatGPT hoàn tất tham gia Workspace...`)
        loggedJoining = true
      }
      if (pollMs > 0) await page.waitForTimeout(pollMs)
      continue
    }

    // 2. Trang báo lỗi tạm ("Couldn't finish accepting your invite") -> bấm Try again
    const hasTempError =
      bodyText.includes("couldn't finish") ||
      bodyText.includes('couldn’t finish') ||
      bodyText.includes('something went wrong') ||
      bodyText.includes('try again')
    if (hasTempError) {
      if (tryAgainCount < MAX_TRY_AGAIN_CLICKS) {
        const retried = await BrowserPool.clickFirstVisible(page, TRY_AGAIN_BUTTONS, 1500)
        if (retried) {
          tryAgainCount++
          loggedJoining = false
          onStep?.(
            `[Auto-Join] Trang chấp nhận lời mời báo lỗi tạm → bấm Try again (${tryAgainCount}/${MAX_TRY_AGAIN_CLICKS})...`
          )
          if (afterTryAgainMs > 0) await page.waitForTimeout(afterTryAgainMs)
          continue
        }
      } else {
        return {
          success: false,
          email,
          error: `ChatGPT báo lỗi chấp nhận lời mời sau ${MAX_TRY_AGAIN_CLICKS} lần Try again: ${await describePage(page)}`
        }
      }
    }

    // 3. Bấm nút Accept / Join workspace (nếu có)
    const clickedAccept = await BrowserPool.clickFirstVisible(page, ACCEPT_INVITE_BUTTONS, 1500)
    if (clickedAccept) {
      loggedJoining = false
      onStep?.(`[Auto-Join] Đã bấm nút tham gia Workspace, đang chờ hoàn tất...`)
      if (afterClickMs > 0) await page.waitForTimeout(afterClickMs)
      continue
    }

    // 4. Bấm bước xác nhận tiếp theo trên /accept-invite (vd: Continue / Confirm / Keep personal / Skip)
    const clickedFollowup = await BrowserPool.clickFirstVisible(page, FOLLOWUP_JOIN_BUTTONS, 1200)
    if (clickedFollowup) {
      loggedJoining = false
      onStep?.(`[Auto-Join] Đã bấm bước xác nhận tiếp theo trên trang mời...`)
      if (afterClickMs > 0) await page.waitForTimeout(afterClickMs)
      continue
    }

    if (pollMs > 0) await page.waitForTimeout(pollMs)
  }

  // Kiểm tra chốt một lần nữa sau khi hết vòng chờ
  const finalUrl = (page.url() || '').toLowerCase()
  if (finalUrl.includes('chatgpt.com') && !finalUrl.includes('/accept-invite') && !finalUrl.includes('/auth/')) {
    return { success: true, email }
  }

  return {
    success: false,
    email,
    error: `chưa hoàn tất chấp nhận lời mời ở trang: ${await describePage(page)}`
  }
}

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
      return await acceptInviteOnPage(page, email, inviteLink, onStep)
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
