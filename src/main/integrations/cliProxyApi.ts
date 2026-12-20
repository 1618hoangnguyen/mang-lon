import fs from 'fs'
import os from 'os'
import path from 'path'
import { Account } from '../store/models'
import { exportAccounts } from '../exporters/exportBundle'

export interface CliProxyDetectionResult {
  available: boolean
  authDir: string
  fileCount: number
}

export interface CliProxyCodexFileStatus {
  fileName: string
  email: string
  expired?: string
  lastRefresh?: string
  disabled: boolean
  hasRefreshToken: boolean
}

export interface CliProxyRuntimeCredentialStatus {
  id: string
  name: string
  email: string
  provider: string
  status: string
  statusMessage?: string
  disabled: boolean
  unavailable: boolean
  /** CPA đang chặn credential này vì quota (429), cần xác nhận lại bằng quota thật */
  quotaExceeded?: boolean
  expired?: string
  lastRefresh?: string
}

export function readCliProxyManagementKey(configuredDir?: string): string | null {
  if (process.env.CLIPROXY_MANAGEMENT_KEY?.trim()) {
    return process.env.CLIPROXY_MANAGEMENT_KEY.trim()
  }
  const authDir = resolveCliProxyAuthDir(configuredDir)
  try {
    const keyPath = path.join(authDir, 'management-key.txt')
    if (fs.existsSync(keyPath)) {
      const val = fs.readFileSync(keyPath, 'utf-8').trim()
      if (val) return val
    }
  } catch {
    // Ignore read error
  }
  return null
}

/**
 * Kiểm tra một credential Codex runtime trên CLIProxyAPI có đang bị lỗi xác thực 401 / thu hồi token không.
 * Bỏ qua lỗi 429 (hết quota / rate limit cooldown) và lỗi 400 model không hỗ trợ.
 */
export function isCliProxyAuthFailure(cred: Partial<CliProxyRuntimeCredentialStatus>): boolean {
  const msg = String(cred.statusMessage || '').toLowerCase()
  const status = String(cred.status || '').toLowerCase()

  if (msg) {
    if (
      (/\b429\b/.test(msg) || msg.includes('rate_limit') || msg.includes('quota')) &&
      !/\b401\b/.test(msg) &&
      !msg.includes('invalidated') &&
      !msg.includes('refresh_token_reused') &&
      !msg.includes('invalid_grant')
    ) {
      return false
    }
    if (
      (/\b400\b/.test(msg) || msg.includes('invalid_request_error')) &&
      !/\b401\b/.test(msg) &&
      !msg.includes('auth_unavailable') &&
      !msg.includes('invalidated') &&
      !msg.includes('refresh_token')
    ) {
      return false
    }
    if (
      /\b401\b/.test(msg) ||
      msg.includes('auth_unavailable') ||
      msg.includes('authentication_error') ||
      msg.includes('invalidated oauth token') ||
      msg.includes('refresh_token_reused') ||
      msg.includes('invalid_grant') ||
      msg.includes('token_expired') ||
      msg.includes('token expired') ||
      msg.includes('unauthorized') ||
      msg.includes('re-authenticate') ||
      msg.includes('revoked') ||
      msg.includes('failed to refresh')
    ) {
      return true
    }
  }

  if (status === 'expired' || status === 'unauthorized' || status === 'auth_error') {
    return true
  }

  return false
}

export function isCliProxyQuotaFailure(cred: Partial<CliProxyRuntimeCredentialStatus>): boolean {
  const text = `${String(cred.statusMessage || '')} ${String(cred.status || '')}`.toLowerCase()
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

function extractEmailFromCliProxyItem(item: any): string {
  const direct = String(item?.email || item?.account || '').trim().toLowerCase()
  if (direct && direct.includes('@')) return direct
  const name = String(item?.name || item?.id || '')
  const match = name.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)
  return match ? match[0].toLowerCase() : ''
}

export async function listCliProxyRuntimeCredentials(
  configuredDir?: string,
  port = Number(process.env.CLIPROXY_PORT || 8317)
): Promise<{
  available: boolean
  port: number
  credentials: CliProxyRuntimeCredentialStatus[]
  error?: string
}> {
  const mgmtKey = readCliProxyManagementKey(configuredDir)
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (mgmtKey) {
    headers['Authorization'] = `Bearer ${mgmtKey}`
  }

  const endpoints = ['/v8/management/credentials', '/v0/management/auth-files']
  let lastErr = ''

  for (const ep of endpoints) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${ep}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(6000)
      })
      if (res.status === 404) {
        continue
      }
      if (!res.ok) {
        lastErr = `HTTP ${res.status} (${ep})`
        continue
      }
      const data = (await res.json()) as any
      const rawList: any[] = Array.isArray(data?.files)
        ? data.files
        : Array.isArray(data?.credentials)
        ? data.credentials
        : Array.isArray(data)
        ? data
        : []

      const credentials: CliProxyRuntimeCredentialStatus[] = rawList
        .map((item) => {
          const provider = String(item?.provider || item?.type || '').trim().toLowerCase()
          const email = extractEmailFromCliProxyItem(item)
          return {
            id: String(item?.id || item?.name || email),
            name: String(item?.name || item?.id || email),
            email,
            provider: provider || 'codex',
            status: String(item?.status || ''),
            statusMessage:
              typeof item?.status_message === 'string'
                ? item.status_message
                : typeof item?.last_error === 'string'
                ? item.last_error
                : typeof item?.error === 'string'
                ? item.error
                : undefined,
            disabled: Boolean(item?.disabled),
            unavailable: Boolean(item?.unavailable),
            quotaExceeded:
              (Array.isArray(item?.cooldowns) &&
                item.cooldowns.some(
                  (c: any) => c?.reason === 'quota' || c?.reason === 'credential_quota'
                )) ||
              isCliProxyQuotaFailure({
                status: String(item?.status || ''),
                statusMessage: String(item?.status_message || '')
              }),
            expired: typeof item?.expired === 'string' ? item.expired : undefined,
            lastRefresh: typeof item?.last_refresh === 'string' ? item.last_refresh : undefined
          }
        })
        .filter((c) => Boolean(c.email) && (c.provider === 'codex' || c.provider === 'openai'))

      return { available: true, port, credentials }
    } catch (err: any) {
      lastErr = err?.message || String(err)
    }
  }

  return {
    available: false,
    port,
    credentials: [],
    error: lastErr || 'CLIProxyAPI management API không khả dụng'
  }
}

export function listCliProxyCodexFiles(
  configuredDir?: string
): { available: boolean; authDir: string; files: CliProxyCodexFileStatus[] } {
  const authDir = resolveCliProxyAuthDir(configuredDir)
  try {
    if (!fs.existsSync(authDir) || !fs.statSync(authDir).isDirectory()) {
      return { available: false, authDir, files: [] }
    }
    const entries = fs.readdirSync(authDir)
    const files: CliProxyCodexFileStatus[] = []
    for (const name of entries) {
      if (!name.toLowerCase().endsWith('.json')) continue
      const fullPath = path.join(authDir, name)
      try {
        if (!fs.statSync(fullPath).isFile()) continue
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8'))
        const fileType = String(parsed?.type || '').toLowerCase()
        const email = String(parsed?.email || '').trim().toLowerCase()
        if (!email) continue
        if (fileType && fileType !== 'codex') continue
        files.push({
          fileName: name,
          email,
          expired: typeof parsed?.expired === 'string' ? parsed.expired : undefined,
          lastRefresh: typeof parsed?.last_refresh === 'string' ? parsed.last_refresh : undefined,
          disabled: Boolean(parsed?.disabled),
          hasRefreshToken: Boolean(parsed?.refresh_token)
        })
      } catch {
        // Ignore non-auth JSON files
      }
    }
    return { available: true, authDir, files }
  } catch {
    return { available: false, authDir, files: [] }
  }
}

export function resolveCliProxyAuthDir(configuredDir?: string): string {
  const dir = (configuredDir || process.env.CLIPROXY_AUTH_DIR || '').trim()
  if (dir) return dir
  return path.join(os.homedir(), '.cli-proxy-api')
}

export function detectCliProxyApi(configuredDir?: string): CliProxyDetectionResult {
  const authDir = resolveCliProxyAuthDir(configuredDir)
  try {
    if (!fs.existsSync(authDir) || !fs.statSync(authDir).isDirectory()) {
      return { available: false, authDir, fileCount: 0 }
    }
    const entries = fs.readdirSync(authDir)
    const fileCount = entries.filter((f) => f.toLowerCase().endsWith('.json')).length
    return { available: true, authDir, fileCount }
  } catch {
    return { available: false, authDir, fileCount: 0 }
  }
}

/**
 * Xoá tất cả file auth codex (*.json) trong thư mục auth-dir của CLIProxyAPI khớp email.
 */
export function removeAccountFromCliProxyApiByEmail(
  email: string,
  configuredDir?: string
): { success: boolean; removedFiles: string[]; authDir: string; error?: string } {
  const targetEmail = email.trim().toLowerCase()
  const authDir = resolveCliProxyAuthDir(configuredDir)

  if (!targetEmail) {
    return { success: false, removedFiles: [], authDir, error: 'Thiếu email cần xoá' }
  }

  if (!fs.existsSync(authDir) || !fs.statSync(authDir).isDirectory()) {
    return { success: false, removedFiles: [], authDir, error: `Không tìm thấy thư mục ${authDir}` }
  }

  const removedFiles: string[] = []
  try {
    const entries = fs.readdirSync(authDir)
    for (const name of entries) {
      if (!name.toLowerCase().endsWith('.json')) continue
      const fullPath = path.join(authDir, name)
      try {
        if (!fs.statSync(fullPath).isFile()) continue
        const raw = fs.readFileSync(fullPath, 'utf-8')
        const parsed = JSON.parse(raw)
        const fileType = String(parsed?.type || '').toLowerCase()
        const fileEmail = String(parsed?.email || '').trim().toLowerCase()
        if ((fileType === 'codex' || !fileType) && fileEmail === targetEmail) {
          fs.unlinkSync(fullPath)
          removedFiles.push(name)
        }
      } catch {
        // Bỏ qua file không phải JSON auth
      }
    }
    return { success: true, removedFiles, authDir }
  } catch (err: any) {
    return {
      success: false,
      removedFiles,
      authDir,
      error: err?.message || String(err)
    }
  }
}

function readCodexAuthByEmail(authDir: string): Map<string, Record<string, any>> {
  const byEmail = new Map<string, Record<string, any>>()
  for (const name of fs.readdirSync(authDir)) {
    if (!name.toLowerCase().endsWith('.json')) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(authDir, name), 'utf-8'))
      const type = String(parsed?.type || '').toLowerCase()
      const email = String(parsed?.email || '').trim().toLowerCase()
      if (!email || (type && type !== 'codex')) continue
      // Nhiều file cùng email: chỉ cần một file đang tắt thì coi như người dùng muốn tắt
      const disabled = Boolean(parsed.disabled || byEmail.get(email)?.disabled)
      byEmail.set(email, { ...byEmail.get(email), ...parsed, disabled })
    } catch {
      // Bỏ qua file không phải JSON auth
    }
  }
  return byEmail
}

/**
 * Ghi danh sách tài khoản vào thư mục auth-dir của CLIProxyAPI dưới định dạng codex-*.json.
 * Nếu đã có file cũ cùng email sẽ tự dọn để tránh trùng lặp token hết hạn.
 */
export function pushAccountsToCliProxyApi(
  accounts: Account[],
  configuredDir?: string,
  options?: { createDirIfMissing?: boolean; deduplicateByEmail?: boolean }
): { success: boolean; count: number; targetDir: string; writtenFiles: string[]; error?: string } {
  const targetDir = resolveCliProxyAuthDir(configuredDir)
  const eligible = accounts.filter((a) => Boolean(a.tokens?.accessToken) && !a.tokens?.webOnly)

  if (eligible.length === 0) {
    return {
      success: false,
      count: 0,
      targetDir,
      writtenFiles: [],
      error: 'Không có tài khoản nào có Access Token hợp lệ'
    }
  }

  try {
    const exists = fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()
    if (!exists) {
      if (options?.createDirIfMissing === false) {
        return {
          success: false,
          count: 0,
          targetDir,
          writtenFiles: [],
          error: `Thư mục CLIProxyAPI không tồn tại: ${targetDir}`
        }
      }
      fs.mkdirSync(targetDir, { recursive: true })
    }

    // Đọc file cũ trước khi dọn, để không làm mất những gì người dùng đã chỉnh trên CLIProxyAPI
    const previous = readCodexAuthByEmail(targetDir)

    if (options?.deduplicateByEmail !== false) {
      for (const acc of eligible) {
        removeAccountFromCliProxyApiByEmail(acc.email, targetDir)
      }
    }

    const files = exportAccounts(eligible, 'cpa')
    const writtenFiles: string[] = []
    for (const file of files) {
      const filePath = path.join(targetDir, file.name)
      const fresh = JSON.parse(file.content)
      const old = previous.get(String(fresh.email || '').trim().toLowerCase())
      const content = old
        ? JSON.stringify({ ...old, ...fresh, disabled: Boolean(old.disabled) }, null, 2)
        : file.content
      fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 })
      writtenFiles.push(file.name)
    }

    return {
      success: true,
      count: writtenFiles.length,
      targetDir,
      writtenFiles
    }
  } catch (err: any) {
    return {
      success: false,
      count: 0,
      targetDir,
      writtenFiles: [],
      error: err?.message || String(err)
    }
  }
}
