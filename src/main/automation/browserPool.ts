import fs from 'fs'
import { chromium, Browser, BrowserContext, Page } from 'playwright-core'

export interface LaunchOptions {
  headless?: boolean
  proxy?: string
  channel?: 'chrome' | 'msedge' | 'custom'
  customPath?: string
}

function findLinuxChromiumExecutable(): string | undefined {
  const envCandidates = [
    process.env.CHROMIUM_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  ].filter(Boolean) as string[]

  for (const p of envCandidates) {
    if (fs.existsSync(p)) return p
  }

  // Ưu tiên Chromium chính chủ của Playwright (tránh lỗi snap sandbox trên Ubuntu)
  try {
    const pwExec = chromium.executablePath()
    if (pwExec && fs.existsSync(pwExec)) return pwExec
  } catch {}

  const systemCandidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ]

  for (const p of systemCandidates) {
    if (fs.existsSync(p)) return p
  }
  return undefined
}

export function resolveBrowserProxy(explicitProxy?: string): { server: string; bypass: string } | undefined {
  const server = (
    explicitProxy ||
    process.env.CODEX_PROXY_URL ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy ||
    ''
  ).trim()
  if (!server) return undefined
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || 'localhost,127.0.0.1,::1').trim()
  return { server, bypass }
}

export class BrowserPool {
  private static sharedBrowser: Browser | null = null

  public static async getSharedBrowser(options: LaunchOptions = {}): Promise<Browser> {
    if (this.sharedBrowser && this.sharedBrowser.isConnected()) {
      return this.sharedBrowser
    }

    const isLinux = process.platform === 'linux'
    // Trên VPS Linux không có DISPLAY thì luôn ép headless để không crash
    const headless = isLinux && !process.env.DISPLAY ? true : options.headless ?? true
    const channel = options.channel || 'chrome'
    const proxyConfig = resolveBrowserProxy(options.proxy)

    const launchArgs = [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-save-password-bubble',
      '--disable-features=PasswordManagerOnboarding,PasswordLeakDetection',
      '--window-size=1280,800',
      '--disable-infobars',
      ...(isLinux ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'] : [])
    ]

    try {
      const linuxExec = isLinux ? findLinuxChromiumExecutable() : undefined
      if (options.customPath || linuxExec) {
        this.sharedBrowser = await chromium.launch({
          executablePath: options.customPath || linuxExec,
          headless,
          args: launchArgs,
          ...(proxyConfig ? { proxy: proxyConfig } : {})
        })
      } else {
        this.sharedBrowser = await chromium.launch({
          channel,
          headless,
          args: launchArgs,
          ...(proxyConfig ? { proxy: proxyConfig } : {})
        })
      }
    } catch (err: any) {
      console.warn(`[BrowserPool] Channel ${channel} failed, attempting fallback:`, err?.message)
      try {
        this.sharedBrowser = await chromium.launch({
          ...(isLinux ? {} : { channel: 'msedge' }),
          headless,
          args: launchArgs,
          ...(proxyConfig ? { proxy: proxyConfig } : {})
        })
      } catch (fallbackErr) {
        throw new Error(
          `Không thể mở trình duyệt Chrome/Chromium/Edge: ${err?.message || fallbackErr}`
        )
      }
    }

    return this.sharedBrowser
  }

  public static async closeSharedBrowser(): Promise<void> {
    if (this.sharedBrowser) {
      try {
        await this.sharedBrowser.close()
      } catch {}
      this.sharedBrowser = null
    }
  }

  public static async createSession(options: LaunchOptions = {}): Promise<{
    browser: Browser
    context: BrowserContext
    page: Page
  }> {
    const browser = await this.getSharedBrowser(options)
    const proxyConfig = resolveBrowserProxy(options.proxy)

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      permissions: ['clipboard-read', 'clipboard-write'],
      locale: 'en-US',
      timezoneId: 'Asia/Ho_Chi_Minh',
      ...(proxyConfig ? { proxy: proxyConfig } : {})
    })

    // Stealth Script: Che giấu automation & giả lập môi trường người dùng thật để vượt Cloudflare Turnstile
    await context.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
        if (!(window as any).chrome) {
          ;(window as any).chrome = {
            app: { isInstalled: false },
            runtime: {},
            loadTimes: () => {},
            csi: () => {}
          }
        }
        Object.defineProperty(navigator, 'plugins', {
          get: () => [1, 2, 3, 4, 5]
        })
        Object.defineProperty(navigator, 'languages', {
          get: () => ['en-US', 'en']
        })
      } catch {}
    })

    const page = await context.newPage()
    return { browser, context, page }
  }

  public static async dismissCookieBanner(page: Page): Promise<boolean> {
    const cookieSelectors = [
      'button:has-text("Accept all")',
      'button:has-text("Reject non-essential")',
      'button:has-text("Accept")',
      'button:has-text("Chấp nhận")',
      'button:has-text("Đồng ý")'
    ]
    return await this.clickFirstVisible(page, cookieSelectors, 1000)
  }

  public static async handleTurnstile(page: Page, timeoutMs = 2500): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        // 1. Quét iframe Cloudflare
        const frameSelectors = [
          'iframe[src*="challenges.cloudflare.com"]',
          'iframe[src*="cloudflare"]',
          'iframe[src*="turnstile"]',
          'iframe[title*="Cloudflare" i]',
          'iframe[title*="challenge" i]'
        ]
        for (const frameSel of frameSelectors) {
          const cfFrame = page.frameLocator(frameSel).first()
          const checkbox = cfFrame.locator('input[type="checkbox"], .ctp-checkbox-label, #challenge-stage, #cf-stage, div#checkbox, [role="checkbox"], span.mark').first()
          if (await checkbox.isVisible({ timeout: 250 }).catch(() => false)) {
            await checkbox.click({ timeout: 800 }).catch(() => {})
            await page.waitForTimeout(400)
            return true
          }
        }

        // 2. Quét trực tiếp trên trang chính
        const directCheckbox = page.locator('.ctp-checkbox-label, #challenge-stage, input[type="checkbox"][id*="cf" i], [aria-label*="Cloudflare" i]').first()
        if (await directCheckbox.isVisible({ timeout: 250 }).catch(() => false)) {
          await directCheckbox.click({ timeout: 800 }).catch(() => {})
          await page.waitForTimeout(400)
          return true
        }
      } catch {}
      await page.waitForTimeout(150)
    }
    return false
  }

  public static async isAnyVisible(page: Page, selectors: string[]): Promise<boolean> {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first()
        if (await loc.isVisible({ timeout: 150 })) {
          return true
        }
      } catch {}
    }
    return false
  }

  public static async clickFirstVisible(
    page: Page,
    selectors: string[],
    timeoutMs: number = 2500
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (const sel of selectors) {
        try {
          const loc = page.locator(sel).first()
          if (await loc.isVisible({ timeout: 150 })) {
            await loc.click({ timeout: 800 })
            return true
          }
        } catch {}
      }
      await page.waitForTimeout(80)
    }
    return false
  }

  public static async fillFirstVisible(
    page: Page,
    selectors: string[],
    value: string,
    timeoutMs: number = 6000
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      for (const sel of selectors) {
        try {
          const loc = page.locator(sel).first()
          if (await loc.isVisible({ timeout: 150 })) {
            await loc.fill(value, { timeout: 800 })
            return true
          }
        } catch {}
      }
      await page.waitForTimeout(80)
    }
    return false
  }

  public static async waitABit(page: Page, ms: number = 600): Promise<void> {
    try {
      await page.waitForLoadState('domcontentloaded', { timeout: ms })
    } catch {}
    await page.waitForTimeout(ms)
  }

  public static async safeClose(browser?: Browser, context?: BrowserContext): Promise<void> {
    if (context) {
      try {
        await context.close()
      } catch {}
    }
    // Nếu browser truyền vào không phải sharedBrowser thì mới đóng
    if (browser && browser !== this.sharedBrowser) {
      try {
        await browser.close()
      } catch {}
    }
  }
}
