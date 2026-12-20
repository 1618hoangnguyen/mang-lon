import crypto from 'crypto'
import { ParsedCredential } from '../parsers/inputParser'
import { BrowserPool, LaunchOptions } from '../automation/browserPool'
import { runLoginFlow, LoginResult } from '../automation/loginFlow'
import { runTwoFactorFlow, TwoFactorResult } from '../automation/twoFactorFlow'
import {
  runEmailChangeJob,
  EmailChangeAccountInput,
  EmailChangeResult
} from '../automation/emailChangeFlow'
import { vault } from '../store/vault'
import { settingsManager } from '../store/settings'
import { Account } from '../store/models'
import { buildNineRouterConnection, importTo9Router } from '../integrations/nineRouter'
import { buildCockpitTokenItem, importToCockpit, CockpitTokenItem } from '../integrations/cockpit'

export interface JobProgress {
  id: string
  email: string
  step: string
  status: 'pending' | 'running' | 'ok' | 'failed' | 'cancelled'
  error?: string
  result?: any
}

export class JobQueue {
  private isCancelled = false
  private isPaused = false

  public cancel(): void {
    this.isCancelled = true
  }

  public pause(): void {
    this.isPaused = true
  }

  public resume(): void {
    this.isPaused = false
  }

  public async runAutoLoginBatch(
    credentials: ParsedCredential[],
    options: {
      concurrency?: number
      headed?: boolean
      directNineRouter?: boolean
      directCockpit?: boolean
      saveCredentials?: boolean
      useViotp?: boolean
    },
    onProgress: (progress: JobProgress) => void
  ): Promise<JobProgress[]> {
    this.isCancelled = false
    this.isPaused = false

    const concurrency = Math.max(1, Math.min(5, options.concurrency || 1))
    const settings = await settingsManager.get()
    const channel = settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
    const results: JobProgress[] = []
    const cockpitSuccessfulItems: CockpitTokenItem[] = []
    let currentIndex = 0

    const executeJob = async (cred: ParsedCredential, index: number) => {
      const jobId = `login-${index}-${Date.now()}`
      const progress: JobProgress = {
        id: jobId,
        email: cred.email,
        step: 'Đang xếp hàng...',
        status: 'pending'
      }
      onProgress(progress)

      if (this.isCancelled) {
        progress.status = 'cancelled'
        progress.step = 'Đã huỷ'
        onProgress(progress)
        return progress
      }

      while (this.isPaused && !this.isCancelled) {
        progress.step = 'Tạm dừng...'
        onProgress(progress)
        await new Promise((r) => setTimeout(r, 500))
      }

      progress.status = 'running'
      progress.step = 'Khởi động phiên đăng nhập...'
      onProgress(progress)

      let browserSession: any
      try {
        browserSession = await BrowserPool.createSession({
          headless: !options.headed,
          channel
        })

        let res: LoginResult = await runLoginFlow(
          browserSession.page,
          cred.email,
          cred.password,
          cred.totpSecret,
          (stepText) => {
            progress.step = stepText
            onProgress({ ...progress })
          },
          { useViotp: options.useViotp }
        )

        // Tự động thử lại 1 lần nếu gặp lỗi tạm thời (timeout / invalid_state / mạng)
        if (!res.success && res.retryable && !this.isCancelled) {
          console.warn(`[AutoLogin] Retry 1/1 for ${cred.email} after retryable error: ${res.error}`)
          progress.step = `Thử lại lần 2 do lỗi tạm thời (${res.error})...`
          onProgress({ ...progress })
          await BrowserPool.safeClose(browserSession.browser, browserSession.context)
          browserSession = null
          await new Promise((r) => setTimeout(r, 2000))
          if (!this.isCancelled) {
            browserSession = await BrowserPool.createSession({
              headless: !options.headed,
              channel
            })
            res = await runLoginFlow(
              browserSession.page,
              cred.email,
              cred.password,
              cred.totpSecret,
              (stepText) => {
                progress.step = `[Thử lại] ${stepText}`
                onProgress({ ...progress })
              },
              { useViotp: options.useViotp }
            )
          }
        }

        if (res.success && res.tokens) {
          progress.status = 'ok'
          progress.step = res.webOnly
            ? 'Chỉ lưu được session web (dính phone verify), không dùng cho Codex/proxy'
            : 'Đăng nhập hoàn tất!'
          progress.result = res

          // Lưu vào Vault
          const now = new Date().toISOString()
          const existing = await vault.getByEmail(res.email || cred.email)
          const account: Account = {
            id: existing?.id || crypto.randomUUID(),
            email: res.email || cred.email,
            credential: options.saveCredentials
              ? { password: cred.password, totpSecret: cred.totpSecret }
              : existing?.credential,
            tokens: {
              webOnly: res.webOnly,
              accessToken: res.tokens.access_token,
              refreshToken: res.tokens.refresh_token,
              idToken: res.tokens.id_token,
              expiresIn: res.tokens.expires_in || 864000,
              lastRefresh: now
            },
            chatgptAccountId: res.accountId,
            planType: res.planType || 'free',
            twoFactorStatus: cred.totpSecret ? 'enabled' : 'unknown',
            status: 'ok',
            tags: ['auto_login'],
            createdAt: now,
            updatedAt: now
          }
          await vault.upsert(account)

          // Đẩy trực tiếp vào 9router nếu bật
          if (options.directNineRouter && !res.webOnly && res.tokens.access_token) {
            const conn = buildNineRouterConnection(
              res.tokens.access_token,
              res.tokens.refresh_token,
              res.tokens.id_token,
              account.tokens?.expiresIn || 864000,
              {
                email: account.email,
                accountId: account.chatgptAccountId,
                planType: account.planType
              }
            )
            await importTo9Router(conn, settings.nineRouterPort)
          }

          // Chuẩn bị đẩy vào Cockpit Tools nếu bật
          if (options.directCockpit && !res.webOnly && res.tokens.access_token) {
            const item = buildCockpitTokenItem(
              res.tokens.access_token,
              res.tokens.refresh_token,
              res.tokens.id_token,
              res.planType,
              res.accountId,
              res.email || cred.email
            )
            cockpitSuccessfulItems.push(item)
          }
        } else {
          progress.status = 'failed'
          progress.step = res.error || 'Đăng nhập thất bại'
          progress.error = res.error
          console.error(`[AutoLogin] FAILED ${cred.email}: ${progress.error}`)
        }
      } catch (err: any) {
        progress.status = 'failed'
        progress.step = err?.message || String(err)
        progress.error = err?.message || String(err)
        console.error(`[AutoLogin] EXCEPTION ${cred.email}: ${progress.error}`)
      } finally {
        if (browserSession) {
          await BrowserPool.safeClose(browserSession.browser, browserSession.context)
        }
        onProgress({ ...progress })
      }

      return progress
    }

    try {
      // Chạy concurrency theo pool
      const activeWorkers: Promise<void>[] = []

      const runNext = async (): Promise<void> => {
        while (currentIndex < credentials.length && !this.isCancelled) {
          const index = currentIndex++
          const cred = credentials[index]
          const res = await executeJob(cred, index)
          results.push(res)
          // Khoảng nghỉ nhẹ giữa 2 tài khoản để tránh bị OpenAI WAF kích hoạt rate-limit
          if (currentIndex < credentials.length && !this.isCancelled) {
            await new Promise((r) => setTimeout(r, 1200))
          }
        }
      }

      for (let i = 0; i < concurrency; i++) {
        activeWorkers.push(runNext())
      }

      await Promise.all(activeWorkers)

      // Nếu bật đẩy Cockpit Tools và có tài khoản thành công:
      if (options.directCockpit && cockpitSuccessfulItems.length > 0) {
        await importToCockpit(cockpitSuccessfulItems)
      }

      return results
    } finally {
      // Đóng Shared Browser khi toàn bộ batch hoàn tất để giải phóng RAM
      await BrowserPool.closeSharedBrowser().catch(() => {})
    }
  }

  public async runTwoFactorBatch(
    items: { email: string; password: string; currentTotpSecret?: string }[],
    action: 'rotate' | 'enable' | 'disable',
    options: {
      concurrency?: number
      headed?: boolean
      saveVault?: boolean
    },
    onProgress: (progress: JobProgress) => void
  ): Promise<JobProgress[]> {
    this.isCancelled = false
    this.isPaused = false

    const concurrency = Math.max(1, Math.min(5, options.concurrency || 1))
    const settings = await settingsManager.get()
    const channel = settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
    const results: JobProgress[] = []
    let currentIndex = 0

    const executeJob = async (item: typeof items[0], index: number) => {
      const jobId = `2fa-${index}-${Date.now()}`
      const progress: JobProgress = {
        id: jobId,
        email: item.email,
        step: 'Đang xếp hàng...',
        status: 'pending'
      }
      onProgress(progress)

      if (this.isCancelled) {
        progress.status = 'cancelled'
        progress.step = 'Đã huỷ'
        onProgress(progress)
        return progress
      }

      while (this.isPaused && !this.isCancelled) {
        progress.step = 'Tạm dừng...'
        onProgress(progress)
        await new Promise((r) => setTimeout(r, 500))
      }

      progress.status = 'running'
      progress.step = 'Khởi động trình duyệt...'
      onProgress(progress)

      let browserSession: any
      try {
        browserSession = await BrowserPool.createSession({
          headless: !options.headed,
          channel
        })

        const res: TwoFactorResult = await runTwoFactorFlow(
          browserSession.page,
          item.email,
          item.password,
          item.currentTotpSecret,
          action,
          (stepText) => {
            progress.step = stepText
            onProgress(progress)
          }
        )

        if (res.success) {
          progress.status = 'ok'
          progress.step =
            action === 'rotate'
              ? 'Đã đổi 2FA mới thành công!'
              : action === 'enable'
              ? 'Đã bật 2FA thành công!'
              : 'Đã tắt 2FA thành công!'
          progress.result = res

          // Cập nhật vào Vault nếu bật
          if (options.saveVault) {
            const existing = await vault.getByEmail(item.email)
            const now = new Date().toISOString()
            if (existing) {
              existing.credential = {
                ...existing.credential,
                password: item.password,
                totpSecret: res.newTotpSecret || (action === 'disable' ? undefined : existing.credential?.totpSecret),
                recoveryCodes: res.recoveryCodes || existing.credential?.recoveryCodes
              }
              existing.twoFactorStatus = action === 'disable' ? 'disabled' : 'enabled'
              existing.last2FaRotatedAt = now
              existing.updatedAt = now
              await vault.upsert(existing)
            } else {
              await vault.upsert({
                id: `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                email: item.email,
                credential: {
                  password: item.password,
                  totpSecret: res.newTotpSecret,
                  recoveryCodes: res.recoveryCodes
                },
                twoFactorStatus: action === 'disable' ? 'disabled' : 'enabled',
                last2FaRotatedAt: now,
                status: 'ok',
                tags: [],
                createdAt: now,
                updatedAt: now
              })
            }
          }
        } else {
          progress.status = 'failed'
          progress.step = res.error || 'Thao tác 2FA thất bại'
          progress.error = res.error
        }
      } catch (err: any) {
        progress.status = 'failed'
        progress.step = err?.message || String(err)
        progress.error = err?.message || String(err)
      } finally {
        if (browserSession) {
          await BrowserPool.safeClose(browserSession.browser, browserSession.context)
        }
        onProgress(progress)
      }

      return progress
    }

    try {
      const activeWorkers: Promise<void>[] = []
      const runNext = async (): Promise<void> => {
        while (currentIndex < items.length && !this.isCancelled) {
          const index = currentIndex++
          const item = items[index]
          const res = await executeJob(item, index)
          results.push(res)
          if (currentIndex < items.length && !this.isCancelled) {
            await new Promise((r) => setTimeout(r, 1200))
          }
        }
      }

      for (let i = 0; i < concurrency; i++) {
        activeWorkers.push(runNext())
      }

      await Promise.all(activeWorkers)
      return results
    } finally {
      await BrowserPool.closeSharedBrowser().catch(() => {})
    }
  }

  public async runEmailChangeBatch(
    items: EmailChangeAccountInput[],
    options: {
      concurrency?: number
      headed?: boolean
      saveVault?: boolean
      reloginAfterChange?: boolean
      workerUrl?: string
      workerApiKey?: string
    },
    onProgress: (progress: JobProgress) => void
  ): Promise<JobProgress[]> {
    this.isCancelled = false
    this.isPaused = false

    const concurrency = Math.max(1, Math.min(5, options.concurrency || 1))
    const settings = await settingsManager.get()
    const channel = settings.browserChannel === 'msedge' ? 'msedge' : 'chrome'
    const workerUrl = options.workerUrl ?? settings.emailWorkerUrl ?? ''
    const workerApiKey = options.workerApiKey ?? settings.emailWorkerApiKey ?? ''
    const results: JobProgress[] = []
    let currentIndex = 0
    let reloginMutex = Promise.resolve()
    const batchTs = Date.now()

    const initialProgressList: JobProgress[] = items.map((item, index) => ({
      id: `email-${index}-${batchTs}`,
      email: item.oldEmail,
      step: 'Đang xếp hàng...',
      status: 'pending',
      result: { oldEmail: item.oldEmail, newEmail: item.newEmail }
    }))

    for (const p of initialProgressList) {
      onProgress({ ...p })
    }

    const executeJob = async (item: EmailChangeAccountInput, index: number) => {
      const progress: JobProgress = initialProgressList[index]
      onProgress({ ...progress })

      if (this.isCancelled) {
        progress.status = 'cancelled'
        progress.step = 'Đã huỷ'
        onProgress({ ...progress })
        return progress
      }

      while (this.isPaused && !this.isCancelled) {
        progress.step = 'Tạm dừng...'
        onProgress({ ...progress })
        await new Promise((r) => setTimeout(r, 500))
      }

      progress.status = 'running'
      progress.step = 'Khởi động trình duyệt...'
      onProgress({ ...progress })

      let browserSession: any
      try {
        browserSession = await BrowserPool.createSession({
          headless: !options.headed,
          channel
        })

        const res: EmailChangeResult = await runEmailChangeJob(
          browserSession.page,
          item,
          {
            workerUrl,
            workerApiKey,
            isCancelled: () => this.isCancelled
          },
          (stepText) => {
            progress.step = stepText
            onProgress({ ...progress })
          }
        )

        await BrowserPool.safeClose(browserSession.browser, browserSession.context)
        browserSession = null

        if (!res.success) {
          progress.status = 'failed'
          progress.step = res.error || 'Đổi email thất bại'
          progress.error = res.error
          console.error(`[EmailChange] FAILED ${item.oldEmail} -> ${item.newEmail}: ${progress.error}`)
          onProgress({ ...progress })
          return progress
        }

        // Cập nhật địa chỉ email mới vào Vault trước
        if (options.saveVault !== false) {
          const existing = await vault.getByEmail(item.oldEmail)
          await vault.replaceEmail(item.oldEmail, item.newEmail, {
            credential: {
              ...existing?.credential,
              password: item.password || existing?.credential?.password,
              totpSecret: item.totpSecret || existing?.credential?.totpSecret
            },
            twoFactorStatus:
              item.totpSecret || existing?.credential?.totpSecret
                ? 'enabled'
                : existing?.twoFactorStatus || 'unknown',
            status: options.reloginAfterChange ? 'expired' : existing?.status || 'ok',
            tokens: options.reloginAfterChange ? undefined : existing?.tokens
          })
        }

        // Nếu bật tự động đăng nhập lại để lấy OAuth Token mới:
        if (options.reloginAfterChange && item.password) {
          progress.step = `Đổi email xong! Đang đăng nhập lại (${item.newEmail}) để lấy OAuth Token mới...`
          onProgress({ ...progress })

          let reloginOk = false
          let reloginErr = ''
          let reloginWebOnly = false

          await (reloginMutex = reloginMutex.then(async () => {
            if (this.isCancelled) return
            let loginSession: any
            try {
              loginSession = await BrowserPool.createSession({
                headless: !options.headed,
                channel
              })
              const loginRes = await runLoginFlow(
                loginSession.page,
                item.newEmail,
                item.password!,
                item.totpSecret,
                (s) => {
                  progress.step = `[Lấy Token mới] ${s}`
                  onProgress({ ...progress })
                }
              )

              if (loginRes.success && loginRes.tokens) {
                reloginOk = true
                reloginWebOnly = Boolean(loginRes.webOnly)
                const now = new Date().toISOString()
                const accInVault = await vault.getByEmail(item.newEmail)
                await vault.replaceEmail(item.newEmail, item.newEmail, {
                  credential: {
                    ...accInVault?.credential,
                    password: item.password,
                    totpSecret: item.totpSecret || accInVault?.credential?.totpSecret
                  },
                  tokens: {
                    webOnly: loginRes.webOnly,
                    accessToken: loginRes.tokens.access_token,
                    refreshToken: loginRes.tokens.refresh_token,
                    idToken: loginRes.tokens.id_token,
                    expiresIn: loginRes.tokens.expires_in || 864000,
                    lastRefresh: now
                  },
                  chatgptAccountId: loginRes.accountId || accInVault?.chatgptAccountId,
                  planType: loginRes.planType || accInVault?.planType || 'free',
                  twoFactorStatus:
                    item.totpSecret || accInVault?.credential?.totpSecret ? 'enabled' : 'unknown',
                  status: 'ok'
                })
              } else {
                reloginErr = loginRes.error || 'Không lấy được OAuth Token mới'
              }
            } catch (e: any) {
              reloginErr = e?.message || String(e)
            } finally {
              if (loginSession) {
                await BrowserPool.safeClose(loginSession.browser, loginSession.context)
              }
            }
          }))

          progress.status = 'ok'
          progress.step = reloginWebOnly
            ? `Đã đổi sang ${item.newEmail}, chỉ lưu được session web (dính phone verify)`
            : reloginOk
            ? `Hoàn tất! Đã đổi sang ${item.newEmail} & nạp OAuth Token mới vào Vault`
            : `Đã đổi sang ${item.newEmail} (Lưu ý lấy token lại: ${reloginErr})`
          progress.result = {
            ...res,
            reloginOk,
            reloginErr
          }
        } else {
          progress.status = 'ok'
          progress.step = `Đã đổi sang ${item.newEmail} thành công!`
          progress.result = res
        }
      } catch (err: any) {
        progress.status = 'failed'
        progress.step = err?.message || String(err)
        progress.error = err?.message || String(err)
      } finally {
        if (browserSession) {
          await BrowserPool.safeClose(browserSession.browser, browserSession.context)
        }
        onProgress(progress)
      }

      return progress
    }

    try {
      const activeWorkers: Promise<void>[] = []
      const runNext = async (): Promise<void> => {
        while (currentIndex < items.length && !this.isCancelled) {
          const index = currentIndex++
          const item = items[index]
          const res = await executeJob(item, index)
          results.push(res)
          if (currentIndex < items.length && !this.isCancelled) {
            await new Promise((r) => setTimeout(r, 1200))
          }
        }
      }

      for (let i = 0; i < concurrency; i++) {
        activeWorkers.push(runNext())
      }

      await Promise.all(activeWorkers)
      return results
    } finally {
      await BrowserPool.closeSharedBrowser().catch(() => {})
    }
  }
}

export const jobQueue = new JobQueue()
