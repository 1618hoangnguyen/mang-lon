/**
 * Che giấu thông tin nhạy cảm (JWT token, Bearer auth, password) khỏi log và file output lỗi
 */
const JWT_REGEX = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
const BEARER_REGEX = /(bearer\s+)[A-Za-z0-9._\-]+/gi

export function redact(text: string): string {
  if (!text) return text
  let out = text.replace(JWT_REGEX, 'eyJ[redacted]')
  out = out.replace(BEARER_REGEX, '$1[redacted]')
  return out
}

export function maskSecret(secret?: string): string {
  if (!secret) return ''
  if (secret.length <= 8) return '********'
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`
}
