import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLoginFlow } from '../src/main/automation/loginFlow'
import { BrowserPool } from '../src/main/automation/browserPool'
import { SELECTORS } from '../src/main/automation/selectors'
import { callbackServer } from '../src/main/oauth/callbackServer'
import { settingsManager } from '../src/main/store/settings'
import * as viotp from '../src/main/services/viotpClient'
import { collectSessionRecords } from '../src/main/converter/formatConverter'
import { pickBestQuotaAccount } from '../src/main/services/quotaClient'
import { pushAccountsToCliProxyApi } from '../src/main/integrations/cliProxyApi'

const reply = (data: object) => async () => ({ status: () => 200, json: async () => data })
const withToken = reply({ accessToken: 'web-token' })

// Trang giả: OAuth dừng ở add-phone, webUrl là nơi chatgpt.com dẫn tới.
function fakePage(webUrl: string, title = 'Just a test', session: () => Promise<any> = withToken) {
  let url = ''
  // Đồng hồ giả: các vòng chờ theo Date.now() kết thúc ngay.
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const hidden = { isVisible: async () => false }
  const clearCookies = vi.fn(async () => {})
  const page = {
    goto: async (to: string) => {
      if (to === 'https://chatgpt.com/api/auth/session') return session()
      url = to.startsWith('https://chatgpt.com') ? webUrl : 'https://auth.openai.com/add-phone'
    },
    url: () => url,
    title: async () => title,
    context: () => ({ clearCookies }),
    locator: () => ({ first: () => hidden, innerText: async () => 'page text' }),
    waitForTimeout: async (ms: number) => {
      now += ms
    },
    keyboard: { press: async () => {} }
  } as any
  return { page, clearCookies }
}

function stubBrowser() {
  vi.spyOn(BrowserPool, 'dismissCookieBanner').mockResolvedValue(undefined as any)
  vi.spyOn(BrowserPool, 'handleTurnstile').mockResolvedValue(undefined as any)
  vi.spyOn(BrowserPool, 'fillFirstVisible').mockResolvedValue(true)
  vi.spyOn(BrowserPool, 'clickFirstVisible').mockResolvedValue(false)
  vi.spyOn(BrowserPool, 'isAnyVisible').mockImplementation(
    async (_page, selectors) => selectors === SELECTORS.passwordInputs
  )
  vi.spyOn(callbackServer, 'registerState').mockReturnValue(new Promise(() => {}))
  vi.spyOn(settingsManager, 'get').mockResolvedValue({ viotpApiKey: 'key' } as any)
}

describe('phone verify → session web', () => {
  afterEach(() => vi.restoreAllMocks())

  it('keeps only the web session and never touches ViOTP unless enabled', async () => {
    stubBrowser()
    const rent = vi.spyOn(viotp, 'rentViOtpNumber')
    const resolve = vi.spyOn(viotp, 'resolveOpenAiService')
    const { page, clearCookies } = fakePage('https://chatgpt.com/')

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res).toMatchObject({ success: true, webOnly: true, tokens: { access_token: 'web-token' } })
    expect(res.tokens?.refresh_token).toBeUndefined()
    expect(clearCookies).toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
    expect(rent).not.toHaveBeenCalled()
  })

  it('stops when ChatGPT web also asks for a phone number', async () => {
    stubBrowser()
    const { page } = fakePage('https://auth.openai.com/add-phone')

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res.success).toBe(false)
    expect(res.error).toContain('ChatGPT web cũng yêu cầu')
  })

  it('asks for the session again when the first navigation is interrupted', async () => {
    stubBrowser()
    const session = vi.fn(withToken).mockRejectedValueOnce(new Error('net::ERR_ABORTED'))
    const { page } = fakePage('https://chatgpt.com/', 'ChatGPT', session)

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res).toMatchObject({ success: true, webOnly: true })
    expect(session).toHaveBeenCalledTimes(2)
  })

  it('says what the session endpoint returned when there is no token', async () => {
    stubBrowser()
    const { page } = fakePage('https://chatgpt.com/', 'ChatGPT', reply({ WARNING_BANNER: 'x' }))

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res.error).toContain('(HTTP 200, field: WARNING_BANNER)')
  })

  it('reports what the stuck page shows, without the callback query', async () => {
    stubBrowser()
    const { page } = fakePage('https://chatgpt.com/api/auth/callback/openai?code=secret')

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res.error).toContain('/api/auth/callback/openai | "Just a test" | page text')
    expect(res.error).not.toContain('secret')
  })

  it('says so when Cloudflare holds the web callback', async () => {
    stubBrowser()
    const { page } = fakePage('https://chatgpt.com/api/auth/callback/openai', 'Just a moment...')

    const res = await runLoginFlow(page, 'a@example.com', 'pw')

    expect(res.success).toBe(false)
    expect(res.error).toContain('Cloudflare chặn')
  })

  it('never hands a web-only account to Codex auto-switch or the proxy', () => {
    const acc: any = { email: 'a@example.com', status: 'ok', tokens: { accessToken: 't', webOnly: true } }
    expect(pickBestQuotaAccount([acc])).toBeNull()
    expect(pushAccountsToCliProxyApi([acc], 'unused').success).toBe(false)
  })

  it('marks a pasted chatgpt.com session as web-only, but not other token JSON', () => {
    const accessToken = 'a'.repeat(40)
    const session = { user: { email: 'a@example.com' }, expires: '2027-01-01', accessToken }

    expect(collectSessionRecords(session)[0].webOnly).toBe(true)
    expect(collectSessionRecords({ email: 'a@example.com', accessToken })[0].webOnly).toBeUndefined()
    expect(collectSessionRecords({ ...session, refreshToken: 'r' })[0].webOnly).toBeUndefined()
  })
})
