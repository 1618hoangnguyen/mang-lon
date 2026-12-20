import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'
import { Account } from '../main/store/models'
import { ParseResult } from '../main/parsers/inputParser'
import { JobProgress } from '../main/queue/jobQueue'
import { TargetFormat } from '../main/converter/formatConverter'

export const api = {
  accounts: {
    list: (): Promise<Account[]> => ipcRenderer.invoke('accounts:list'),
    upsert: (account: Account): Promise<{ success: boolean; account: Account }> =>
      ipcRenderer.invoke('accounts:upsert', account),
    delete: (id: string): Promise<{ success: boolean }> => ipcRenderer.invoke('accounts:delete', id),
    clear: (): Promise<{ success: boolean }> => ipcRenderer.invoke('accounts:clear'),
    useForCodex: (id: string): Promise<{ success: boolean; backupPath?: string; error?: string }> =>
      ipcRenderer.invoke('accounts:useForCodex', id),
    refreshToken: (id: string): Promise<{ success: boolean; account?: Account; error?: string }> =>
      ipcRenderer.invoke('accounts:refreshToken', id),
    relogin: (
      id: string,
      options?: { headed?: boolean }
    ): Promise<{ success: boolean; account?: Account; error?: string }> =>
      ipcRenderer.invoke('accounts:relogin', id, options),
    reloginBatch: (payload: {
      accountIds: string[]
      concurrency?: number
      headed?: boolean
    }): Promise<{
      success: boolean
      async?: boolean
      total?: number
      successCount?: number
      failCount?: number
      error?: string
      results?: any[]
    }> => ipcRenderer.invoke('accounts:reloginBatch', payload)
  },
  totp: {
    generate: (
      secret: string
    ): Promise<{ success: boolean; code?: string; timeRemaining?: number; error?: string }> =>
      ipcRenderer.invoke('totp:generate', secret)
  },
  oauth: {
    startManualLogin: (): Promise<{ success: boolean; account?: Account; error?: string }> =>
      ipcRenderer.invoke('oauth:startManualLogin')
  },
  autologin: {
    parse: (text: string): Promise<ParseResult> => ipcRenderer.invoke('autologin:parse', text),
    start: (payload: {
      rawText: string
      concurrency: number
      headed: boolean
      directNineRouter: boolean
      directCockpit: boolean
      saveCredentials: boolean
      useViotp?: boolean
    }): Promise<{ success: boolean; results?: JobProgress[]; error?: string }> =>
      ipcRenderer.invoke('autologin:start', payload),
    cancel: (): Promise<{ success: boolean }> => ipcRenderer.invoke('autologin:cancel')
  },
  integrations: {
    detectLocal: (): Promise<{
      nineRouter: { available: boolean; port?: number; hasCliAuth: boolean; apiVersion?: string; error?: string }
      cliProxyApi: { available: boolean; authDir: string; fileCount: number }
    }> => ipcRenderer.invoke('integrations:detectLocal'),
    pushNineRouter: (
      accountIds?: string[]
    ): Promise<{ success: boolean; count?: number; inserted?: number; replaced?: number; port?: number; error?: string }> =>
      ipcRenderer.invoke('integrations:pushNineRouter', { accountIds }),
    pushCliProxyApi: (
      accountIds?: string[],
      targetDir?: string
    ): Promise<{ success: boolean; count?: number; targetDir?: string; error?: string }> =>
      ipcRenderer.invoke('integrations:pushCliProxyApi', { accountIds, targetDir }),
    pushCockpit: (
      accountIds?: string[]
    ): Promise<{ success: boolean; count?: number; method?: string; error?: string }> =>
      ipcRenderer.invoke('integrations:pushCockpit', { accountIds })
  },
  twofactor: {
    start: (payload: {
      rawText: string
      action: 'rotate' | 'enable' | 'disable'
      concurrency: number
      headed: boolean
      saveVault: boolean
    }): Promise<{ success: boolean; results?: JobProgress[]; error?: string }> =>
      ipcRenderer.invoke('twofactor:start', payload),
    cancel: (): Promise<{ success: boolean }> => ipcRenderer.invoke('twofactor:cancel')
  },
  emailchange: {
    testWorker: (payload: {
      workerUrl: string
      apiKey?: string
    }): Promise<{ success: boolean; kvBound?: boolean; message: string }> =>
      ipcRenderer.invoke('emailchange:testWorker', payload),
    start: (payload: {
      items: {
        oldEmail: string
        newEmail: string
        password?: string
        totpSecret?: string
      }[]
      concurrency: number
      headed: boolean
      saveVault: boolean
      reloginAfterChange: boolean
      workerUrl?: string
      workerApiKey?: string
    }): Promise<{ success: boolean; results?: JobProgress[]; error?: string }> =>
      ipcRenderer.invoke('emailchange:start', payload),
    cancel: (): Promise<{ success: boolean }> => ipcRenderer.invoke('emailchange:cancel')
  },
  converter: {
    convert: (payload: {
      rawJson: string
      format: TargetFormat
    }): Promise<{ success: boolean; count: number; result?: any; error?: string }> =>
      ipcRenderer.invoke('converter:convert', payload)
  },
  export: {
    exportAccounts: (payload: {
      accountIds?: string[]
      format: TargetFormat | 'csv' | 'twoFactor'
      targetDir?: string
    }): Promise<{
      success: boolean
      filesCount?: number
      targetDir?: string
      downloaded?: boolean
      fileName?: string
      error?: string
    }> => ipcRenderer.invoke('export:exportAccounts', payload)
  },
  codex: {
    getCurrentEmail: (): Promise<string | null> => ipcRenderer.invoke('codex:getCurrentEmail')
  },
  settings: {
    get: (): Promise<any> => ipcRenderer.invoke('settings:get'),
    save: (settings: any): Promise<{ success: boolean; settings: any }> =>
      ipcRenderer.invoke('settings:save', settings)
  },
  tokenRefresher: {
    status: (): Promise<any> => ipcRenderer.invoke('tokenRefresher:status'),
    runNow: (options?: { ignoreCooldown?: boolean }): Promise<any> =>
      ipcRenderer.invoke('tokenRefresher:runNow', options || {}),
    cancel: (): Promise<{ success: boolean }> => ipcRenderer.invoke('tokenRefresher:cancel')
  },
  auth: {
    changePassword: (payload: {
      currentPassword: string
      newPassword: string
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('auth:changePassword', payload)
  },
  gmail: {
    testImap: (payload: {
      email: string
      appPassword: string
      host?: string
    }): Promise<{ success: boolean; mailbox?: string; message: string }> =>
      ipcRenderer.invoke('gmail:testImap', payload)
  },
  viotp: {
    test: (
      apiKey: string
    ): Promise<{
      success: boolean
      balance?: number
      service?: { id: number; name: string; price: number } | null
      message: string
    }> => ipcRenderer.invoke('viotp:test', { apiKey })
  },
  quota: {
    checkBatch: (
      accountIds?: string[]
    ): Promise<{
      success: boolean
      checked: number
      failed: number
      accounts: Account[]
      error?: string
    }> => ipcRenderer.invoke('quota:checkBatch', { accountIds }),
    autoSwitchCodex: (
      thresholdPercent?: number
    ): Promise<{
      success: boolean
      switched: boolean
      fromEmail?: string | null
      toEmail?: string
      message: string
    }> => ipcRenderer.invoke('quota:autoSwitchCodex', { thresholdPercent }),
    autoSwitchStatus: (): Promise<{
      enabled: boolean
      running: boolean
      checking: boolean
      watchingSessions?: boolean
      intervalMinutes: number
      thresholdPercent: number
      lastRunAt?: string
      nextRunAt?: string
      lastMessage?: string
      lastSwitchedTo?: string
    }> => ipcRenderer.invoke('quota:autoSwitchStatus'),
    resetCredit: (
      accountId: string
    ): Promise<{
      success: boolean
      account?: Account
      redeemedCreditId?: string
      remainingCount?: number
      message?: string
      error?: string
    }> => ipcRenderer.invoke('quota:resetCredit', { accountId })
  },
  offer: {
    checkBatch: (accountIds?: string[]) =>
      ipcRenderer.invoke('offer:checkBatch', { accountIds })
  },
  workspace: {
    discover: (
      ownerAccountId: string
    ): Promise<{
      success: boolean
      workspaces: Array<{ accountId: string; name?: string; planType?: string; role?: string }>
      error?: string
    }> => ipcRenderer.invoke('workspace:discover', { ownerAccountId }),
    overview: (payload: {
      ownerAccountId: string
      workspaceAccountId?: string
    }): Promise<{ success: boolean; overview?: any; error?: string }> =>
      ipcRenderer.invoke('workspace:overview', payload),
    invite: (payload: {
      ownerAccountId: string
      workspaceAccountId: string
      emails: string[]
      role?: string
      seatType?: string
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:invite', payload),
    revokeInvite: (payload: {
      ownerAccountId: string
      workspaceAccountId: string
      emailAddress: string
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:revokeInvite', payload),
    removeMember: (payload: {
      ownerAccountId: string
      workspaceAccountId: string
      userId: string
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:removeMember', payload),
    updateSeat: (payload: {
      ownerAccountId: string
      workspaceAccountId: string
      userId: string
      seatType: string
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('workspace:updateSeat', payload),
    autoJoin: (payload: {
      accountId: string
      headed?: boolean
    }): Promise<{ success: boolean; email?: string; error?: string }> =>
      ipcRenderer.invoke('workspace:autoJoin', payload),
    autoRotateOnce: (payload: {
      ownerAccountId: string
      workspaceAccountId?: string
      quotaThresholdPercent?: number
      replacementAccountIds?: string[]
      autoJoin?: boolean
      reloginAfterJoin?: boolean
      proxySyncTarget?: 'none' | 'nineRouter' | 'cliProxyApi' | 'both'
      autoSyncNineRouter?: boolean
      autoSyncCliProxyApi?: boolean
      removeKickedFromProxies?: boolean
      headed?: boolean
    }): Promise<{
      success: boolean
      async?: boolean
      checkedMembers?: number
      exhaustedCount?: number
      swaps?: any[]
      error?: string
    }> => ipcRenderer.invoke('workspace:autoRotateOnce', payload),
    cancelRotate: (): Promise<{ success: boolean }> => ipcRenderer.invoke('workspace:cancelRotate'),
    monitorStart: (payload: {
      ownerAccountId: string
      workspaceAccountId?: string
      quotaThresholdPercent?: number
      replacementAccountIds?: string[]
      autoJoin?: boolean
      reloginAfterJoin?: boolean
      proxySyncTarget?: 'none' | 'nineRouter' | 'cliProxyApi' | 'both'
      autoSyncNineRouter?: boolean
      autoSyncCliProxyApi?: boolean
      removeKickedFromProxies?: boolean
      headed?: boolean
      intervalMinutes?: number
    }): Promise<any> => ipcRenderer.invoke('workspace:monitorStart', payload),
    monitorStop: (): Promise<any> => ipcRenderer.invoke('workspace:monitorStop'),
    monitorStatus: (): Promise<any> => ipcRenderer.invoke('workspace:monitorStatus')
  },
  dialog: {
    selectDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:selectDirectory')
  },
  import: {
    parseJson: (rawJson: string): Promise<{ success: boolean; records: any[]; count: number; error?: string }> =>
      ipcRenderer.invoke('import:parseJson', { rawJson }),
    commit: (records: any[]): Promise<{ success: boolean; imported: number; error?: string }> =>
      ipcRenderer.invoke('import:commit', { records })
  },
  app: {
    openExternal: (url: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('app:openExternal', url),
    openPath: (path: string): Promise<{ success: boolean }> => ipcRenderer.invoke('app:openPath', path),
    getUserDataPath: (): Promise<string> => ipcRenderer.invoke('app:getUserDataPath')
  },
  jobs: {
    status: (): Promise<{
      activeTask: 'autologin' | 'twofactor' | 'emailchange' | 'relogin' | null
      workspaceRotating?: boolean
    }> => Promise.resolve({ activeTask: null, workspaceRotating: false })
  },
  logs: {
    list: (options?: { limit?: number; category?: string }): Promise<any[]> =>
      ipcRenderer.invoke('logs:list', options || {}),
    clear: (): Promise<{ success: boolean }> => ipcRenderer.invoke('logs:clear')
  },
  on: (channel: string, listener: (event: IpcRendererEvent, ...args: unknown[]) => void) => {
    const subscription = (event: IpcRendererEvent, ...args: unknown[]) => listener(event, ...args)
    ipcRenderer.on(channel, subscription)
    return () => {
      ipcRenderer.removeListener(channel, subscription)
    }
  },
  off: (channel: string, listener: (event: IpcRendererEvent, ...args: unknown[]) => void) => {
    ipcRenderer.removeListener(channel, listener)
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore
  window.api = api
}
