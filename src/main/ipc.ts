import { ipcMain, shell, dialog, BrowserWindow } from 'electron'
import { vault } from './store/vault'
import { tokenRefresher } from './tokenRefresher'
import { AccountSchema, Account } from './store/models'
import { buildAuthUrl, exchangeCode, refreshOAuthToken, decodeJwt } from './oauth/client'
import { callbackServer } from './oauth/callbackServer'
import {
  useAccountForCodex,
  getCurrentCodexEmail,
  restartRunningCodexAppServers
} from './codexSwitch'
import { parseAccountText } from './parsers/inputParser'
import { jobQueue } from './queue/jobQueue'
import { BrowserPool } from './automation/browserPool'
import { runLoginFlow } from './automation/loginFlow'
import { convertSessionJson, TargetFormat, collectSessionRecords } from './converter/formatConverter'
import { exportAccounts } from './exporters/exportBundle'
import { settingsManager } from './store/settings'
import { activityLogStore, recordActivityEvent } from './store/activityLog'
import { updateTrayMenu } from './tray'
import {
  buildNineRouterConnection,
  detectNineRouter,
  importTo9Router
} from './integrations/nineRouter'
import { detectCliProxyApi, pushAccountsToCliProxyApi } from './integrations/cliProxyApi'
import { buildCockpitTokenItem, importToCockpit } from './integrations/cockpit'
import { testEmailWorkerConnection } from './services/emailOtpClient'
import { testGmailImapConnection } from './services/gmailImapClient'
import { testViOtpConnection } from './services/viotpClient'
import {
  checkAccountsQuotaBatch,
  autoSwitchCodexBestQuota,
  redeemAccountResetCredit
} from './services/quotaClient'
import { codexAutoSwitchMonitor } from './services/codexAutoSwitchMonitor'
import { checkAccountsOfferBatch } from './services/offerClient'
import {
  discoverWorkspaces,
  getWorkspaceOverview,
  inviteWorkspaceMembers,
  removeWorkspaceMember,
  revokeWorkspaceInvite,
  resolveWorkspaceAccountId,
  updateWorkspaceMemberSeat
} from './services/workspaceClient'
import {
  cancelWorkspaceAutoRotate,
  runWorkspaceAutoRotateOnce,
  setWorkspaceEventBroadcaster,
  workspaceAutoRotateMonitor
} from './services/workspaceAutoRotate'
import { runWorkspaceJoinFlow } from './automation/workspaceJoinFlow'
import { authenticator } from 'otplib'
import { z } from 'zod'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export function registerIpcHandlers(): void {
  const sendAndRecord = (
    sender: Electron.WebContents,
    channel: string,
    data: unknown
  ): void => {
    recordActivityEvent(channel, data)
    if (!sender.isDestroyed()) {
      sender.send(channel, data)
    }
  }

  // Ghi toàn bộ log Workspace Auto-Rotate xuống activity-logs.jsonl trên Desktop (Windows)
  setWorkspaceEventBroadcaster((ev) => {
    recordActivityEvent('workspace:progress', ev)
  })

  // TOTP Live Generation
  ipcMain.handle('totp:generate', (_event, secretRaw: unknown) => {
    try {
      const secret = z.string().parse(secretRaw).replace(/\s+/g, '')
      const code = authenticator.generate(secret)
      const timeRemaining = 30 - (Math.floor(Date.now() / 1000) % 30)
      return { success: true, code, timeRemaining }
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) }
    }
  })

  // Accounts CRUD
  ipcMain.handle('accounts:list', async () => {
    return await vault.list()
  })

  ipcMain.handle('accounts:upsert', async (_event, accountRaw: unknown) => {
    const account = AccountSchema.parse(accountRaw)
    await vault.upsert(account)
    updateTrayMenu().catch(() => {})
    return { success: true, account }
  })

  ipcMain.handle('accounts:delete', async (_event, idRaw: unknown) => {
    const id = z.string().parse(idRaw)
    const success = await vault.delete(id)
    updateTrayMenu().catch(() => {})
    return { success }
  })

  ipcMain.handle('accounts:clear', async () => {
    await vault.clear()
    updateTrayMenu().catch(() => {})
    return { success: true }
  })

  // Đăng nhập thủ công qua trình duyệt hệ thống
  ipcMain.handle('oauth:startManualLogin', async () => {
    try {
      await callbackServer.start()
      const { url, verifier, state } = buildAuthUrl()
      const codePromise = callbackServer.registerState(state)

      await shell.openExternal(url)
      const code = await codePromise

      const { tokens, error: exchangeError } = await exchangeCode(code, verifier)
      if (exchangeError || !tokens) {
        return { success: false, error: exchangeError || 'Không nhận được token' }
      }

      const info = decodeJwt(tokens.access_token)
      const now = new Date().toISOString()
      const existing = await vault.getByEmail(info.email)

      const account: Account = {
        id: existing?.id || crypto.randomUUID(),
        email: info.email,
        credential: existing?.credential,
        tokens: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token || existing?.tokens?.refreshToken,
          idToken: tokens.id_token || existing?.tokens?.idToken,
          expiresIn: tokens.expires_in || 864000,
          lastRefresh: now
        },
        chatgptAccountId: info.accountId || existing?.chatgptAccountId,
        planType: info.planType || existing?.planType || 'free',
        twoFactorStatus: existing?.twoFactorStatus || 'unknown',
        status: 'ok',
        tags: existing?.tags || ['manual_oauth'],
        createdAt: existing?.createdAt || now,
        updatedAt: now
      }

      await vault.upsert(account)
      return { success: true, account }
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) }
    }
  })

  // Sử dụng tài khoản cho Codex CLI (~/.codex/auth.json)
  ipcMain.handle('accounts:useForCodex', async (event, idRaw: unknown) => {
    const id = z.string().parse(idRaw)
    const account = await vault.get(id)
    if (!account) {
      return { success: false, error: 'Không tìm thấy tài khoản' }
    }
    const res = await useAccountForCodex(account)
    if (res.success) {
      const settings = await settingsManager.get().catch(() => null)
      if (settings?.autoSwitchCodexRestartOnSwitch !== false) {
        await restartRunningCodexAppServers({
          resumePaseo: settings?.autoSwitchCodexResumePaseo !== false
        }).catch(() => {})
      }
      sendAndRecord(event.sender, 'codex:switched', {
        email: account.email,
        message: `Đã chuyển tài khoản Codex CLI sang ${account.email} (thủ công)`
      })
      updateTrayMenu().catch(() => {})
    }
    return res
  })

  ipcMain.handle('codex:getCurrentEmail', async () => {
    return getCurrentCodexEmail()
  })

  // Làm mới token OAuth
  ipcMain.handle('accounts:refreshToken', async (_event, idRaw: unknown) => {
    const id = z.string().parse(idRaw)
    const account = await vault.get(id)
    if (!account || !account.tokens?.refreshToken) {
      return { success: false, error: 'Tài khoản không có refresh token để làm mới' }
    }

    const { tokens, error } = await refreshOAuthToken(account.tokens.refreshToken)
    if (error || !tokens) {
      account.status = 'expired'
      account.lastError = error
      await vault.upsert(account)
      return { success: false, error }
    }

    const now = new Date().toISOString()
    const info = decodeJwt(tokens.access_token)

    account.tokens.accessToken = tokens.access_token
    if (tokens.refresh_token) {
      account.tokens.refreshToken = tokens.refresh_token
    }
    if (tokens.id_token) {
      account.tokens.idToken = tokens.id_token
    }
    account.tokens.lastRefresh = now
    account.status = 'ok'
    account.planType = info.planType || account.planType
    account.updatedAt = now

    await vault.upsert(account)
    return { success: true, account }
  })

  // Đăng nhập lại 1 tài khoản bằng credentials đã lưu (Auto Re-login)
  ipcMain.handle('accounts:relogin', async (event, idRaw: unknown, options?: { headed?: boolean }) => {
    const id = z.string().parse(idRaw)
    const account = await vault.get(id)
    if (!account) {
      return { success: false, error: 'Không tìm thấy tài khoản trong Vault' }
    }
    if (!account.credential?.password) {
      return {
        success: false,
        error: `Tài khoản ${account.email} chưa lưu mật khẩu trong Vault. Vui lòng bấm "Pass/2FA" để nhập mật khẩu trước.`
      }
    }

    await callbackServer.start()

    let browserSession: any
    try {
      const settings = await settingsManager.get()
      const channel = settings.browserChannel || 'chrome'
      const headed = options?.headed ?? false

      browserSession = await BrowserPool.createSession({
        headless: !headed,
        channel
      })

      const res = await runLoginFlow(
        browserSession.page,
        account.email,
        account.credential.password,
        account.credential.totpSecret,
        (stepText) => {
          sendAndRecord(event.sender, 'accounts:reloginProgress', {
            id: account.id,
            email: account.email,
            step: stepText
          })
        }
      )

      if (res.success && res.tokens) {
        const now = new Date().toISOString()
        account.tokens = {
          accessToken: res.tokens.access_token,
          webOnly: res.webOnly,
          refreshToken: res.tokens.refresh_token,
          idToken: res.tokens.id_token,
          expiresIn: res.tokens.expires_in || 864000,
          lastRefresh: now
        }
        account.status = 'ok'
        account.lastError = undefined
        if (res.accountId) account.chatgptAccountId = res.accountId
        if (res.planType) account.planType = res.planType
        account.updatedAt = now

        await vault.upsert(account)
        updateTrayMenu().catch(() => {})
        return { success: true, account }
      } else {
        account.status = 'expired'
        account.lastError = res.error || 'Đăng nhập tự động thất bại'
        account.updatedAt = new Date().toISOString()
        await vault.upsert(account)
        return { success: false, error: res.error || 'Đăng nhập tự động thất bại' }
      }
    } catch (err: any) {
      account.status = 'expired'
      account.lastError = err?.message || String(err)
      account.updatedAt = new Date().toISOString()
      await vault.upsert(account)
      return { success: false, error: err?.message || String(err) }
    } finally {
      if (browserSession) {
        await BrowserPool.safeClose(browserSession.browser, browserSession.context)
      }
    }
  })

  // Đăng nhập lại hàng loạt tài khoản đã chọn hoặc hết hạn bằng credentials đã lưu
  ipcMain.handle(
    'accounts:reloginBatch',
    async (
      event,
      payload: {
        accountIds: string[]
        concurrency?: number
        headed?: boolean
      }
    ) => {
      const ids = payload.accountIds
      if (!ids || ids.length === 0) {
        return { success: false, error: 'Chưa chọn tài khoản nào' }
      }

      const credsToRun: { email: string; password: string; totpSecret?: string }[] = []
      for (const id of ids) {
        const acc = await vault.get(id)
        if (acc && acc.credential?.password) {
          credsToRun.push({
            email: acc.email,
            password: acc.credential.password,
            totpSecret: acc.credential.totpSecret
          })
        }
      }

      if (credsToRun.length === 0) {
        return {
          success: false,
          error: 'Không có tài khoản nào có lưu mật khẩu trong danh sách được chọn'
        }
      }

      await callbackServer.start()

      const results = await jobQueue.runAutoLoginBatch(
        credsToRun,
        {
          concurrency: payload.concurrency || 2,
          headed: payload.headed ?? false,
          saveCredentials: true
        },
        (progress) => {
          sendAndRecord(event.sender, 'autologin:progress', progress)
        }
      )

      updateTrayMenu().catch(() => {})
      const successCount = results.filter((r) => r.status === 'ok').length
      const failCount = results.filter((r) => r.status === 'failed').length

      return {
        success: true,
        total: credsToRun.length,
        successCount,
        failCount,
        results
      }
    }
  )

  // Parser danh sách
  ipcMain.handle('autologin:parse', async (_event, textRaw: unknown) => {
    const text = z.string().parse(textRaw)
    return parseAccountText(text)
  })

  // Auto Login Batch
  ipcMain.handle(
    'autologin:start',
    async (
      event,
      payload: {
        rawText: string
        concurrency: number
        headed: boolean
        directNineRouter: boolean
        directCockpit: boolean
        saveCredentials: boolean
        useViotp?: boolean
      }
    ) => {
      const parsed = parseAccountText(payload.rawText)
      if (parsed.valid.length === 0) {
        return { success: false, error: 'Không có tài khoản hợp lệ nào để chạy' }
      }

      await callbackServer.start()

      const results = await jobQueue.runAutoLoginBatch(
        parsed.valid,
        {
          concurrency: payload.concurrency,
          headed: payload.headed,
          directNineRouter: payload.directNineRouter,
          directCockpit: payload.directCockpit,
          saveCredentials: payload.saveCredentials,
          useViotp: payload.useViotp === true
        },
        (progress) => {
          sendAndRecord(event.sender, 'autologin:progress', progress)
        }
      )

      return { success: true, results }
    }
  )

  ipcMain.handle('autologin:cancel', async () => {
    jobQueue.cancel()
    return { success: true }
  })

  // TwoFactor Batch
  ipcMain.handle(
    'twofactor:start',
    async (
      event,
      payload: {
        rawText: string
        action: 'rotate' | 'enable' | 'disable'
        concurrency: number
        headed: boolean
        saveVault: boolean
      }
    ) => {
      const parsed = parseAccountText(payload.rawText)
      if (parsed.valid.length === 0) {
        return { success: false, error: 'Không có tài khoản hợp lệ nào' }
      }

      const items = parsed.valid.map((v) => ({
        email: v.email,
        password: v.password,
        currentTotpSecret: v.totpSecret
      }))

      const results = await jobQueue.runTwoFactorBatch(
        items,
        payload.action,
        {
          concurrency: payload.concurrency,
          headed: payload.headed,
          saveVault: payload.saveVault
        },
        (progress) => {
          sendAndRecord(event.sender, 'twofactor:progress', progress)
        }
      )

      return { success: true, results }
    }
  )

  ipcMain.handle('twofactor:cancel', async () => {
    jobQueue.cancel()
    return { success: true }
  })

  // Email Change (Cloudflare Email Routing / Worker)
  ipcMain.handle(
    'emailchange:testWorker',
    async (_event, payload: { workerUrl: string; apiKey?: string }) => {
      return testEmailWorkerConnection({
        workerUrl: payload.workerUrl,
        apiKey: payload.apiKey
      })
    }
  )

  // Gmail IMAP (đọc OTP & link mời Workspace trực tiếp từ Gmail)
  ipcMain.handle(
    'gmail:testImap',
    async (_event, payload: { email: string; appPassword: string; host?: string }) => {
      return await testGmailImapConnection({
        email: payload?.email || '',
        appPassword: payload?.appPassword || '',
        host: payload?.host || 'imap.gmail.com'
      })
    }
  )

  // ViOTP Phone Verification API
  ipcMain.handle('viotp:test', async (_event, payload: { apiKey: string }) => {
    return testViOtpConnection(payload?.apiKey || '')
  })

  // Quota Check & Codex Auto-Switch
  ipcMain.handle('quota:checkBatch', async (_event, payload?: { accountIds?: string[] }) => {
    try {
      const res = await checkAccountsQuotaBatch(payload?.accountIds)
      return { success: true, ...res }
    } catch (err: any) {
      return { success: false, checked: 0, failed: 0, accounts: [], error: err?.message || String(err) }
    }
  })

  ipcMain.handle('offer:checkBatch', async (_event, payload?: { accountIds?: string[] }) => {
    try {
      const res = await checkAccountsOfferBatch(payload?.accountIds)
      return { success: true, ...res }
    } catch (err: any) {
      return { success: false, checked: 0, failed: 0, accounts: [], error: err?.message || String(err) }
    }
  })

  ipcMain.handle('quota:autoSwitchCodex', async (event, payload?: { thresholdPercent?: number }) => {
    try {
      const settings = await settingsManager.get()
      const onlyTeamPlan = settings.autoSwitchCodexOnlyTeam !== false
      const restartCodex = settings.autoSwitchCodexRestartOnSwitch !== false
      const resumePaseo = restartCodex && settings.autoSwitchCodexResumePaseo !== false
      const ownerId = workspaceAutoRotateMonitor.getOwnerAccountId()
      const ownerAcc = ownerId ? await vault.get(ownerId) : null
      const ownerEmail = ownerAcc?.email
      const res = await autoSwitchCodexBestQuota(payload?.thresholdPercent ?? 95, {
        onlyTeamPlan,
        restartCodex,
        resumePaseo,
        ...(ownerEmail
          ? { deprioritizeEmails: new Set([ownerEmail]), preferNonDeprioritized: true }
          : {})
      })
      if (
        res.fromExhausted &&
        res.fromEmail &&
        (!ownerEmail || res.fromEmail.toLowerCase() !== ownerEmail.toLowerCase())
      ) {
        workspaceAutoRotateMonitor.triggerNow([res.fromEmail])
      }
      if (res.switched && res.toEmail) {
        updateTrayMenu().catch(() => {})
        sendAndRecord(event.sender, 'codex:switched', {
          email: res.toEmail,
          message: res.message
        })
      } else if (!res.success && res.message) {
        sendAndRecord(event.sender, 'codex:log', {
          time: new Date().toISOString(),
          level: 'error',
          email: res.fromEmail || undefined,
          message: res.message
        })
      }
      return res
    } catch (err: any) {
      return { success: false, switched: false, message: err?.message || String(err) }
    }
  })

  ipcMain.handle('quota:autoSwitchStatus', async () => {
    return await codexAutoSwitchMonitor.getStatus()
  })

  ipcMain.handle('quota:resetCredit', async (_event, payload: { accountId: string }) => {
    try {
      return await redeemAccountResetCredit(payload.accountId)
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) }
    }
  })

  // Workspace / Team Seat Manager
  ipcMain.handle('workspace:discover', async (_event, payload: { ownerAccountId: string }) => {
    try {
      const owner = await vault.get(payload.ownerAccountId)
      if (!owner?.tokens?.accessToken) {
        return { success: false, workspaces: [], error: 'Tài khoản chưa có access token' }
      }
      const workspaces = await discoverWorkspaces(owner.tokens.accessToken)
      return { success: true, workspaces }
    } catch (err: any) {
      return { success: false, workspaces: [], error: err?.message || String(err) }
    }
  })

  ipcMain.handle(
    'workspace:overview',
    async (_event, payload: { ownerAccountId: string; workspaceAccountId?: string }) => {
      try {
        const owner = await vault.get(payload.ownerAccountId)
        if (!owner?.tokens?.accessToken) {
          return { success: false, error: 'Tài khoản Owner chưa có access token' }
        }
        const wsId = payload.workspaceAccountId?.trim() || (await resolveWorkspaceAccountId(owner))
        const overview = await getWorkspaceOverview(owner.tokens.accessToken, wsId)
        return { success: true, overview }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle(
    'workspace:invite',
    async (
      _event,
      payload: {
        ownerAccountId: string
        workspaceAccountId: string
        emails: string[]
        role?: string
        seatType?: string
      }
    ) => {
      try {
        const owner = await vault.get(payload.ownerAccountId)
        if (!owner?.tokens?.accessToken) {
          return { success: false, error: 'Tài khoản Owner chưa có access token' }
        }
        await inviteWorkspaceMembers(
          owner.tokens.accessToken,
          payload.workspaceAccountId,
          payload.emails,
          payload.role || 'standard-user',
          payload.seatType
        )
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle(
    'workspace:revokeInvite',
    async (
      _event,
      payload: { ownerAccountId: string; workspaceAccountId: string; emailAddress: string }
    ) => {
      try {
        const owner = await vault.get(payload.ownerAccountId)
        if (!owner?.tokens?.accessToken) {
          return { success: false, error: 'Tài khoản Owner chưa có access token' }
        }
        await revokeWorkspaceInvite(
          owner.tokens.accessToken,
          payload.workspaceAccountId,
          payload.emailAddress
        )
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle(
    'workspace:removeMember',
    async (
      _event,
      payload: { ownerAccountId: string; workspaceAccountId: string; userId: string }
    ) => {
      try {
        const owner = await vault.get(payload.ownerAccountId)
        if (!owner?.tokens?.accessToken) {
          return { success: false, error: 'Tài khoản Owner chưa có access token' }
        }
        await removeWorkspaceMember(
          owner.tokens.accessToken,
          payload.workspaceAccountId,
          payload.userId
        )
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle(
    'workspace:updateSeat',
    async (
      _event,
      payload: { ownerAccountId: string; workspaceAccountId: string; userId: string; seatType: string }
    ) => {
      try {
        const owner = await vault.get(payload.ownerAccountId)
        if (!owner?.tokens?.accessToken) {
          return { success: false, error: 'Tài khoản Owner chưa có access token' }
        }
        await updateWorkspaceMemberSeat(
          owner.tokens.accessToken,
          payload.workspaceAccountId,
          payload.userId,
          payload.seatType
        )
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle(
    'workspace:autoJoin',
    async (event, payload: { accountId: string; headed?: boolean }) => {
      const account = await vault.get(payload.accountId)
      if (!account || !account.credential?.password) {
        return {
          success: false,
          error: 'Tài khoản chưa lưu mật khẩu trong Vault để chạy Auto-Join.'
        }
      }
      const settings = await settingsManager.get()
      const channel = settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
      let session: any
      try {
        session = await BrowserPool.createSession({
          headless: !payload.headed,
          channel
        })
        const res = await runWorkspaceJoinFlow(
          session.page,
          account.email,
          account.credential.password,
          account.credential.totpSecret,
          (step) => {
            sendAndRecord(event.sender, 'workspace:progress', {
              time: new Date().toISOString(),
              message: step,
              level: 'info',
              email: account.email
            })
          }
        )
        return res
      } catch (err: any) {
        return { success: false, email: account.email, error: err?.message || String(err) }
      } finally {
        if (session) {
          await BrowserPool.safeClose(session.browser, session.context)
        }
        await BrowserPool.closeSharedBrowser().catch(() => {})
      }
    }
  )

  ipcMain.handle('workspace:autoRotateOnce', async (_event, payload: any) => {
    return await runWorkspaceAutoRotateOnce(payload)
  })

  ipcMain.handle('workspace:cancelRotate', async () => {
    cancelWorkspaceAutoRotate()
    return { success: true }
  })

  ipcMain.handle('workspace:monitorStart', async (_event, payload: any) => {
    return workspaceAutoRotateMonitor.start(payload)
  })

  ipcMain.handle('workspace:monitorStop', async () => {
    return workspaceAutoRotateMonitor.stop()
  })

  ipcMain.handle('workspace:monitorStatus', async () => {
    return workspaceAutoRotateMonitor.getStatus()
  })

  ipcMain.handle(
    'emailchange:start',
    async (
      event,
      payload: {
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
      }
    ) => {
      if (!payload.items || payload.items.length === 0) {
        return { success: false, error: 'Chưa có danh sách tài khoản cần đổi Email' }
      }

      if (payload.reloginAfterChange) {
        await callbackServer.start()
      }

      const results = await jobQueue.runEmailChangeBatch(
        payload.items,
        {
          concurrency: payload.concurrency,
          headed: payload.headed,
          saveVault: payload.saveVault,
          reloginAfterChange: payload.reloginAfterChange,
          workerUrl: payload.workerUrl,
          workerApiKey: payload.workerApiKey
        },
        (progress) => {
          sendAndRecord(event.sender, 'emailchange:progress', progress)
        }
      )

      updateTrayMenu().catch(() => {})
      return { success: true, results }
    }
  )

  ipcMain.handle('emailchange:cancel', async () => {
    jobQueue.cancel()
    return { success: true }
  })

  // Converter
  ipcMain.handle('converter:convert', async (_event, payload: { rawJson: string; format: TargetFormat }) => {
    return convertSessionJson(payload.rawJson, payload.format)
  })

  // Direct Push Integrations
  ipcMain.handle('integrations:detectLocal', async () => {
    const settings = await settingsManager.get()
    const [nineRouter, cliProxyApi] = await Promise.all([
      detectNineRouter(settings.nineRouterPort),
      Promise.resolve(detectCliProxyApi(settings.cliProxyAuthDir))
    ])
    return { nineRouter, cliProxyApi }
  })

  ipcMain.handle('integrations:pushNineRouter', async (_event, payload: { accountIds?: string[] }) => {
    try {
      const all = await vault.list()
      const selected = payload.accountIds?.length
        ? all.filter((a) => payload.accountIds!.includes(a.id))
        : all
      const eligible = selected.filter((a) => a.tokens?.accessToken && !a.tokens.webOnly)
      if (eligible.length === 0) {
        return { success: false, error: 'Không có tài khoản nào có Access Token hợp lệ' }
      }

      const settings = await settingsManager.get()
      let inserted = 0
      let replaced = 0
      let lastPort: number | undefined
      const errors: string[] = []

      for (const a of eligible) {
        const conn = buildNineRouterConnection(
          a.tokens!.accessToken,
          a.tokens!.refreshToken,
          a.tokens!.idToken,
          a.tokens!.expiresIn || 864000,
          {
            email: a.email,
            accountId: a.chatgptAccountId,
            planType: a.planType
          }
        )
        const res = await importTo9Router(conn, settings.nineRouterPort)
        if (res.port) lastPort = res.port
        if (res.success) {
          inserted += res.inserted || 0
          replaced += res.replaced || 0
        } else if (res.error) {
          errors.push(`${a.email}: ${res.error}`)
        }
      }

      if (inserted + replaced === 0 && errors.length > 0) {
        return { success: false, port: lastPort, error: errors[0] }
      }

      return { success: true, count: eligible.length, inserted, replaced, port: lastPort }
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) }
    }
  })

  ipcMain.handle(
    'integrations:pushCliProxyApi',
    async (_event, payload: { accountIds?: string[]; targetDir?: string }) => {
      try {
        const all = await vault.list()
        const selected = payload?.accountIds?.length
          ? all.filter((a) => payload.accountIds!.includes(a.id))
          : all
        const settings = await settingsManager.get()
        const targetDir = (payload?.targetDir || settings.cliProxyAuthDir || '').trim()
        if (!targetDir) {
          return {
            success: false,
            error: 'Chưa cấu hình thư mục auth-dir của CLIProxyAPI trong Cài đặt.'
          }
        }
        return pushAccountsToCliProxyApi(selected, targetDir, {
          createDirIfMissing: true,
          deduplicateByEmail: true
        })
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle('integrations:pushCockpit', async (_event, payload: { accountIds?: string[] }) => {
    try {
      const all = await vault.list()
      const selected = payload.accountIds?.length
        ? all.filter((a) => payload.accountIds!.includes(a.id))
        : all
      const eligible = selected.filter((a) => a.tokens?.accessToken && !a.tokens.webOnly)
      if (eligible.length === 0) {
        return { success: false, error: 'Không có tài khoản nào có Access Token hợp lệ' }
      }

      const items = eligible.map((a) =>
        buildCockpitTokenItem(
          a.tokens!.accessToken,
          a.tokens!.refreshToken,
          a.tokens!.idToken,
          a.planType,
          a.chatgptAccountId,
          a.email
        )
      )

      return await importToCockpit(items)
    } catch (err: any) {
      return { success: false, error: err?.message || String(err) }
    }
  })

  // Export
  ipcMain.handle(
    'export:exportAccounts',
    async (
      _event,
      payload: { accountIds?: string[]; format: TargetFormat | 'csv' | 'twoFactor'; targetDir?: string }
    ) => {
      try {
        const all = await vault.list()
        const selected = payload.accountIds?.length
          ? all.filter((a) => payload.accountIds!.includes(a.id))
          : all

        if (selected.length === 0) {
          return { success: false, error: 'Không có tài khoản nào được chọn' }
        }

        const files = exportAccounts(selected, payload.format)
        const targetDir = payload.targetDir || path.join(process.cwd(), 'out')

        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true })
        }

        for (const file of files) {
          const filePath = path.join(targetDir, file.name)
          fs.writeFileSync(filePath, file.content, 'utf-8')
        }

        return { success: true, filesCount: files.length, targetDir }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  // System & Shell
  ipcMain.handle('app:openExternal', async (_event, urlRaw: unknown) => {
    const url = z.string().parse(urlRaw).trim()
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { success: false, error: 'URL không hợp lệ' }
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { success: false, error: 'Chỉ cho phép mở liên kết http/https' }
    }
    await shell.openExternal(parsed.toString())
    return { success: true }
  })

  ipcMain.handle('app:openPath', async (_event, pathRaw: unknown) => {
    const p = z.string().parse(pathRaw)
    await shell.openPath(p)
    return { success: true }
  })

  ipcMain.handle('app:getUserDataPath', () => {
    return app.getPath('userData')
  })

  // Settings
  ipcMain.handle('settings:get', async () => {
    return await settingsManager.get()
  })

  ipcMain.handle('settings:save', async (_event, newSettings: unknown) => {
    const updated = await settingsManager.save(newSettings as any)
    await tokenRefresher.reconfigure().catch(() => {})
    await codexAutoSwitchMonitor.reconfigure().catch(() => {})
    return { success: true, settings: updated }
  })

  // Auto-Switch Codex CLI chạy ngầm
  codexAutoSwitchMonitor.setEventBroadcaster((channel, data) => {
    recordActivityEvent(channel, data)
    if (channel === 'codex:switched') {
      updateTrayMenu().catch(() => {})
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }
  })

  // Auto-Heal / Background Token Refresher
  tokenRefresher.setEventBroadcaster((channel, data) => {
    recordActivityEvent(channel, data)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, data)
      }
    }
  })

  ipcMain.handle('tokenRefresher:status', async () => {
    return await tokenRefresher.getStatus()
  })

  ipcMain.handle('tokenRefresher:runNow', async (_event, payload?: { ignoreCooldown?: boolean }) => {
    if (tokenRefresher.isChecking()) {
      return { success: false, error: 'Đang có phiên quét Auto-Heal khác đang chạy.' }
    }
    void tokenRefresher
      .checkAndRefreshExpiring({
        force: true,
        ignoreCooldown: Boolean(payload?.ignoreCooldown)
      })
      .catch((err) => {
        console.error('[TokenRefresher] Manual run error:', err)
      })
    return { success: true, async: true }
  })

  ipcMain.handle('tokenRefresher:cancel', async () => {
    await settingsManager.save({ enableAutoRefresh: false })
    tokenRefresher.cancel()
    return { success: true }
  })

  // Persistent Activity Logs
  ipcMain.handle('logs:list', async (_event, payload?: { limit?: number; category?: string }) => {
    return activityLogStore.list(payload)
  })

  ipcMain.handle('logs:clear', async () => {
    activityLogStore.clear()
    return { success: true }
  })

  // Native Dialogs
  ipcMain.handle('dialog:selectDirectory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) {
      return null
    }
    return result.filePaths[0]
  })

  // Import JSON & Sessions
  ipcMain.handle('import:parseJson', async (_event, payload: { rawJson: string }) => {
    try {
      const parsed = JSON.parse(payload.rawJson)
      const records = collectSessionRecords(parsed)
      return { success: true, records, count: records.length }
    } catch (err: any) {
      return { success: false, records: [], count: 0, error: err?.message || String(err) }
    }
  })

  ipcMain.handle(
    'import:commit',
    async (
      _event,
      payload: {
        records: Array<{
          email: string
          accessToken?: string
          refreshToken?: string
          idToken?: string
          accountId?: string
          planType?: string
          password?: string
          totpSecret?: string
          webOnly?: boolean
        }>
      }
    ) => {
      try {
        let imported = 0
        const now = new Date().toISOString()

        for (const item of payload.records) {
          if (!item.email) continue
          const existing = await vault.getByEmail(item.email)

          const acc: Account = {
            id: existing?.id || crypto.randomUUID(),
            email: item.email.toLowerCase(),
            credential: {
              password: item.password || existing?.credential?.password,
              totpSecret: item.totpSecret || existing?.credential?.totpSecret,
              recoveryCodes: existing?.credential?.recoveryCodes
            },
            tokens: item.accessToken
              ? {
                  accessToken: item.accessToken,
                  webOnly: item.webOnly === true && !item.refreshToken ? true : undefined,
                  refreshToken: item.refreshToken || existing?.tokens?.refreshToken,
                  idToken: item.idToken || existing?.tokens?.idToken,
                  expiresIn: 864000,
                  lastRefresh: now
                }
              : existing?.tokens,
            chatgptAccountId: item.accountId || existing?.chatgptAccountId,
            planType: item.planType || existing?.planType || 'free',
            twoFactorStatus: item.totpSecret ? 'enabled' : existing?.twoFactorStatus || 'unknown',
            status: 'ok',
            tags: existing?.tags || ['imported'],
            createdAt: existing?.createdAt || now,
            updatedAt: now
          }

          await vault.upsert(acc)
          imported++
        }

        updateTrayMenu().catch(() => {})
        return { success: true, imported }
      } catch (err: any) {
        return { success: false, error: err?.message || String(err), imported: 0 }
      }
    }
  )
}
