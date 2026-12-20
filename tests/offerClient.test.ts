import {
  checkAccountOffer,
  checkAccountOffers,
  checkAccountsOfferBatch
} from '../src/main/services/offerClient'
import { vault } from '../src/main/store/vault'
import { Account } from '../src/main/store/models'
import { afterEach, describe, expect, it, vi } from 'vitest'

function makeAccount(overrides: Partial<Account> = {}): Account {
  const now = new Date().toISOString()
  return {
    id: 'offer-1',
    email: 'offer@example.com',
    tokens: { accessToken: 'token' },
    status: 'ok',
    tags: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

describe('ChatGPT offer checker', () => {
  afterEach(() => vi.restoreAllMocks())

  it('detects an eligible one-month Plus offer without exposing the token in the result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ plan_type: 'plus' }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ state: 'eligible', redemption: {} }), { status: 200 })
        )
    )

    const result = await checkAccountOffer(makeAccount())
    expect(result.status).toBe('eligible')
    expect(result.planType).toBe('plus')
    expect(JSON.stringify(result)).not.toContain('token')
  })

  it('preserves redeemed and expired offer metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({}), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              state: 'eligible',
              redemption: {
                redeemed: true,
                redeemed_at: '2026-11-01T00:00:00Z',
                expires_at: '2026-12-01T00:00:00Z'
              }
            }),
            { status: 200 }
          )
        )
    )

    await expect(checkAccountOffer(makeAccount())).resolves.toMatchObject({
      status: 'redeemed',
      redeemedAt: '2026-11-01T00:00:00Z',
      expiresAt: '2026-12-01T00:00:00Z'
    })
  })

  it('returns a safe error status for an invalid token response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 401 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 }))
    )

    await expect(checkAccountOffer(makeAccount())).resolves.toMatchObject({
      status: 'error',
      error: 'Unauthorized'
    })
  })

  it('checks Plus and Business campaigns separately', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ plan_type: 'free' }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'eligible' }), { status: 200 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'eligible' }), { status: 200 }))
    )

    await expect(checkAccountOffers(makeAccount())).resolves.toMatchObject({
      plus: { campaign: 'plus', status: 'eligible' },
      business: { campaign: 'business', status: 'eligible' }
    })
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url))
    expect(urls.some((url) => url.includes('coupon=team-1-month-free&'))).toBe(true)
  })

  const stub = (coupon: string, infoFails = false) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('check_coupon')) return new Response(coupon)
        if (infoFails) throw new Error('network down')
        return new Response('{}')
      })
    )

  it('does not report an unrecognized 200 response as not eligible', async () => {
    stub('<html>challenge</html>')
    await expect(checkAccountOffer(makeAccount())).resolves.toMatchObject({ status: 'error' })
  })

  it('reads redeemed from state alone', async () => {
    stub('{"state":"redeemed"}')
    await expect(checkAccountOffer(makeAccount())).resolves.toMatchObject({ status: 'redeemed' })
  })

  it('keeps the coupon result when accounts/check fails', async () => {
    stub('{"state":"eligible"}', true)
    await expect(checkAccountOffer(makeAccount())).resolves.toMatchObject({ status: 'eligible' })
  })

  it('does not overwrite tokens refreshed during a batch check', async () => {
    stub('{"state":"eligible"}')
    vi.spyOn(vault, 'list').mockResolvedValue([makeAccount()])
    vi.spyOn(vault, 'get').mockResolvedValue(makeAccount({ tokens: { accessToken: 'refreshed' } }))
    const upsert = vi.spyOn(vault, 'upsert').mockResolvedValue()

    await checkAccountsOfferBatch()
    expect(upsert.mock.calls[0][0].tokens?.accessToken).toBe('refreshed')
  })
})
