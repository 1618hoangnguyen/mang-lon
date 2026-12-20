import { describe, it, expect } from 'vitest'
import {
  collectSessionRecords,
  emitFormat,
  convertSessionJson
} from '../src/main/converter/formatConverter'
import { buildSyntheticIdToken } from '../src/main/converter/syntheticToken'

describe('formatConverter & syntheticToken', () => {
  it('builds a synthetic JWT id_token', () => {
    const it = buildSyntheticIdToken('dummy.access.token', 'user@example.com', 'org-123', 'plus')
    expect(it).toBeDefined()
    expect(it).toContain('.synthetic')
    const parts = it.split('.')
    expect(parts.length).toBe(3)
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    expect(payload.email).toBe('user@example.com')
    expect(payload['https://api.openai.com/auth'].chatgpt_account_id).toBe('org-123')
    expect(payload['https://api.openai.com/auth'].chatgpt_plan_type).toBe('plus')
  })

  it('recursively discovers session-like objects in arbitrary JSON', () => {
    const sample = {
      nested: {
        accounts: [
          {
            accessToken: 'sample_access_token_12345678901234567890',
            refreshToken: 'refresh_1',
            email: 'one@example.com'
          }
        ]
      },
      direct: {
        access_token: 'sample_access_token_98765432109876543210',
        chatgptAccountId: 'acc-2'
      }
    }

    const records = collectSessionRecords(sample)
    expect(records.length).toBe(2)
    expect(records[0].email).toBe('one@example.com')
    expect(records[0].refreshToken).toBe('refresh_1')
    expect(records[1].accountId).toBe('acc-2')
  })

  it('converts to all 7 supported formats', () => {
    const raw = JSON.stringify({
      accessToken: 'test_token_12345678901234567890',
      refreshToken: 'rt_123',
      email: 'alex@example.com'
    })

    const formats = [
      'cpa',
      'cockpit',
      'nineRouter',
      'codexAuthJson',
      'axonHub',
      'codexManager',
      'sub2apiAccount'
    ] as const

    for (const fmt of formats) {
      const res = convertSessionJson(raw, fmt)
      expect(res.success).toBe(true)
      expect(res.count).toBe(1)
      expect(res.result).toBeDefined()
    }
  })
})
