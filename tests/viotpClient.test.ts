import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  findOpenAiService,
  rentViOtpNumber,
  pollViOtpCode,
  extractOtpFromViOtpRental,
  testViOtpConnection,
  clearViOtpServiceCache,
  ViOtpApiError
} from '../src/main/services/viotpClient'

describe('viotpClient', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    clearViOtpServiceCache()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('findOpenAiService matches OpenAI/ChatGPT services correctly', () => {
    const services = [
      { id: 1, name: 'Momo', price: 350 },
      { id: 7, name: 'Facebook', price: 800 },
      { id: 42, name: 'OpenAI / ChatGPT', price: 1200 }
    ]
    expect(findOpenAiService(services)?.id).toBe(42)

    expect(
      findOpenAiService([
        { id: 10, name: 'Google', price: 500 },
        { id: 11, name: 'ChatGPT', price: 1000 }
      ])?.id
    ).toBe(11)

    expect(findOpenAiService([{ id: 1, name: 'Momo', price: 350 }])).toBeNull()
  })

  it('rentViOtpNumber prioritizes VINAPHONE first and falls back to VIETTEL on out_of_stock', async () => {
    const calls: any[] = []
    globalThis.fetch = vi.fn(async (_url: any, init?: any) => {
      const body = JSON.parse(init?.body || '{}')
      calls.push(body)

      if (body.carriers?.[0] === 'VINAPHONE') {
        return new Response(
          JSON.stringify({
            status: 422,
            code: 'out_of_stock',
            detail: 'Hết số Vinaphone'
          }),
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } }
        )
      }

      return new Response(
        JSON.stringify({
          id: 999001,
          phone: '0987654321',
          phoneLocal: '987654321',
          countryIso: 'VN',
          countryCode: '84',
          balance: 150000
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    }) as any

    const rental = await rentViOtpNumber('test-token-32chars', 42)
    expect(calls).toEqual([
      { serviceId: 42, carriers: ['VINAPHONE'] },
      { serviceId: 42, carriers: ['VIETTEL'] }
    ])
    expect(rental.id).toBe(999001)
    expect(rental.phoneLocal).toBe('987654321')
    expect(rental.carrierUsed).toBe('VIETTEL')
  })

  it('rentViOtpNumber stops immediately on insufficient_balance without trying next carrier', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          status: 422,
          code: 'insufficient_balance',
          detail: 'Không đủ số dư'
        }),
        { status: 422, headers: { 'Content-Type': 'application/problem+json' } }
      )
    })
    globalThis.fetch = fetchMock as any

    await expect(rentViOtpNumber('test-token', 42)).rejects.toThrow(ViOtpApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('pollViOtpCode polls until status=1 and returns extracted code', async () => {
    let count = 0
    globalThis.fetch = vi.fn(async () => {
      count++
      if (count === 1) {
        return new Response(
          JSON.stringify({
            id: 123,
            serviceId: 42,
            serviceName: 'OpenAI',
            price: 1200,
            status: 0,
            phone: '0912345678',
            phoneLocal: '912345678',
            countryIso: 'VN',
            countryCode: '84'
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          id: 123,
          serviceId: 42,
          serviceName: 'OpenAI',
          price: 1200,
          status: 1,
          code: '654321',
          content: 'Your OpenAI verification code is: 654321',
          phone: '0912345678',
          phoneLocal: '912345678',
          countryIso: 'VN',
          countryCode: '84'
        }),
        { status: 200 }
      )
    }) as any

    const res = await pollViOtpCode({
      apiKey: 'test-token',
      rentalId: 123,
      timeoutMs: 5000,
      intervalMs: 10
    })
    expect(res?.code).toBe('654321')
    expect(count).toBe(2)
  })

  it('extractOtpFromViOtpRental falls back to content when code is absent', () => {
    const code = extractOtpFromViOtpRental({
      id: 1,
      serviceId: 42,
      serviceName: 'OpenAI',
      price: 1200,
      status: 1,
      content: 'Your ChatGPT code is 486460',
      phone: '0912345678',
      phoneLocal: '912345678',
      countryIso: 'VN',
      countryCode: '84'
    })
    expect(code).toBe('486460')
  })

  it('testViOtpConnection returns formatted balance and detected OpenAI service', async () => {
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/v1/balance')) {
        return new Response(JSON.stringify({ balance: 186500 }), { status: 200 })
      }
      return new Response(
        JSON.stringify([{ id: 42, name: 'OpenAI', price: 1200 }]),
        { status: 200 }
      )
    }) as any

    const res = await testViOtpConnection('valid-token')
    expect(res.success).toBe(true)
    expect(res.balance).toBe(186500)
    expect(res.service?.id).toBe(42)
    expect(res.message).toContain('OpenAI')
  })
})
