import { describe, it, expect } from 'vitest'
import { AccountSchema, TwoFactorJobSchema } from '../src/main/store/models'

describe('models schema validation', () => {
  it('validates a valid Account', () => {
    const acc = {
      id: 'acc-1',
      email: 'test@example.com',
      credential: {
        password: 'password123',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        recoveryCodes: ['code-1', 'code-2']
      },
      tokens: {
        accessToken: 'access-123',
        refreshToken: 'refresh-456'
      },
      planType: 'plus',
      twoFactorStatus: 'enabled',
      status: 'ok',
      tags: ['test'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    const parsed = AccountSchema.safeParse(acc)
    expect(parsed.success).toBe(true)
  })

  it('rejects an invalid email in Account', () => {
    const acc = {
      id: 'acc-2',
      email: 'not-an-email',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    const parsed = AccountSchema.safeParse(acc)
    expect(parsed.success).toBe(false)
  })

  it('validates TwoFactorJob schema', () => {
    const job = {
      id: 'job-1',
      email: 'user@example.com',
      password: 'password123',
      currentTotpSecret: 'OLDSECRET',
      action: 'rotate',
      status: 'pending'
    }

    const parsed = TwoFactorJobSchema.safeParse(job)
    expect(parsed.success).toBe(true)
  })
})
