import { describe, it, expect } from 'vitest'
import { generatePkce, generateState } from '../src/main/oauth/pkce'
import { buildAuthUrl, decodeJwt } from '../src/main/oauth/client'

describe('OAuth PKCE & Client', () => {
  it('generates valid PKCE verifier and challenge', () => {
    const { verifier, challenge } = generatePkce()
    expect(verifier).toBeDefined()
    expect(challenge).toBeDefined()
    expect(verifier.length).toBeGreaterThan(30)
    expect(challenge.length).toBeGreaterThan(30)
    expect(verifier).not.toBe(challenge)
  })

  it('generates random state', () => {
    const s1 = generateState()
    const s2 = generateState()
    expect(s1).toBeDefined()
    expect(s1).not.toBe(s2)
  })

  it('builds a valid OpenAI OAuth authorize URL', () => {
    const { url, verifier, state } = buildAuthUrl()
    expect(url).toContain('https://auth.openai.com/oauth/authorize')
    expect(url).toContain('client_id=app_EMoamEEZ73f0CkXaXp7hrann')
    expect(url).toContain('redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback')
    expect(url).toContain(`state=${state}`)
    expect(url).toContain('code_challenge=')
    expect(url).toContain('code_challenge_method=S256')
    expect(verifier).toBeDefined()
  })

  it('decodes JWT payload correctly without verification', () => {
    // Synthetic sample JWT
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(
      JSON.stringify({
        'https://api.openai.com/profile': { email: 'developer@example.com' },
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'org-test-12345',
          chatgpt_plan_type: 'plus'
        }
      })
    ).toString('base64url')
    const token = `${header}.${payload}.dummy_signature`

    const info = decodeJwt(token)
    expect(info.email).toBe('developer@example.com')
    expect(info.accountId).toBe('org-test-12345')
    expect(info.planType).toBe('plus')
  })
})
