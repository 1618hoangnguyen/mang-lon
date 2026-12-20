import { generatePkce, generateState, PkcePair } from './pkce'

export const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const AUTH_URL = 'https://auth.openai.com/oauth/authorize'
export const TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const CALLBACK_PORT = 1455
export const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/auth/callback`
export const SCOPE = 'openid profile email offline_access'

export interface AuthUrlResult {
  url: string
  verifier: string
  state: string
}

export function buildAuthUrl(): AuthUrlResult {
  const { verifier, challenge } = generatePkce()
  const state = generateState()

  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'codex_cli_rs'
  })

  return {
    url: `${AUTH_URL}?${params.toString()}`,
    verifier,
    state
  }
}

export interface OAuthTokenResponse {
  access_token: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  token_type?: string
}

export async function exchangeCode(
  code: string,
  verifier: string
): Promise<{ tokens?: OAuthTokenResponse; error?: string }> {
  try {
    const body = {
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier
    }

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(body)
    })

    if (!res.ok) {
      const errText = await res.text()
      return { error: `HTTP ${res.status}: ${errText.slice(0, 200)}` }
    }

    const data = (await res.json()) as OAuthTokenResponse
    return { tokens: data }
  } catch (err: any) {
    return { error: err?.message || String(err) }
  }
}

export async function refreshOAuthToken(
  refreshToken: string
): Promise<{ tokens?: OAuthTokenResponse; error?: string }> {
  try {
    const body = {
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken
    }

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(body)
    })

    if (!res.ok) {
      const errText = await res.text()
      return { error: `HTTP ${res.status}: ${errText.slice(0, 200)}` }
    }

    const data = (await res.json()) as OAuthTokenResponse
    return { tokens: data }
  } catch (err: any) {
    return { error: err?.message || String(err) }
  }
}

export interface DecodedJwtInfo {
  email: string
  accountId: string
  planType: string
  userId?: string
  exp?: number
}

export function decodeJwt(accessToken: string): DecodedJwtInfo {
  try {
    const parts = accessToken.split('.')
    if (parts.length < 2) {
      return { email: '', accountId: '', planType: '' }
    }

    const payload = Buffer.from(parts[1], 'base64url').toString('utf-8')
    const decoded = JSON.parse(payload)

    const profile = decoded['https://api.openai.com/profile'] || {}
    const auth = decoded['https://api.openai.com/auth'] || {}

    return {
      email: profile.email || decoded.email || '',
      accountId: auth.chatgpt_account_id || decoded.chatgpt_account_id || '',
      planType: auth.chatgpt_plan_type || decoded.chatgpt_plan_type || 'free',
      userId: auth.chatgpt_user_id || decoded.sub || '',
      exp: typeof decoded.exp === 'number' && Number.isFinite(decoded.exp) ? decoded.exp : undefined
    }
  } catch {
    return { email: '', accountId: '', planType: '' }
  }
}
