import { describe, it, expect } from 'vitest'
import { parseAccountText, cleanTotp } from '../src/main/parsers/inputParser'

describe('inputParser', () => {
  it('cleans and normalizes TOTP secrets', () => {
    expect(cleanTotp(' jbsw y3dp-ehpk 3pxp ')).toBe('JBSWY3DPEHPK3PXP')
    expect(cleanTotp('')).toBe('')
  })

  it('parses standard email|password|totp lines', () => {
    const text = `
      user1@example.com|pass1|JBSWY3DPEHPK3PXP
      user2@example.com|pass2|
      user3@example.com|pass3
    `
    const { valid, invalid, duplicates } = parseAccountText(text)
    expect(valid.length).toBe(3)
    expect(invalid.length).toBe(0)
    expect(duplicates.length).toBe(0)
    expect(valid[0].email).toBe('user1@example.com')
    expect(valid[0].totpSecret).toBe('JBSWY3DPEHPK3PXP')
    expect(valid[1].totpSecret).toBeUndefined()
    expect(valid[2].totpSecret).toBeUndefined()
  })

  it('detects duplicate emails', () => {
    const text = `
      user1@example.com|pass1
      user1@example.com|pass2
    `
    const { valid, duplicates } = parseAccountText(text)
    expect(valid.length).toBe(1)
    expect(duplicates.length).toBe(1)
  })

  it('parses Vietnamese multi-line block format', () => {
    const blockText = `
      Tài khoản: test1@example.com
      Mật khẩu: password123
      2FA: JBSWY3DPEHPK3PXP

      Tài khoản: test2@example.com
      Mật khẩu: pass456
      2FA: ABCD-EFGH
    `
    const { valid, invalid } = parseAccountText(blockText)
    expect(valid.length).toBe(2)
    expect(invalid.length).toBe(0)
    expect(valid[0].email).toBe('test1@example.com')
    expect(valid[0].password).toBe('password123')
    expect(valid[0].totpSecret).toBe('JBSWY3DPEHPK3PXP')
    expect(valid[1].totpSecret).toBe('ABCDEFGH')
  })
})
