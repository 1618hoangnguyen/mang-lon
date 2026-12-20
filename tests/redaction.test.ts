import { describe, it, expect } from 'vitest'
import { redact, maskSecret } from '../src/main/utils/redaction'

describe('redaction utility', () => {
  it('masks JWT tokens properly', () => {
    const raw = 'User logged in with token eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_test and done'
    const result = redact(raw)
    expect(result).not.toContain('eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(result).toContain('eyJ[redacted]')
  })

  it('masks Bearer authorization tokens', () => {
    const raw = 'Headers: Bearer eyJabc.def.ghi and Bearer secret_12345_token'
    const result = redact(raw)
    expect(result).not.toContain('secret_12345_token')
    expect(result).toContain('Bearer [redacted]')
  })

  it('masks secrets properly', () => {
    expect(maskSecret('JBSWY3DPEHPK3PXP')).toBe('JBSW...3PXP')
    expect(maskSecret('12345')).toBe('********')
    expect(maskSecret('')).toBe('')
  })
})
