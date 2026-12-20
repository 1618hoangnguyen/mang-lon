import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { decodeJwt } from '../oauth/client'

export interface NineRouterConnection {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresAt: string
  expiresIn: number
  testStatus: string
  lastUsedAt: string
  consecutiveUseCount: number
  backoffLevel: number
  providerSpecificData: {
    chatgptAccountId: string
    chatgptPlanType: string
  }
  lastError: string | null
  lastErrorAt: string | null
  email: string
  name: string
  provider: 'codex'
  authType: 'oauth'
}

export interface NineRouterDetectionResult {
  available: boolean
  port?: number
  hasCliAuth: boolean
  apiVersion?: 'v0.5' | 'legacy'
  error?: string
}

export interface NineRouterCodexConnectionStatus {
  id: string
  email: string
  name: string
  isActive: boolean
  testStatus: string
  expiresAt?: string
  lastError?: string | null
  lastErrorAt?: string | null
}

function normalizeNineRouterError(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return raw
  try {
    return JSON.stringify(raw)
  } catch {
    return String(raw)
  }
}

function extractNineRouterEmail(raw: any): string {
  const direct = String(
    raw?.email ||
      raw?.accountEmail ||
      raw?.providerSpecificData?.email ||
      raw?.provider_specific_data?.email ||
      ''
  ).trim()
  if (direct.includes('@')) return direct.toLowerCase()
  const source = String(raw?.name || raw?.account || raw?.id || '')
  const match = source.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)
  return match ? match[0].toLowerCase() : ''
}

/**
 * Kiểm tra một connection Codex trên 9router có đang bị lỗi xác thực 401 / thu hồi token không.
 * Lưu ý: KHÔNG đánh nhầm lỗi 400 model không hỗ trợ (invalid_request_error).
 */
export function isNineRouterAuthFailure(
  conn: Partial<NineRouterCodexConnectionStatus>
): boolean {
  const err = String(conn.lastError || '').toLowerCase()
  const status = String(conn.testStatus || '').toLowerCase()

  if (err) {
    // Bỏ qua các lỗi 400 do client gọi model không được gói ChatGPT hỗ trợ
    if (
      (err.includes('[400]') || err.includes('invalid_request_error')) &&
      !err.includes('401') &&
      !err.includes('auth_unavailable') &&
      !err.includes('invalidated') &&
      !err.includes('refresh_token') &&
      !err.includes('unauthorized') &&
      !err.includes('authentication_error') &&
      !err.includes('invalid_grant') &&
      !err.includes('token_expired')
    ) {
      return false
    }

    if (
      /\b401\b/.test(err) ||
      err.includes('auth_unavailable') ||
      err.includes('authentication_error') ||
      err.includes('invalidated oauth token') ||
      err.includes('refresh_token_reused') ||
      err.includes('invalid_grant') ||
      err.includes('token_expired') ||
      err.includes('token expired') ||
      err.includes('unauthorized') ||
      err.includes('re-authenticate') ||
      err.includes('revoked') ||
      err.includes('failed to refresh')
    ) {
      return true
    }
  }

  if (
    status === 'expired' ||
    status === 'unauthorized' ||
    status === 'auth_error' ||
    /\b401\b/.test(status)
  ) {
    return true
  }

  return false
}

export function isNineRouterQuotaFailure(
  conn: Partial<NineRouterCodexConnectionStatus>
): boolean {
  const text = `${String(conn.lastError || '')} ${String(conn.testStatus || '')}`.toLowerCase()
  return (
    /\b429\b/.test(text) ||
    text.includes('rate_limit') ||
    text.includes('rate limit') ||
    text.includes('quota_exceeded') ||
    text.includes('quota exceeded') ||
    text.includes('limit_reached') ||
    text.includes('limit reached')
  )
}

export async function listNineRouterCodexConnections(
  preferredPort?: number,
  dataDir = getNineRouterDataDir()
): Promise<{
  available: boolean
  port?: number
  connections: NineRouterCodexConnectionStatus[]
  error?: string
}> {
  const detected = await detectNineRouter(preferredPort, dataDir)
  if (!detected.available || !detected.port) {
    return {
      available: false,
      connections: [],
      error: detected.error || '9router không khả dụng'
    }
  }

  const cliToken = readNineRouterCliToken(dataDir)
  const headers = buildNineRouterHeaders(cliToken)

  try {
    const res = await fetch(`http://127.0.0.1:${detected.port}/api/providers`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) {
      return {
        available: true,
        port: detected.port,
        connections: [],
        error: `Không đọc được danh sách providers từ 9router (HTTP ${res.status})`
      }
    }

    const data = (await res.json()) as any
    const rawList: any[] = Array.isArray(data?.connections)
      ? data.connections
      : Array.isArray(data)
      ? data
      : []

    const connections: NineRouterCodexConnectionStatus[] = rawList
      .filter((c) => {
        const provider = String(c?.provider || c?.type || '').toLowerCase()
        return provider.includes('codex') || provider.includes('openai') || !provider
      })
      .map((c) => ({
        id: String(c.id || ''),
        email: extractNineRouterEmail(c),
        name: String(c.name || c.email || '').trim(),
        isActive: c.isActive !== false && c.is_active !== false,
        testStatus: String(
          c.testStatus || c.test_status || c.status || c.statusCode || c.status_code || ''
        ),
        expiresAt:
          typeof c.expiresAt === 'string'
            ? c.expiresAt
            : typeof c.expires_at === 'string'
            ? c.expires_at
            : undefined,
        lastError: normalizeNineRouterError(
          c.lastError ||
            c.last_error ||
            c.error ||
            c.errorMessage ||
            c.error_message ||
            c.message ||
            c.details
        ),
        lastErrorAt: c.lastErrorAt ?? c.last_error_at ?? null
      }))
      .filter((c) => Boolean(c.email))

    return {
      available: true,
      port: detected.port,
      connections
    }
  } catch (err: any) {
    return {
      available: false,
      port: detected.port,
      connections: [],
      error: err?.message || String(err)
    }
  }
}

const CLI_TOKEN_HEADER = 'x-9r-cli-token'
const CLI_TOKEN_SALT = '9r-cli-auth'

export function getNineRouterDataDir(): string {
  if (process.env.NINE_ROUTER_DATA_DIR?.trim()) {
    return path.resolve(process.env.NINE_ROUTER_DATA_DIR.trim())
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '9router')
  }
  return path.join(os.homedir(), '.9router')
}

/**
 * Tính x-9r-cli-token theo đúng cơ chế chính thức của 9router CLI (read-only, không tạo/sửa file của 9router).
 */
export function readNineRouterCliToken(dataDir = getNineRouterDataDir()): string | null {
  try {
    const machineIdPath = path.join(dataDir, 'machine-id')
    const cliSecretPath = path.join(dataDir, 'auth', 'cli-secret')
    if (!fs.existsSync(machineIdPath) || !fs.existsSync(cliSecretPath)) {
      return null
    }
    const rawMachineId = fs.readFileSync(machineIdPath, 'utf-8').trim()
    const cliSecret = fs.readFileSync(cliSecretPath, 'utf-8').trim()
    if (!rawMachineId || !cliSecret) return null
    return crypto
      .createHash('sha256')
      .update(rawMachineId + CLI_TOKEN_SALT + cliSecret)
      .digest('hex')
      .substring(0, 16)
  } catch {
    return null
  }
}

function buildNineRouterHeaders(cliToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (cliToken) {
    headers[CLI_TOKEN_HEADER] = cliToken
  }
  return headers
}

function getCandidatePorts(preferredPort?: number): number[] {
  const raw = [
    preferredPort,
    Number(process.env.NINE_ROUTER_PORT || 0),
    20128,
    9876
  ]
  const seen = new Set<number>()
  const result: number[] = []
  for (const p of raw) {
    if (typeof p === 'number' && Number.isFinite(p) && p > 0 && !seen.has(p)) {
      seen.add(p)
      result.push(p)
    }
  }
  return result
}

export async function detectNineRouter(
  preferredPort?: number,
  dataDir = getNineRouterDataDir()
): Promise<NineRouterDetectionResult> {
  const cliToken = readNineRouterCliToken(dataDir)
  const ports = getCandidatePorts(preferredPort)

  for (const port of ports) {
    // 1. Thử /api/health (9router v0.5+)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000)
      })
      if (res.ok) {
        return {
          available: true,
          port,
          hasCliAuth: Boolean(cliToken),
          apiVersion: 'v0.5'
        }
      }
    } catch {
      // Thử tiếp cổng khác hoặc kiểm tra endpoint legacy
    }

    // 2. Thử /api/providers với CLI token (nếu /api/health không có)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/providers`, {
        method: 'GET',
        headers: buildNineRouterHeaders(cliToken),
        signal: AbortSignal.timeout(2000)
      })
      if (res.ok || res.status === 401) {
        return {
          available: true,
          port,
          hasCliAuth: Boolean(cliToken),
          apiVersion: 'v0.5'
        }
      }
    } catch {
      // Cổng không mở
    }
  }

  return {
    available: false,
    hasCliAuth: Boolean(cliToken),
    error: `Không phát hiện 9router đang chạy trên các cổng: ${ports.join(', ')}`
  }
}

export function buildNineRouterConnection(
  accessToken: string,
  refreshToken?: string,
  idToken?: string,
  expiresIn: number = 864000,
  overrides?: {
    email?: string
    accountId?: string
    planType?: string
  }
): NineRouterConnection {
  const info = decodeJwt(accessToken)
  const now = new Date()
  const expAt = new Date(now.getTime() + expiresIn * 1000)
  const email = overrides?.email || info.email || ''
  const accountId = overrides?.accountId || info.accountId || ''
  const planType = overrides?.planType || info.planType || 'free'

  return {
    accessToken,
    refreshToken: refreshToken || '',
    idToken: idToken || '',
    expiresAt: expAt.toISOString(),
    expiresIn,
    testStatus: 'active',
    lastUsedAt: now.toISOString(),
    consecutiveUseCount: 0,
    backoffLevel: 0,
    providerSpecificData: {
      chatgptAccountId: accountId,
      chatgptPlanType: planType
    },
    lastError: null,
    lastErrorAt: null,
    email,
    name: email,
    provider: 'codex',
    authType: 'oauth'
  }
}

export async function removeFrom9RouterByEmail(
  email: string,
  preferredPort?: number,
  dataDir = getNineRouterDataDir()
): Promise<{ success: boolean; removed: number; port?: number; error?: string }> {
  const targetEmail = email.trim().toLowerCase()
  if (!targetEmail) {
    return { success: false, removed: 0, error: 'Thiếu email cần xoá khỏi 9router' }
  }

  const detected = await detectNineRouter(preferredPort, dataDir)
  if (!detected.available || !detected.port) {
    return { success: false, removed: 0, error: detected.error || '9router không khả dụng' }
  }

  const cliToken = readNineRouterCliToken(dataDir)
  const headers = buildNineRouterHeaders(cliToken)

  try {
    const listRes = await fetch(`http://127.0.0.1:${detected.port}/api/providers`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000)
    })

    if (!listRes.ok) {
      return {
        success: false,
        removed: 0,
        port: detected.port,
        error: `Không đọc được danh sách providers từ 9router (HTTP ${listRes.status})`
      }
    }

    const data = (await listRes.json()) as any
    const connections: any[] = Array.isArray(data?.connections)
      ? data.connections
      : Array.isArray(data)
      ? data
      : []

    const matches = connections.filter((c) => {
      if (!c || c.provider !== 'codex' || !c.id) return false
      const cEmail = String(c.email || '').trim().toLowerCase()
      const cName = String(c.name || '').trim().toLowerCase()
      return cEmail === targetEmail || cName === targetEmail
    })

    let removed = 0
    for (const m of matches) {
      const delRes = await fetch(
        `http://127.0.0.1:${detected.port}/api/providers/${encodeURIComponent(String(m.id))}`,
        {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(8000)
        }
      )
      if (delRes.ok) {
        removed++
      }
    }

    return { success: true, removed, port: detected.port }
  } catch (err: any) {
    return {
      success: false,
      removed: 0,
      port: detected.port,
      error: `Lỗi xoá tài khoản khỏi 9router: ${err?.message || String(err)}`
    }
  }
}

export async function importTo9Router(
  conn: NineRouterConnection,
  preferredPort?: number,
  options?: { replaceExisting?: boolean; dataDir?: string }
): Promise<{ success: boolean; inserted?: number; replaced?: number; port?: number; error?: string }> {
  const dataDir = options?.dataDir || getNineRouterDataDir()
  const detected = await detectNineRouter(preferredPort, dataDir)
  const activePort = detected.port || preferredPort || 20128
  const cliToken = readNineRouterCliToken(dataDir)
  const headers = buildNineRouterHeaders(cliToken)

  let replaced = 0
  if (options?.replaceExisting !== false && conn.email) {
    const rm = await removeFrom9RouterByEmail(conn.email, activePort, dataDir)
    if (rm.success && rm.removed > 0) {
      replaced = rm.removed
    }
  }

  // 1. Thử API chuẩn của 9router v0.5+: POST /api/oauth/codex/bulk-import
  try {
    const bulkUrl = `http://127.0.0.1:${activePort}/api/oauth/codex/bulk-import`
    const res = await fetch(bulkUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ accounts: [conn] }),
      signal: AbortSignal.timeout(10000)
    })

    if (res.ok) {
      const data = (await res.json()) as any
      const okCount = Number(data?.success ?? 0)
      const failedCount = Number(data?.failed ?? 0)
      if (okCount > 0) {
        return {
          success: true,
          inserted: replaced > 0 ? 0 : okCount,
          replaced,
          port: activePort
        }
      }
      const firstErr = Array.isArray(data?.results)
        ? data.results.find((r: any) => !r?.ok)?.error
        : undefined
      return {
        success: false,
        port: activePort,
        error: firstErr || data?.error || `9router bulk-import thất bại (failed=${failedCount})`
      }
    }

    if (res.status === 401 || res.status === 403) {
      return {
        success: false,
        port: activePort,
        error: `9router yêu cầu xác thực CLI token (HTTP ${res.status})`
      }
    }

    // Nếu không phải 404 thì trả lỗi luôn, còn 404 thì fallback sang /api/import (legacy)
    if (res.status !== 404) {
      return {
        success: false,
        port: activePort,
        error: `HTTP ${res.status}: ${res.statusText}`
      }
    }
  } catch (err: any) {
    return {
      success: false,
      port: activePort,
      error: `9router offline hoặc không phản hồi: ${err?.message || String(err)}`
    }
  }

  // 2. Fallback cho phiên bản 9router cũ: POST /api/import
  try {
    const legacyUrl = `http://127.0.0.1:${activePort}/api/import`
    const res = await fetch(legacyUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ connections: [conn] }),
      signal: AbortSignal.timeout(10000)
    })

    if (!res.ok) {
      return { success: false, port: activePort, error: `HTTP ${res.status}: ${res.statusText}` }
    }

    const data = (await res.json()) as any
    return {
      success: true,
      inserted: data.inserted ?? 1,
      replaced: data.replaced ?? replaced,
      port: activePort
    }
  } catch (err: any) {
    return {
      success: false,
      port: activePort,
      error: `9router offline hoặc không phản hồi: ${err?.message || String(err)}`
    }
  }
}
