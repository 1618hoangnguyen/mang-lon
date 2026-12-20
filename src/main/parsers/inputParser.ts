export interface ParsedCredential {
  email: string
  password: string
  totpSecret?: string
  raw: string
}

export interface ParseResult {
  valid: ParsedCredential[]
  invalid: { line: string; error: string }[]
  duplicates: string[]
}

export function cleanTotp(value?: string): string {
  if (!value) return ''
  return value.trim().replace(/[\s-]/g, '').toUpperCase()
}

export function parseAccountText(rawText: string): ParseResult {
  const valid: ParsedCredential[] = []
  const invalid: { line: string; error: string }[] = []
  const duplicates: string[] = []
  const seenEmails = new Set<string>()

  const text = rawText.replace(/\r\n/g, '\n').trim()
  if (!text) {
    return { valid, invalid, duplicates }
  }

  // Format 1: Khối văn bản ("Tài khoản: ... \n Mật khẩu: ... \n 2FA: ...")
  const blocks = text.split(/\n\s*\n/).filter((b) => b.trim())
  const hasBlocks = blocks.some((b) => {
    const l = b.toLowerCase()
    return (
      l.includes('tài khoản:') ||
      l.includes('tai khoan:') ||
      l.includes('mật khẩu:') ||
      l.includes('mat khau:') ||
      l.includes('password:') ||
      l.includes('email:')
    )
  })

  if (hasBlocks) {
    for (const block of blocks) {
      let email = ''
      let password = ''
      let totp = ''

      for (const line of block.split('\n')) {
        if (!line.includes(':')) continue
        const [k, ...rest] = line.split(':')
        const key = k.trim().toLowerCase()
        const val = rest.join(':').trim()

        if (['tài khoản', 'tai khoan', 'account', 'email'].includes(key)) {
          email = val
        } else if (['mật khẩu', 'mat khau', 'password', 'pass'].includes(key)) {
          password = val
        } else if (['2fa', 'totp', 'secret', 'mã 2fa'].includes(key.replace(/\s+/g, ''))) {
          totp = cleanTotp(val)
        }
      }

      if (email && password) {
        const lowerEmail = email.toLowerCase()
        if (seenEmails.has(lowerEmail)) {
          duplicates.push(email)
        } else {
          seenEmails.add(lowerEmail)
          valid.push({
            email,
            password,
            totpSecret: totp || undefined,
            raw: block
          })
        }
      } else if (block.trim()) {
        invalid.push({ line: block.slice(0, 80), error: 'Thiếu email hoặc mật khẩu trong khối' })
      }
    }
    return { valid, invalid, duplicates }
  }

  // Format 2: Từng dòng phân tách bởi dấu gạch đứng (|), dấu tab (\t) hoặc nhiều khoảng trắng
  const lines = text.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    let parts: string[] = []
    if (line.includes('|')) {
      parts = line.split('|').map((p) => p.trim())
    } else if (line.includes('\t')) {
      parts = line.split('\t').map((p) => p.trim())
    } else {
      parts = line.split(/\s{2,}/).map((p) => p.trim())
    }

    if (parts.length >= 2) {
      const email = parts[0]
      const password = parts[1]
      const totp = parts.length > 2 ? cleanTotp(parts[2]) : undefined

      if (!email || !email.includes('@')) {
        invalid.push({ line, error: 'Email không hợp lệ' })
        continue
      }
      if (!password) {
        invalid.push({ line, error: 'Mật khẩu trống' })
        continue
      }

      const lowerEmail = email.toLowerCase()
      if (seenEmails.has(lowerEmail)) {
        duplicates.push(email)
      } else {
        seenEmails.add(lowerEmail)
        valid.push({
          email,
          password,
          totpSecret: totp || undefined,
          raw: line
        })
      }
    } else {
      invalid.push({ line, error: 'Định dạng không khớp email|password[|2fa]' })
    }
  }

  return { valid, invalid, duplicates }
}
