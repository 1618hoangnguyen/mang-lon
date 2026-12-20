import { decodeJwt } from '../oauth/client'
import { buildSyntheticIdToken } from './syntheticToken'

export interface CanonicalRecord {
  email: string
  accessToken: string
  refreshToken?: string
  idToken: string
  accountId: string
  planType: string
  userId?: string
  expiresAt: string
  expiresIn: number
  lastRefresh: string
  webOnly?: boolean
}

export type TargetFormat =
  | 'cpa'
  | 'cockpit'
  | 'nineRouter'
  | 'codexAuthJson'
  | 'axonHub'
  | 'codexManager'
  | 'sub2apiAccount'

export function collectSessionRecords(obj: any): CanonicalRecord[] {
  const records: CanonicalRecord[] = []
  const seenTokens = new Set<string>()

  function visit(node: any) {
    if (!node || typeof node !== 'object') return

    // Kiểm tra xem node hiện tại có chứa access token không
    const at =
      node.accessToken ||
      node.access_token ||
      node.sessionToken ||
      node.session_token ||
      node.token ||
      node.tokens?.access_token ||
      node.credentials?.accessToken

    if (at && typeof at === 'string' && at.length > 20) {
      if (!seenTokens.has(at)) {
        seenTokens.add(at)

        const rt = node.refreshToken || node.refresh_token || node.tokens?.refresh_token
        let it = node.idToken || node.id_token || node.tokens?.id_token

        const jwt = decodeJwt(at)
        const email =
          node.email ||
          node.name ||
          node.providerSpecificData?.email ||
          jwt.email ||
          'user@example.com'
        const accountId =
          node.accountId ||
          node.account_id ||
          node.chatgptAccountId ||
          node.providerSpecificData?.chatgptAccountId ||
          jwt.accountId ||
          `org-${Date.now()}`
        const planType =
          node.planType ||
          node.plan_type ||
          node.providerSpecificData?.chatgptPlanType ||
          jwt.planType ||
          'free'
        const userId = node.userId || node.user_id || jwt.userId

        if (!it) {
          it = buildSyntheticIdToken(at, email, accountId, planType, userId)
        }

        const now = new Date()
        const expiresIn = node.expiresIn || 864000
        const expiresAt =
          node.expiresAt || new Date(now.getTime() + expiresIn * 1000).toISOString()
        const lastRefresh = node.lastRefresh || node.last_refresh || now.toISOString()

        records.push({
          email,
          accessToken: at,
          refreshToken: rt || undefined,
          idToken: it,
          accountId,
          planType,
          userId,
          expiresAt,
          expiresIn,
          lastRefresh,
          // Đúng dạng chatgpt.com/api/auth/session: { user, expires, accessToken }, không có refresh token.
          ...(!rt && node.accessToken && node.user && node.expires ? { webOnly: true } : {})
        })
      }
    }

    if (Array.isArray(node)) {
      for (const item of node) visit(item)
    } else {
      for (const key of Object.keys(node)) {
        visit(node[key])
      }
    }
  }

  visit(obj)
  return records
}

export function emitFormat(records: CanonicalRecord[], format: TargetFormat): any {
  switch (format) {
    case 'cpa': {
      // CLIProxyAPI: danh sách file codex-<email>.json (khớp schema chuẩn của cli-proxy-api)
      return records.map((r) => ({
        type: 'codex',
        email: r.email,
        access_token: r.accessToken,
        refresh_token: r.refreshToken || '',
        id_token: r.idToken,
        account_id: r.accountId,
        disabled: false,
        expired: r.expiresAt,
        last_refresh: r.lastRefresh
      }))
    }

    case 'cockpit': {
      // Cockpit Tools tokens array
      return records.map((r) => ({
        id_token: r.idToken,
        access_token: r.accessToken,
        refresh_token: r.refreshToken || '',
        account_id: r.accountId,
        email: r.email,
        plan_type: r.planType,
        last_refresh: r.lastRefresh
      }))
    }

    case 'nineRouter': {
      // 9router format
      return {
        connections: records.map((r) => ({
          accessToken: r.accessToken,
          refreshToken: r.refreshToken || '',
          idToken: r.idToken,
          expiresAt: r.expiresAt,
          expiresIn: r.expiresIn,
          testStatus: 'active',
          lastUsedAt: r.lastRefresh,
          consecutiveUseCount: 0,
          backoffLevel: 0,
          providerSpecificData: {
            chatgptAccountId: r.accountId,
            chatgptPlanType: r.planType
          },
          lastError: null,
          lastErrorAt: null,
          email: r.email,
          name: r.email,
          provider: 'codex',
          authType: 'oauth'
        }))
      }
    }

    case 'codexAuthJson': {
      // Codex CLI official format
      if (records.length === 1) {
        const r = records[0]
        return {
          OPENAI_API_KEY: null,
          tokens: {
            id_token: r.idToken,
            access_token: r.accessToken,
            refresh_token: r.refreshToken || '',
            account_id: r.accountId
          },
          last_refresh: r.lastRefresh
        }
      }
      return records.map((r) => ({
        OPENAI_API_KEY: null,
        tokens: {
          id_token: r.idToken,
          access_token: r.accessToken,
          refresh_token: r.refreshToken || '',
          account_id: r.accountId
        },
        last_refresh: r.lastRefresh
      }))
    }

    case 'axonHub': {
      // AxonHub format (kế thừa từ GPT-Tool)
      return records.map((r) => ({
        email: r.email,
        auth_mode: 'chatgpt',
        access_token: r.accessToken,
        refresh_token: r.refreshToken || 'axonhub_refresh_token_placeholder',
        note: r.refreshToken
          ? 'Imported with refresh_token'
          : 'refresh_token is a placeholder; access_token works only until it expires.',
        account_id: r.accountId,
        plan_type: r.planType,
        exported_at: r.lastRefresh
      }))
    }

    case 'codexManager': {
      // Codex Manager format
      return {
        version: '1.0',
        accounts: records.map((r) => ({
          email: r.email,
          tokens: {
            access_token: r.accessToken,
            refresh_token: r.refreshToken || '',
            id_token: r.idToken
          },
          account_id: r.accountId,
          plan: r.planType
        }))
      }
    }

    case 'sub2apiAccount': {
      // Sub2API format
      return records.map((r) => ({
        email: r.email,
        credentials: {
          accessToken: r.accessToken,
          refreshToken: r.refreshToken || '',
          idToken: r.idToken
        },
        meta: {
          accountId: r.accountId,
          planType: r.planType
        },
        isActive: true,
        priority: 1
      }))
    }

    default:
      throw new Error(`Định dạng không được hỗ trợ: ${format}`)
  }
}

export function convertSessionJson(rawJson: string, format: TargetFormat): {
  success: boolean
  count: number
  result?: any
  error?: string
} {
  try {
    const parsed = JSON.parse(rawJson)
    const records = collectSessionRecords(parsed)
    if (records.length === 0) {
      return { success: false, count: 0, error: 'Không tìm thấy session hoặc token nào trong JSON' }
    }

    const result = emitFormat(records, format)
    return { success: true, count: records.length, result }
  } catch (err: any) {
    return { success: false, count: 0, error: `Lỗi JSON: ${err?.message || String(err)}` }
  }
}
