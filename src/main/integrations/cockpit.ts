import crypto from 'crypto'
import { decodeJwt, CALLBACK_PORT } from '../oauth/client'
import { buildSyntheticIdToken } from '../converter/syntheticToken'
import { callbackServer } from '../oauth/callbackServer'
import { settingsManager } from '../store/settings'

function getElectronShell(): any | null {
  try {
    if (process.versions?.electron) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require('electron')?.shell || null
    }
  } catch {}
  return null
}

export interface CockpitTokenItem {
  id_token: string
  access_token: string
  refresh_token: string
  account_id: string
  email: string
  plan_type: string
  last_refresh: string
}

export function buildCockpitTokenItem(
  accessToken: string,
  refreshToken?: string,
  idToken?: string,
  planType?: string,
  accountId?: string,
  email?: string
): CockpitTokenItem {
  const jwt = decodeJwt(accessToken)
  const finalEmail = email || jwt.email || 'user@example.com'
  const finalAccountId = accountId || jwt.accountId || `org-${Date.now()}`
  const finalPlan = planType || jwt.planType || 'free'
  const now = new Date().toISOString()

  let finalIdToken = idToken
  if (!finalIdToken) {
    finalIdToken = buildSyntheticIdToken(accessToken, finalEmail, finalAccountId, finalPlan, jwt.userId)
  }

  return {
    id_token: finalIdToken,
    access_token: accessToken,
    refresh_token: refreshToken || '',
    account_id: finalAccountId,
    email: finalEmail,
    plan_type: finalPlan,
    last_refresh: now
  }
}

/**
 * Đẩy tài khoản sang Cockpit Tools bằng 2 cơ chế:
 * 1. Thử gọi API HTTP cục bộ của Cockpit (http://127.0.0.1:port/api/import hoặc /api/tokens)
 * 2. Kích hoạt Deep-Link Windows: cockpit-tools://provider-import?platform=codex&import_url=...&auto_import=true
 *    (Cơ chế tương thích ngược từ GPT-Tool)
 */
export async function importToCockpit(
  items: CockpitTokenItem[],
  customPort?: number
): Promise<{ success: boolean; method: 'http' | 'deeplink'; count: number; error?: string }> {
  if (items.length === 0) {
    return { success: false, method: 'http', count: 0, error: 'Không có tài khoản nào' }
  }

  const settings = await settingsManager.get()
  const port = customPort || settings.cockpitPort || 8080

  // Phương thức 1: Thử gọi Direct HTTP API nếu Cockpit Web Server đang chạy
  try {
    const httpRes = await fetch(`http://127.0.0.1:${port}/api/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokens: items, platform: 'codex' }),
      signal: AbortSignal.timeout(2000)
    })

    if (httpRes.ok) {
      return { success: true, method: 'http', count: items.length }
    }
  } catch {
    // Không phản hồi HTTP, tiếp tục thử Phương thức 2 (Deep-link)
  }

  // Phương thức 2: Protocol Deep-Link cockpit-tools:// (như GPT-Tool)
  try {
    await callbackServer.start()
    const importToken = crypto.randomBytes(16).toString('hex')
    const importUrl = `http://127.0.0.1:${CALLBACK_PORT}/api/cockpit/${importToken}`

    // Đăng ký bundle JSON tạm thời trên CallbackServer để Cockpit tải về
    callbackServer.registerCockpitImport(importToken, items)

    const deepLink = `cockpit-tools://provider-import?platform=codex&import_url=${encodeURIComponent(
      importUrl
    )}&auto_import=true`

    const electronShell = getElectronShell()
    if (!electronShell) {
      return {
        success: false,
        method: 'http',
        count: 0,
        error: 'Cockpit Tools HTTP không phản hồi và chế độ Web/VPS không hỗ trợ mở deep-link desktop.'
      }
    }
    await electronShell.openExternal(deepLink)
    return { success: true, method: 'deeplink', count: items.length }
  } catch (err: any) {
    return {
      success: false,
      method: 'deeplink',
      count: 0,
      error: `Không thể mở Cockpit Tools: ${err?.message || String(err)}`
    }
  }
}
