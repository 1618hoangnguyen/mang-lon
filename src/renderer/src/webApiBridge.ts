const AUTH_STORAGE_KEY = 'codex_web_auth_token'

export function getStoredWebToken(): string {
  try {
    return localStorage.getItem(AUTH_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

export function setStoredWebToken(token: string): void {
  try {
    if (token) localStorage.setItem(AUTH_STORAGE_KEY, token)
    else localStorage.removeItem(AUTH_STORAGE_KEY)
  } catch {}
}

type Listener = (event: any, ...args: unknown[]) => void
const listenersMap = new Map<string, Set<Listener>>()
let eventSource: EventSource | null = null

export function connectWebEvents(): void {
  if (typeof window === 'undefined' || (window as any).__electronPreload) return
  if (eventSource) {
    eventSource.close()
    eventSource = null
  }
  const token = getStoredWebToken()
  const url = token ? `/api/events?token=${encodeURIComponent(token)}` : '/api/events'
  eventSource = new EventSource(url)
  eventSource.onmessage = (ev) => {
    try {
      const parsed = JSON.parse(ev.data)
      const set = listenersMap.get(parsed.channel)
      if (set) {
        for (const fn of set) {
          fn({}, parsed.data)
        }
      }
    } catch {}
  }
}

async function rpcInvoke(channel: string, ...args: unknown[]): Promise<any> {
  const token = getStoredWebToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const res = await fetch(`/api/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ args })
  })

  if (res.status === 401) {
    setStoredWebToken('')
    window.dispatchEvent(new CustomEvent('codex:auth-required'))
    throw new Error('Phiên đăng nhập Web UI không hợp lệ hoặc đã hết hạn')
  }

  const data = await res.json()
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `RPC ${channel} failed (${res.status})`)
  }
  return data.result
}

async function downloadExportedFile(payload: {
  accountIds?: string[]
  format: string
}): Promise<{
  success: boolean
  downloaded?: boolean
  fileName?: string
  filesCount?: number
  error?: string
}> {
  const token = getStoredWebToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const res = await fetch('/api/export/download', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      format: payload?.format,
      accountIds: payload?.accountIds
    })
  })

  if (res.status === 401) {
    setStoredWebToken('')
    window.dispatchEvent(new CustomEvent('codex:auth-required'))
    throw new Error('Phiên đăng nhập Web UI không hợp lệ hoặc đã hết hạn')
  }

  if (!res.ok) {
    let errMsg = `Xuất file thất bại (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.error) errMsg = data.error
    } catch {}
    return { success: false, error: errMsg }
  }

  const blob = await res.blob()
  const disp = res.headers.get('Content-Disposition') || ''
  const match = disp.match(/filename="([^"]+)"/i)
  const fileName =
    res.headers.get('X-Export-Filename') || match?.[1] || `${payload?.format || 'export'}_${Date.now()}.txt`
  const filesCount = Number(res.headers.get('X-Export-Files-Count') || '1') || 1

  const blobUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = blobUrl
  link.download = fileName
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10000)

  return {
    success: true,
    downloaded: true,
    fileName,
    filesCount
  }
}

/**
 * Tự động khởi tạo window.api tương thích 100% với Electron Preload khi chạy trên trình duyệt Web (VPS)
 */
export function installWebApiBridgeIfNeeded(): boolean {
  if (typeof window === 'undefined') return false
  if ((window as any).api) {
    ;(window as any).__electronPreload = true
    return false
  }

  const webApi = {
    accounts: {
      list: () => rpcInvoke('accounts:list'),
      upsert: (account: any) => rpcInvoke('accounts:upsert', account),
      delete: (id: string) => rpcInvoke('accounts:delete', id),
      clear: () => rpcInvoke('accounts:clear'),
      useForCodex: (id: string) => rpcInvoke('accounts:useForCodex', id),
      refreshToken: (id: string) => rpcInvoke('accounts:refreshToken', id),
      relogin: (id: string, options?: any) => rpcInvoke('accounts:relogin', id, options),
      reloginBatch: (payload: any) => rpcInvoke('accounts:reloginBatch', payload)
    },
    totp: {
      generate: (secret: string) => rpcInvoke('totp:generate', secret)
    },
    oauth: {
      startManualLogin: () => rpcInvoke('oauth:startManualLogin')
    },
    autologin: {
      parse: (text: string) => rpcInvoke('autologin:parse', text),
      start: (payload: any) => rpcInvoke('autologin:start', payload),
      cancel: () => rpcInvoke('autologin:cancel')
    },
    integrations: {
      detectLocal: () => rpcInvoke('integrations:detectLocal'),
      pushNineRouter: (accountIds?: string[]) =>
        rpcInvoke('integrations:pushNineRouter', { accountIds }),
      pushCliProxyApi: (accountIds?: string[], targetDir?: string) =>
        rpcInvoke('integrations:pushCliProxyApi', { accountIds, targetDir }),
      pushCockpit: (accountIds?: string[]) =>
        rpcInvoke('integrations:pushCockpit', { accountIds })
    },
    twofactor: {
      start: (payload: any) => rpcInvoke('twofactor:start', payload),
      cancel: () => rpcInvoke('twofactor:cancel')
    },
    emailchange: {
      testWorker: (payload: any) => rpcInvoke('emailchange:testWorker', payload),
      start: (payload: any) => rpcInvoke('emailchange:start', payload),
      cancel: () => rpcInvoke('emailchange:cancel')
    },
    converter: {
      convert: (payload: any) => rpcInvoke('converter:convert', payload)
    },
    export: {
      exportAccounts: (payload: any) => downloadExportedFile(payload)
    },
    codex: {
      getCurrentEmail: () => rpcInvoke('codex:getCurrentEmail')
    },
    settings: {
      get: () => rpcInvoke('settings:get'),
      save: (settings: any) => rpcInvoke('settings:save', settings)
    },
    tokenRefresher: {
      status: () => rpcInvoke('tokenRefresher:status'),
      runNow: (options?: { ignoreCooldown?: boolean }) =>
        rpcInvoke('tokenRefresher:runNow', options || {}),
      cancel: () => rpcInvoke('tokenRefresher:cancel')
    },
    auth: {
      changePassword: async (payload: { currentPassword: string; newPassword: string }) => {
        const res = await rpcInvoke('auth:changePassword', payload)
        if (res?.success && payload?.newPassword?.trim()) {
          setStoredWebToken(payload.newPassword.trim())
          connectWebEvents()
        }
        return res
      }
    },
    gmail: {
      testImap: (payload: { email: string; appPassword: string; host?: string }) =>
        rpcInvoke('gmail:testImap', payload)
    },
    viotp: {
      test: (apiKey: string) => rpcInvoke('viotp:test', { apiKey })
    },
    quota: {
      checkBatch: (accountIds?: string[]) => rpcInvoke('quota:checkBatch', { accountIds }),
      autoSwitchCodex: (thresholdPercent?: number) =>
        rpcInvoke('quota:autoSwitchCodex', { thresholdPercent }),
      autoSwitchStatus: () => rpcInvoke('quota:autoSwitchStatus'),
      resetCredit: (accountId: string) => rpcInvoke('quota:resetCredit', { accountId })
    },
    offer: {
      checkBatch: (accountIds?: string[]) => rpcInvoke('offer:checkBatch', { accountIds })
    },
    workspace: {
      discover: (ownerAccountId: string) => rpcInvoke('workspace:discover', { ownerAccountId }),
      overview: (payload: any) => rpcInvoke('workspace:overview', payload),
      invite: (payload: any) => rpcInvoke('workspace:invite', payload),
      revokeInvite: (payload: any) => rpcInvoke('workspace:revokeInvite', payload),
      removeMember: (payload: any) => rpcInvoke('workspace:removeMember', payload),
      updateSeat: (payload: any) => rpcInvoke('workspace:updateSeat', payload),
      autoJoin: (payload: any) => rpcInvoke('workspace:autoJoin', payload),
      autoRotateOnce: (payload: any) => rpcInvoke('workspace:autoRotateOnce', payload),
      cancelRotate: () => rpcInvoke('workspace:cancelRotate'),
      monitorStart: (payload: any) => rpcInvoke('workspace:monitorStart', payload),
      monitorStop: () => rpcInvoke('workspace:monitorStop'),
      monitorStatus: () => rpcInvoke('workspace:monitorStatus')
    },
    dialog: {
      selectDirectory: () => rpcInvoke('dialog:selectDirectory')
    },
    import: {
      parseJson: (rawJson: string) => rpcInvoke('import:parseJson', { rawJson }),
      commit: (records: any[]) => rpcInvoke('import:commit', { records })
    },
    app: {
      openExternal: (url: string) => {
        window.open(url, '_blank', 'noopener,noreferrer')
        return Promise.resolve({ success: true })
      },
      openPath: () => Promise.resolve({ success: true }),
      getUserDataPath: () => rpcInvoke('app:getUserDataPath')
    },
    jobs: {
      status: () => rpcInvoke('jobs:status')
    },
    logs: {
      list: (options?: { limit?: number; category?: string }) =>
        rpcInvoke('logs:list', options || {}),
      clear: () => rpcInvoke('logs:clear')
    },
    on: (channel: string, listener: Listener) => {
      if (!listenersMap.has(channel)) listenersMap.set(channel, new Set())
      listenersMap.get(channel)!.add(listener)
      return () => {
        listenersMap.get(channel)?.delete(listener)
      }
    },
    off: (channel: string, listener: Listener) => {
      listenersMap.get(channel)?.delete(listener)
    }
  }

  ;(window as any).api = webApi
  return true
}
