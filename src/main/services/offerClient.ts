import { Account, AccountOffer, AccountOffers } from '../store/models'
import { vault } from '../store/vault'

const COUPON_URL =
  'https://chatgpt.com/backend-api/promo_campaign/check_coupon?coupon=plus-1-month-free&is_coupon_from_query_param=true'
const BUSINESS_COUPON_URL =
  'https://chatgpt.com/backend-api/promo_campaign/check_coupon?coupon=team-1-month-free&is_coupon_from_query_param=true'
const ACCOUNTS_URL = 'https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function headers(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken.trim()}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Origin: 'https://chatgpt.com',
    Referer: 'https://chatgpt.com/',
    'User-Agent': USER_AGENT
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function findString(value: unknown, keys: string[]): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const queue: any[] = [value]
  const seen = new Set<object>()
  while (queue.length) {
    const item = queue.shift()
    if (!item || typeof item !== 'object' || seen.has(item)) continue
    seen.add(item)
    for (const [key, nested] of Object.entries(item)) {
      if (keys.includes(key)) {
        const found = readString(nested)
        if (found) return found
      }
      if (nested && typeof nested === 'object') queue.push(nested)
    }
  }
  return undefined
}

async function readJson(response: Response): Promise<any> {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return { message: text.slice(0, 300) }
  }
}

// accounts/check chỉ bổ sung planType: lỗi ở đây không được làm mất kết quả coupon.
function fetchAccountInfo(account: Account): Promise<any> {
  if (!account.tokens?.accessToken) return Promise.resolve({})
  return fetch(ACCOUNTS_URL, {
    headers: headers(account.tokens.accessToken),
    signal: AbortSignal.timeout(12000)
  })
    .then(readJson)
    .catch(() => ({}))
}

async function checkCampaign(
  account: Account,
  campaign: 'plus' | 'business',
  url: string,
  accountInfoPromise: Promise<any>
): Promise<AccountOffer> {
  const checkedAt = new Date().toISOString()
  if (!account.tokens?.accessToken) {
    return { campaign, status: 'unavailable', checkedAt, error: 'Thiếu access token' }
  }

  try {
    const couponResponse = await fetch(url, {
      headers: headers(account.tokens.accessToken),
      signal: AbortSignal.timeout(12000)
    })
    const coupon = await readJson(couponResponse)
    const accountInfo = await accountInfoPromise
    const state = String(coupon?.state || coupon?.status || '').toLowerCase()
    const redeemed =
      state === 'redeemed' ||
      Boolean(coupon?.redemption?.redeemed ?? coupon?.redeemed ?? coupon?.redeem_status === 'redeemed')
    // Trang challenge hoặc JSON lạ không được coi là "không có offer".
    const recognized = Boolean(state) || redeemed || typeof coupon?.eligible === 'boolean'
    const status: AccountOffer['status'] =
      couponResponse.status === 404
        ? 'unavailable'
        : !couponResponse.ok
        ? 'error'
        : redeemed
        ? 'redeemed'
        : state === 'eligible' || coupon?.eligible === true
        ? 'eligible'
        : recognized
        ? 'not_eligible'
        : 'error'
    const error = status !== 'error' && status !== 'unavailable'
      ? undefined
      : couponResponse.ok
      ? `Phản hồi không đúng định dạng (HTTP ${couponResponse.status})`
      : readString(coupon?.detail) || readString(coupon?.message) || `HTTP ${couponResponse.status}`

    return {
      campaign,
      status,
      checkedAt,
      redeemedAt: findString(coupon?.redemption, ['user_redeemed_at', 'redeemed_at', 'workspace_redeemed_at']),
      expiresAt: findString(coupon?.redemption, ['expires_at']),
      planType: findString(accountInfo, ['plan_type']),
      error
    }
  } catch (err: any) {
    return {
      campaign,
      status: 'error',
      checkedAt,
      error: err?.message || String(err)
    }
  }
}

export async function checkAccountOffer(account: Account): Promise<AccountOffer> {
  const accountInfoPromise = fetchAccountInfo(account)
  return checkCampaign(account, 'plus', COUPON_URL, accountInfoPromise)
}

export async function checkAccountOffers(account: Account): Promise<AccountOffers> {
  const accountInfoPromise = fetchAccountInfo(account)
  const [plus, business] = await Promise.all([
    checkCampaign(account, 'plus', COUPON_URL, accountInfoPromise),
    checkCampaign(account, 'business', BUSINESS_COUPON_URL, accountInfoPromise)
  ])
  return { plus, business }
}

export async function checkAccountsOfferBatch(
  accountIds?: string[],
  concurrency = 4
): Promise<{ checked: number; failed: number; accounts: Account[] }> {
  const all = await vault.list()
  const targets = accountIds?.length
    ? all.filter((account) => accountIds.includes(account.id))
    : all.filter((account) => Boolean(account.tokens?.accessToken))
  let checked = 0
  let failed = 0
  let index = 0

  const worker = async () => {
    while (index < targets.length) {
      const account = targets[index++]
      const offers = await checkAccountOffers(account)
      // Đọc lại trước khi lưu: token có thể đã được refresh trong lúc đang check.
      const current = await vault.get(account.id)
      if (!current) continue
      current.offers = offers
      current.offer = offers.plus
      current.updatedAt = new Date().toISOString()
      await vault.upsert(current)
      if (Object.values(offers).some((o) => o?.status === 'error' || o?.status === 'unavailable')) failed++
      else checked++
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker())
  )
  return { checked, failed, accounts: await vault.list() }
}
