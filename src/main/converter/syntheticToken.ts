import { decodeJwt } from '../oauth/client'

export function buildSyntheticIdToken(
  accessToken: string,
  email?: string,
  accountId?: string,
  planType?: string,
  userId?: string
): string {
  const decoded = decodeJwt(accessToken)

  const finalEmail = email || decoded.email || 'user@example.com'
  const finalAccountId = accountId || decoded.accountId || `org-${Date.now()}`
  const finalPlanType = planType || decoded.planType || 'free'
  const finalUserId = userId || decoded.userId || `user-${Date.now()}`

  const now = Math.floor(Date.now() / 1000)
  const exp = now + 864000 // 10 ngày

  const header = {
    alg: 'none',
    typ: 'JWT'
  }

  const payload = {
    'https://api.openai.com/auth': {
      chatgpt_account_id: finalAccountId,
      chatgpt_plan_type: finalPlanType,
      chatgpt_user_id: finalUserId
    },
    'https://api.openai.com/profile': {
      email: finalEmail
    },
    email: finalEmail,
    sub: finalUserId,
    iat: now,
    exp: exp,
    aud: 'https://api.openai.com/v1',
    iss: 'https://auth.openai.com'
  }

  const b64Header = Buffer.from(JSON.stringify(header)).toString('base64url')
  const b64Payload = Buffer.from(JSON.stringify(payload)).toString('base64url')

  return `${b64Header}.${b64Payload}.synthetic`
}
