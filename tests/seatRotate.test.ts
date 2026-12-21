import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const world = vi.hoisted(() => ({
  accounts: [] as any[],
  members: [] as any[],
  invites: [] as any[],
  quota: {} as Record<string, any>,
  inviteError: '',
  joinError: '',
  joinSeatFilled: false,
  autoAdd: false,
  seats: 2 as number | undefined,
  seatsOnHold: 0,
  kickError: '',
  kickRemoves: true,
  listFailsAfterKick: false,
  listError: '',
  mail: {} as { link?: string; error?: string; fatal?: boolean },
  mailAfterArgs: [] as number[],
  revokeError: '',
  joinLinks: [] as string[],
  loginError: '',
  loginCalls: [] as string[],
  refreshError: '',
  refreshCalls: [] as string[],
  kicked: [] as string[],
  invited: [] as string[],
  revoked: [] as string[],
  alerts: [] as string[],
  settings: {} as Record<string, any>
}))

vi.mock('../src/main/store/settings', () => ({
  getAppDataDir: () => process.env.CODEX_DATA_DIR as string,
  settingsManager: { get: async () => world.settings }
}))

vi.mock('../src/main/store/vault', () => ({
  vault: {
    get: async (id: string) => world.accounts.find((a) => a.id === id),
    list: async () => world.accounts,
    upsert: async () => {}
  }
}))
vi.mock('../src/main/services/workspaceClient', () => ({
  resolveWorkspaceAccountId: async () => 'ws',
  getWorkspaceOverview: async () => {
    if (world.listError) throw new Error(world.listError)
    const seatsInUse = world.members.length + world.invites.length
    return {
      members: [...world.members],
      invites: [...world.invites],
      seatsEntitled: world.seats,
      seatsOnHold: world.seatsOnHold > 0 ? world.seatsOnHold : undefined,
      seatsInUse,
      seatsAvailable:
        world.seats !== undefined ? Math.max(0, world.seats - seatsInUse) : undefined
    }
  },
  removeWorkspaceMember: async (_t: string, _w: string, id: string) => {
    world.kicked.push(world.members.find((m) => m.id === id).email)
    if (world.kickRemoves) world.members = world.members.filter((m) => m.id !== id)
    if (world.listFailsAfterKick) world.listError = 'timeout'
    if (world.kickError) throw new Error(world.kickError)
  },
  inviteWorkspaceMembers: async (_t: string, _w: string, emails: string[]) => {
    if (world.inviteError) throw new Error(world.inviteError)
    world.invited.push(emails[0])
    if (world.autoAdd) world.members.push({ id: `m-${emails[0]}`, email: emails[0], role: 'standard-user' })
    else world.invites.push({ emailAddress: emails[0] })
  },
  revokeWorkspaceInvite: async (_t: string, _w: string, email: string) => {
    world.revoked.push(email)
    if (world.revokeError) throw new Error(world.revokeError)
    world.invites = world.invites.filter((i) => i.emailAddress !== email)
  }
}))
vi.mock('../src/main/services/quotaClient', async (original) => ({
  ...(await original<any>()),
  fetchAccountQuota: async (token: string) => world.quota[token] ?? usage(10)
}))
vi.mock('../src/main/automation/browserPool', () => ({
  BrowserPool: {
    createSession: async () => ({ page: {} }),
    safeClose: async () => {},
    closeSharedBrowser: async () => {}
  }
}))
vi.mock('../src/main/automation/workspaceJoinFlow', () => ({
  runWorkspaceJoinFlow: async (_page: unknown, email: string, _p: string, _t: string, _s: unknown, link: string) => {
    world.joinLinks.push(link)
    if (world.joinError) {
      return { success: false, error: world.joinError, seatFilled: world.joinSeatFilled }
    }
    world.invites = world.invites.filter((i) => i.emailAddress !== email)
    world.members.push({ id: `m-${email}`, email, role: 'standard-user' })
    return { success: true }
  }
}))
vi.mock('../src/main/services/emailOtpClient', () => ({
  fetchInviteLink: async (_cfg: unknown, _email: string, after: number) => {
    world.mailAfterArgs.push(after)
    return world.mail
  }
}))
vi.mock('../src/main/automation/loginFlow', () => ({
  runLoginFlow: async (_page: unknown, email: string) => {
    world.loginCalls.push(email)
    if (world.loginError) return { success: false, error: world.loginError }
    return {
      success: true,
      tokens: { access_token: `new-${email}`, refresh_token: 'r' }
    }
  }
}))
vi.mock('../src/main/oauth/client', () => ({
  refreshOAuthToken: async (rt: string) => {
    world.refreshCalls.push(rt)
    if (world.refreshError) return { error: world.refreshError }
    return { tokens: { access_token: `refreshed-${rt}`, refresh_token: `rt2-${rt}` } }
  },
  decodeJwt: () => ({})
}))
vi.mock('../src/main/oauth/callbackServer', () => ({ callbackServer: { start: async () => {} } }))
vi.mock('../src/main/services/seatAlerts', () => ({
  sendSeatAlert: async (message: string) => {
    world.alerts.push(message)
    return true
  }
}))

function usage(percent: number) {
  return { limitReached: false, checkedAt: '', primary: { usedPercent: percent } }
}

import {
  clearSeatReloginCooldowns,
  computeQuotaCooldownUntil,
  isCachedQuotaStillExhausted,
  runWorkspaceAutoRotateOnce,
  rankReplacementCandidates,
  rankRecyclableCandidates,
  setWorkspaceSeatReadyListener,
  WorkspaceAutoRotateMonitor,
  rotateTimings
} from '../src/main/services/workspaceAutoRotate'
import { loadPendingSwaps } from '../src/main/services/pendingSwaps'
import {
  listCliProxyRuntimeCredentials,
  pushAccountsToCliProxyApi
} from '../src/main/integrations/cliProxyApi'

const account = (name: string, extra: any = {}) => ({
  id: name,
  email: `${name}@x.com`,
  status: 'ok',
  tokens: { accessToken: name },
  credential: { password: 'p' },
  ...extra
})
const options = { ownerAccountId: 'owner', quotaThresholdPercent: 98, proxySyncTarget: 'none' as const }
let dataDir = ''

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-'))
  process.env.CODEX_DATA_DIR = dataDir
  world.accounts = [account('owner'), account('old'), account('new1'), account('new2')]
  world.members = [
    { id: 'm-owner', email: 'owner@x.com', role: 'account-owner' },
    { id: 'm-old', email: 'old@x.com', role: 'standard-user' }
  ]
  world.invites = []
  world.quota = { old: usage(99) }
  world.inviteError = ''
  world.joinError = ''
  world.joinSeatFilled = false
  world.autoAdd = false
  world.seats = 2
  world.seatsOnHold = 0
  world.kickError = ''
  world.kickRemoves = true
  world.listFailsAfterKick = false
  world.listError = ''
  world.mail = { link: 'https://chatgpt.com/auth/login?x=1' }
  world.mailAfterArgs = []
  world.revokeError = ''
  world.joinLinks = []
  world.loginError = ''
  world.loginCalls = []
  world.refreshError = ''
  world.refreshCalls = []
  clearSeatReloginCooldowns()
  Object.assign(rotateTimings, { seatCheckDelayMs: 0, inviteMailWaitMs: 0, inviteMailPollMs: 0 })
  world.kicked = []
  world.invited = []
  world.revoked = []
  world.alerts = []
  world.settings = { browserChannel: 'chrome', cliProxyAuthDir: dataDir }
})

afterEach(() => {
  setWorkspaceSeatReadyListener(null)
  delete process.env.CODEX_DATA_DIR
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('đổi seat', () => {
  it('đổi trọn vẹn và không để lại swap dang dở', async () => {
    const readyEvents: any[] = []
    setWorkspaceSeatReadyListener((ev) => {
      readyEvents.push(ev)
    })
    const res = await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual(['old@x.com'])
    expect(res.swaps[0]).toMatchObject({ kicked: true, invited: true, joined: true, reloggedIn: true })
    expect(loadPendingSwaps()).toEqual([])
    expect(world.alerts).toHaveLength(1)
    expect(world.alerts[0]).toContain('Đổi seat thành công: old@x.com → new1@x.com')
    expect(readyEvents).toEqual([{ email: 'new1@x.com', workspaceId: 'ws', kickedEmail: 'old@x.com' }])
    expect(world.accounts.find((a) => a.email === 'old@x.com')?.planType).toBe('free')
  })

  it('acc được vào lại ngay khi mời thì không đọc mail, không mở link', async () => {
    world.autoAdd = true
    world.mail = { error: 'không được gọi tới', fatal: true }
    const res = await runWorkspaceAutoRotateOnce(options)
    expect(res.swaps[0]).toMatchObject({ joined: true, reloggedIn: true })
    expect(world.joinLinks).toEqual([])
  })

  it('seat còn trống thì tham gia bằng link trong thư mời', async () => {
    await runWorkspaceAutoRotateOnce(options)
    expect(world.joinLinks).toEqual(['https://chatgpt.com/auth/login?x=1'])
  })

  it('chưa có thư mời thì báo rõ và giữ swap để thử lại', async () => {
    world.mail = { error: 'chưa thấy thư mời gửi tới' }
    await runWorkspaceAutoRotateOnce(options)
    expect(world.joinLinks).toEqual([])
    expect(world.alerts.join()).toContain('Không lấy được link mời: chưa thấy thư mời')
    expect(loadPendingSwaps()).toHaveLength(1)
  })

  it('Worker cấu hình sai thì không thu hồi lời mời, không đốt acc dự phòng', async () => {
    world.mail = { error: 'Worker bản cũ', fatal: true }
    for (let i = 0; i < 4; i++) await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual(['new1@x.com'])
    expect(world.revoked).toEqual([])
    expect(loadPendingSwaps()).toHaveLength(1)
  })

  it('không kick khi không có acc dự phòng dùng được (check quota trực tiếp)', async () => {
    world.quota.new1 = usage(100)
    world.quota.new2 = { limitReached: false, checkedAt: '', error: 'HTTP 401' }
    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual([])
    expect(world.alerts.join()).toContain('Không còn tài khoản dự phòng')
  })

  it('mời lỗi thì chu kỳ sau làm tiếp, không kick lại', async () => {
    world.inviteError = 'boom'
    await runWorkspaceAutoRotateOnce(options)
    expect(loadPendingSwaps()).toHaveLength(1)
    expect(world.alerts.join()).toContain('boom')

    world.inviteError = ''
    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual(['old@x.com'])
    expect(world.members.map((m) => m.email)).toContain('new1@x.com')
    expect(loadPendingSwaps()).toEqual([])
  })

  it('join lỗi 3 lần thì thu hồi lời mời và chuyển sang acc khác', async () => {
    world.joinError = 'captcha'
    for (let i = 0; i < 3; i++) await runWorkspaceAutoRotateOnce(options)
    expect(world.revoked).toEqual(['new1@x.com'])
    expect(world.invited).toEqual(['new1@x.com'])

    world.joinError = ''
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual(['new1@x.com', 'new2@x.com'])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('kick hết giờ chờ nhưng acc đã rời thì vẫn đổi seat như thường', async () => {
    world.kickError = 'The operation was aborted due to timeout'
    const res = await runWorkspaceAutoRotateOnce(options)
    expect(res.swaps).toHaveLength(1)
    expect(res.swaps[0]).toMatchObject({ kicked: true, joined: true, reloggedIn: true })
    expect(world.invited).toEqual(['new1@x.com'])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('kick lỗi thật thì không mời ai, chu kỳ sau kick lại', async () => {
    world.kickError = 'boom'
    world.kickRemoves = false
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual([])
    expect(world.alerts.join()).toContain('Kick thất bại: boom')

    world.kickError = ''
    world.kickRemoves = true
    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual(['old@x.com', 'old@x.com'])
    expect(world.invited).toEqual(['new1@x.com'])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('kick lỗi và không đọc lại được thì chu kỳ sau làm tiếp, gỡ cả file proxy', async () => {
    const file = path.join(dataDir, 'codex-old.json')
    fs.writeFileSync(file, JSON.stringify({ type: 'codex', email: 'old@x.com' }))
    const withProxy = { ...options, proxySyncTarget: 'cliProxyApi' as const }
    world.kickError = 'timeout'
    world.listFailsAfterKick = true
    await runWorkspaceAutoRotateOnce(withProxy)
    expect(loadPendingSwaps()).toHaveLength(1)
    expect(fs.existsSync(file)).toBe(true)

    world.listFailsAfterKick = false
    world.listError = ''
    await runWorkspaceAutoRotateOnce(withProxy)
    expect(fs.existsSync(file)).toBe(false)
    expect(world.invited).toEqual(['new1@x.com'])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('seat trống sẵn thì tự lấp, đủ rồi thì thôi', async () => {
    world.members = world.members.filter((m) => m.email === 'owner@x.com')
    const res = await runWorkspaceAutoRotateOnce(options)
    expect(res.swaps[0]).toMatchObject({ kicked: false, joined: true, reloggedIn: true })
    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual([])
    expect(world.invited).toEqual(['new1@x.com'])
    expect(world.alerts.join()).toContain('Đã lấp seat trống: new1@x.com')
    expect(loadPendingSwaps()).toEqual([])
  })

  it('hai seat trống, một lời mời lỗi thì chu kỳ sau vẫn lấp đủ và không mời lố', async () => {
    world.members = world.members.filter((m) => m.email === 'owner@x.com')
    world.seats = 3
    world.inviteError = 'boom'
    await runWorkspaceAutoRotateOnce(options)
    expect(loadPendingSwaps()).toHaveLength(2)

    world.inviteError = ''
    await runWorkspaceAutoRotateOnce(options)
    await runWorkspaceAutoRotateOnce(options)
    expect(world.members).toHaveLength(3)
    expect(world.invited).toHaveLength(2)
    expect(loadPendingSwaps()).toEqual([])
  })

  it('không đọc được số seat đã mua thì không tự mời, chỉ cảnh báo', async () => {
    world.members = world.members.filter((m) => m.email === 'owner@x.com')
    world.seats = undefined
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual([])
    expect(world.alerts.join()).toContain('Không đọc được số seat')
  })

  it('chỉ tính seat default đã trả tiền và chưa lên lịch bỏ', async () => {
    const { getWorkspaceOverview } = await vi.importActual<any>('../src/main/services/workspaceClient')
    const original = globalThis.fetch
    const reply = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) })
    globalThis.fetch = vi.fn(async (url: string) =>
      url.includes('/subscriptions')
        ? reply({
            seats_entitled: 5,
            seat_capacity: [
              { type: 'default', paid: 3, pending_unoccupied_removal: 1 },
              { type: 'prolite', paid: 2 }
            ]
          })
        : reply({ items: [] })
    ) as any
    const overview = await getWorkspaceOverview('t', 'ws')
    globalThis.fetch = original
    expect(overview.seatsEntitled).toBe(2)
  })

  it('seat đã được lấp bằng tay thì không mời thêm', async () => {
    world.inviteError = 'boom'
    await runWorkspaceAutoRotateOnce(options)
    world.inviteError = ''
    world.members.push({ id: 'm-hand', email: 'hand@x.com', role: 'standard-user' })
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual([])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('CPA báo hết quota nhưng quota thật còn thì không kick', async () => {
    world.quota = { old: usage(40) }
    await runWorkspaceAutoRotateOnce({ ...options, proxyQuotaEmails: ['old@x.com'] })
    expect(world.kicked).toEqual([])
  })

  it('check quota thành viên lỗi mạng/500 thì cảnh báo và giữ nguyên seat', async () => {
    world.quota = { old: { limitReached: false, checkedAt: '', error: 'HTTP 500' } }
    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual([])
    expect(world.loginCalls).toEqual([])
    expect(world.alerts.join()).toContain('HTTP 500')
  })

  it('seat token hết hạn (HTTP 401) tự OAuth Refresh trước, còn quota thì giữ seat và báo seatReady', async () => {
    const readyEvents: any[] = []
    setWorkspaceSeatReadyListener((ev) => {
      readyEvents.push(ev)
    })
    world.accounts = [
      account('owner'),
      account('old', { tokens: { accessToken: 'old', refreshToken: 'rt-old' } }),
      account('new1')
    ]
    world.quota = {
      old: { limitReached: false, checkedAt: '', error: 'Token hết hạn hoặc không hợp lệ (HTTP 401)' },
      'refreshed-rt-old': usage(12)
    }

    await runWorkspaceAutoRotateOnce(options)
    expect(world.refreshCalls).toEqual(['rt-old'])
    expect(world.loginCalls).toEqual([])
    expect(world.kicked).toEqual([])
    expect(readyEvents).toEqual([{ email: 'old@x.com', workspaceId: 'ws', tokenHealed: true }])
  })

  it('seat token hết hạn (HTTP 401) không cần bật Auto-Heal: refresh lỗi thì tự đăng nhập lại bằng Playwright và báo seatReady', async () => {
    const readyEvents: any[] = []
    setWorkspaceSeatReadyListener((ev) => {
      readyEvents.push(ev)
    })
    world.accounts = [
      account('owner'),
      account('old', { tokens: { accessToken: 'old', refreshToken: 'rt-dead' } }),
      account('new1')
    ]
    world.refreshError = 'HTTP 401: invalid_grant'
    world.quota = {
      old: { limitReached: false, checkedAt: '', error: 'Token hết hạn hoặc không hợp lệ (HTTP 401)' },
      'new-old@x.com': usage(5)
    }

    await runWorkspaceAutoRotateOnce(options)
    expect(world.refreshCalls).toEqual(['rt-dead'])
    expect(world.loginCalls).toEqual(['old@x.com'])
    expect(world.kicked).toEqual([])
    expect(world.alerts).toEqual([])
    expect(readyEvents).toEqual([{ email: 'old@x.com', workspaceId: 'ws', tokenHealed: true }])
  })

  it('seat token 401 sau khi tự đăng nhập lại phát hiện hết quota thật thì vẫn kick và đổi seat', async () => {
    world.quota = {
      old: { limitReached: false, checkedAt: '', error: 'HTTP 401' },
      'new-old@x.com': usage(99)
    }

    await runWorkspaceAutoRotateOnce(options)
    expect(world.loginCalls).toEqual(['old@x.com', 'new1@x.com'])
    expect(world.kicked).toEqual(['old@x.com'])
    expect(world.invited).toEqual(['new1@x.com'])
  })

  it('seat token 401 tự đăng nhập lại thất bại thì cảnh báo, giữ nguyên seat và tạm nghỉ cooldown ở chu kỳ kế tiếp', async () => {
    world.quota = { old: { limitReached: false, checkedAt: '', error: 'HTTP 401' } }
    world.loginError = 'Sai mật khẩu'

    await runWorkspaceAutoRotateOnce(options)
    await runWorkspaceAutoRotateOnce(options)
    expect(world.loginCalls).toEqual(['old@x.com'])
    expect(world.kicked).toEqual([])
    expect(world.alerts.join()).toContain('Sai mật khẩu')
  })

  it('hai chu kỳ không chạy chồng nhau', async () => {
    const [first, second] = await Promise.all([
      runWorkspaceAutoRotateOnce(options),
      runWorkspaceAutoRotateOnce(options)
    ])
    expect(first.busy).toBeUndefined()
    expect(second.busy).toBe(true)
    expect(world.kicked).toEqual(['old@x.com'])
  })

  it('không đưa acc đã tắt trên CPA vào seat', async () => {
    fs.writeFileSync(
      path.join(dataDir, 'codex-new1.json'),
      JSON.stringify({ type: 'codex', email: 'new1@x.com', disabled: true })
    )
    await runWorkspaceAutoRotateOnce({ ...options, proxySyncTarget: 'cliProxyApi' })
    expect(world.invited).toEqual(['new2@x.com'])
  })

  it('đẩy token mới vẫn giữ trạng thái tắt và tuỳ chỉnh của file cũ', () => {
    const file = path.join(dataDir, 'old-name.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ type: 'codex', email: 'new1@x.com', disabled: true, priority: 5 })
    )
    const res = pushAccountsToCliProxyApi([account('new1') as any], dataDir)
    const written = JSON.parse(fs.readFileSync(path.join(dataDir, res.writtenFiles[0]), 'utf-8'))
    expect(written).toMatchObject({ disabled: true, priority: 5, access_token: 'new1' })
    expect(fs.existsSync(file)).toBe(false)
  })

  it('loại acc expired và acc thiếu mật khẩu khỏi danh sách dự phòng', () => {
    const ranked = rankReplacementCandidates(
      [account('a', { status: 'expired' }), account('b', { credential: undefined }), account('c')] as any,
      {
        inWorkspaceEmails: new Set(),
        usedReplacementEmails: new Set(),
        thresholdPercent: 98,
        preferWithPassword: true,
        requirePassword: true
      }
    )
    expect(ranked.map((a) => a.id)).toEqual(['c'])
  })

  it('quota cũ đã qua resetAt được xem là đã hồi và xoay vòng theo thứ tự acc cũ nhất trước', () => {
    const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0)
    const pastResetSec = Math.floor((nowMs - 2 * 3600 * 1000) / 1000)
    const futureResetSec = Math.floor((nowMs + 2 * 3600 * 1000) / 1000)

    const accFirst = account('first', {
      lastKickedAt: new Date(nowMs - 12 * 3600 * 1000).toISOString(),
      quota: {
        limitReached: true,
        checkedAt: new Date(nowMs - 12 * 3600 * 1000).toISOString(),
        primary: { usedPercent: 95, resetAt: pastResetSec },
        secondary: { usedPercent: 20, resetAt: futureResetSec }
      }
    })
    const accSecond = account('second', {
      lastKickedAt: new Date(nowMs - 8 * 3600 * 1000).toISOString(),
      quota: {
        limitReached: false,
        checkedAt: new Date(nowMs - 8 * 3600 * 1000).toISOString(),
        primary: { usedPercent: 99, resetAt: pastResetSec },
        secondary: { usedPercent: 20, resetAt: futureResetSec }
      }
    })
    const accStillHot = account('hot', {
      lastKickedAt: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
      quota: {
        limitReached: false,
        checkedAt: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
        primary: { usedPercent: 95, resetAt: futureResetSec }
      }
    })

    expect(isCachedQuotaStillExhausted(accFirst.quota, 95, nowMs)).toBe(false)
    expect(isCachedQuotaStillExhausted(accStillHot.quota, 95, nowMs)).toBe(true)

    const ranked = rankReplacementCandidates([accSecond, accStillHot, accFirst] as any, {
      inWorkspaceEmails: new Set(),
      usedReplacementEmails: new Set(),
      thresholdPercent: 95,
      preferWithPassword: true,
      requirePassword: true,
      nowMs
    })
    expect(ranked.map((a) => a.id)).toEqual(['first', 'second'])
  })

  it('hết lượt Pool (acc cũ bị expired token sau khi kick) tự quay vòng lại acc đầu đã hồi quota', async () => {
    const oldRefresh1 = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const oldRefresh2 = new Date(Date.now() - 10 * 3600 * 1000).toISOString()
    world.accounts = [
      account('owner'),
      account('old'),
      account('pool2', {
        status: 'expired',
        planType: 'free',
        tokens: { accessToken: 'dead2', lastRefresh: oldRefresh2 },
        quota: { limitReached: false, checkedAt: oldRefresh2, error: 'HTTP 401' }
      }),
      account('pool1', {
        status: 'expired',
        planType: 'free',
        tokens: { accessToken: 'dead1', lastRefresh: oldRefresh1 },
        quota: { limitReached: false, checkedAt: oldRefresh1, error: 'HTTP 401' }
      })
    ]
    world.quota = { old: usage(99) }

    const res = await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual(['old@x.com'])
    expect(world.invited).toEqual(['pool1@x.com'])
    expect(res.swaps[0]).toMatchObject({
      kicked: true,
      invited: true,
      joined: true,
      reloggedIn: true,
      replacementEmail: 'pool1@x.com'
    })
    const kickedAcc = world.accounts.find((a) => a.email === 'old@x.com')
    expect(kickedAcc?.lastKickedAt).toBeTruthy()
    expect(kickedAcc?.quotaCooldownUntil).toBeTruthy()
    const recycledAcc = world.accounts.find((a) => a.email === 'pool1@x.com')
    expect(recycledAcc?.status).toBe('ok')
    expect(recycledAcc?.quota).toBeUndefined()
  })

  it('toàn bộ Pool vẫn đang chờ hồi quota (< cooldown) thì không kick sớm và báo thời gian còn lại', async () => {
    const recentKick = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const cooldownFuture = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
    world.accounts = [
      account('owner'),
      account('old'),
      account('pool1', {
        status: 'expired',
        planType: 'free',
        lastKickedAt: recentKick,
        quotaCooldownUntil: cooldownFuture,
        tokens: { accessToken: 'dead1', lastRefresh: recentKick }
      })
    ]
    world.quota = { old: usage(99) }

    await runWorkspaceAutoRotateOnce(options)
    expect(world.kicked).toEqual([])
    expect(world.alerts.join()).toContain('chờ hồi quota')
    expect(world.alerts.join()).toContain('pool1@x.com')
  })

  it('computeQuotaCooldownUntil lấy đúng resetAt của cửa sổ chạm ngưỡng và rankRecyclableCandidates ưu tiên acc cũ nhất', () => {
    const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0)
    const primaryResetSec = Math.floor((nowMs + 3 * 3600 * 1000) / 1000)
    const secondaryResetSec = Math.floor((nowMs + 4 * 24 * 3600 * 1000) / 1000)

    const onlyPrimary = computeQuotaCooldownUntil(
      {
        limitReached: false,
        checkedAt: new Date(nowMs).toISOString(),
        primary: { usedPercent: 96, resetAt: primaryResetSec },
        secondary: { usedPercent: 30, resetAt: secondaryResetSec }
      },
      95,
      nowMs
    )
    expect(Date.parse(onlyPrimary)).toBe(primaryResetSec * 1000 + 2 * 60 * 1000)

    const withSecondary = computeQuotaCooldownUntil(
      {
        limitReached: false,
        checkedAt: new Date(nowMs).toISOString(),
        primary: { usedPercent: 96, resetAt: primaryResetSec },
        secondary: { usedPercent: 98, resetAt: secondaryResetSec }
      },
      95,
      nowMs
    )
    expect(Date.parse(withSecondary)).toBe(secondaryResetSec * 1000 + 2 * 60 * 1000)

    const rec = rankRecyclableCandidates(
      [
        account('b', {
          status: 'expired',
          lastKickedAt: new Date(nowMs - 6 * 3600 * 1000).toISOString(),
          quotaCooldownUntil: new Date(nowMs - 1 * 3600 * 1000).toISOString()
        }),
        account('a', {
          status: 'expired',
          lastKickedAt: new Date(nowMs - 10 * 3600 * 1000).toISOString(),
          quotaCooldownUntil: new Date(nowMs - 5 * 3600 * 1000).toISOString()
        })
      ] as any,
      {
        inWorkspaceEmails: new Set(),
        usedReplacementEmails: new Set(),
        thresholdPercent: 95,
        preferWithPassword: true,
        requirePassword: true,
        nowMs
      }
    )
    expect(rec.ready.map((x) => x.id)).toEqual(['a', 'b'])
  })

  it('gửi lại lời mời dùng mốc invitedAt mới để không đọc nhầm link mời cũ từ createdAt', async () => {
    // Chu kỳ 1: mời và join lỗi
    world.joinError = 'temp'
    await runWorkspaceAutoRotateOnce(options)
    // Giả lập lời mời cũ đã biến mất khỏi Workspace và swap được tạo từ 2 tiếng trước
    world.invites = []
    const swaps = loadPendingSwaps()
    expect(swaps).toHaveLength(1)
    swaps[0].createdAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    fs.writeFileSync(path.join(dataDir, 'pending-swaps.json'), JSON.stringify(swaps, null, 2))

    // Chu kỳ 2: gửi lại lời mời -> after phải gần hiện tại (invitedAt - 30s), không phải 2 tiếng trước
    const beforeReinvite = Date.now()
    world.joinError = ''
    await runWorkspaceAutoRotateOnce(options)
    const lastAfter = world.mailAfterArgs[world.mailAfterArgs.length - 1]
    expect(lastAfter).toBeGreaterThanOrEqual(beforeReinvite - 35_000)
    expect(loadPendingSwaps()).toEqual([])
  })

  it('thu hồi lời mời gặp 404 (đã tiêu thụ) vẫn chuyển sang acc dự phòng tiếp theo', async () => {
    world.joinError = 'failed'
    world.revokeError = 'Workspace API lỗi HTTP 404: Invite not found'
    for (let i = 0; i < 3; i++) await runWorkspaceAutoRotateOnce(options)

    const swaps = loadPendingSwaps()
    expect(swaps).toHaveLength(1)
    expect(swaps[0].replacementEmail).toBeUndefined()
    expect(swaps[0].failedReplacements).toEqual(['new1@x.com'])

    // Lời mời cũ đã bị tiêu thụ/không còn trong danh sách invites
    world.invites = []
    world.joinError = ''
    world.revokeError = ''
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual(['new1@x.com', 'new2@x.com'])
    expect(loadPendingSwaps()).toEqual([])
  })

  it('tính trừ seat đang bị OpenAI On hold trong getWorkspaceOverview và tạm hoãn mời khi Available = 0', async () => {
    const { getWorkspaceOverview } = await vi.importActual<any>('../src/main/services/workspaceClient')
    const original = globalThis.fetch
    const reply = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) })
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.includes('/subscriptions')) {
        return reply({
          seats_entitled: 2,
          seat_capacity: [{ type: 'default', paid: 2, assigned: 1, available: 0, on_hold: 1 }]
        })
      }
      if (url.includes('/users?')) {
        return reply({ items: [{ id: 'm-owner', email: 'owner@x.com', role: 'account-owner' }] })
      }
      return reply({ items: [] })
    }) as any
    const overview = await getWorkspaceOverview('t', 'ws')
    globalThis.fetch = original
    expect(overview.seatsOnHold).toBe(1)
    expect(overview.seatsEntitled).toBe(1)
    expect(overview.seatsAvailable).toBe(0)

    // Khi seatsOnHold = 1 và seatsEntitled = 1 (chỉ còn Owner): không mời thêm và không mở trình duyệt
    world.members = world.members.filter((m) => m.email === 'owner@x.com')
    world.seats = 1
    world.seatsOnHold = 1
    await runWorkspaceAutoRotateOnce(options)
    expect(world.invited).toEqual([])
    expect(world.joinLinks).toEqual([])
  })

  it('khi trang /accept-invite báo seatFilled (Your requested seat has been filled) thì thu hồi lời mời và không đốt acc dự phòng', async () => {
    world.members = world.members.filter((m) => m.email === 'owner@x.com')
    world.joinError = 'Workspace không còn seat trống (Your requested seat has been filled)'
    world.joinSeatFilled = true
    await runWorkspaceAutoRotateOnce(options)

    expect(world.invited).toEqual(['new1@x.com'])
    expect(world.revoked).toEqual(['new1@x.com'])
    const swaps = loadPendingSwaps()
    expect(swaps).toHaveLength(1)
    expect(swaps[0].replacementEmail).toBeUndefined()
    expect(swaps[0].failedReplacements).toEqual([])
    expect(swaps[0].attempts).toBe(0)
    expect(world.alerts.join()).toContain('On hold')
  })
})

describe('trigger sớm từ CPA', () => {
  it('đọc cooldown quota của CPA', async () => {
    const original = globalThis.fetch
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        files: [
          { email: 'q@x.com', provider: 'codex', status: 'active', cooldowns: [{ reason: 'quota' }] },
          { email: 'ok@x.com', provider: 'codex', status: 'active', cooldowns: [] }
        ]
      })
    })) as any
    const { credentials } = await listCliProxyRuntimeCredentials(dataDir)
    globalThis.fetch = original
    expect(credentials.map((c) => c.quotaExceeded)).toEqual([true, false])
  })

  it('chạy ngay một lần cho thành viên, bỏ qua acc ngoài workspace và không lặp lại liên tục', async () => {
    const run = vi.fn(async (_options: any) => ({
      success: true,
      checkedMembers: 1,
      exhaustedCount: 0,
      swaps: [],
      workspaceEmails: ['old@x.com']
    }))
    const credential = (email: string) => ({ email, quotaExceeded: true }) as any
    const list = vi.fn(async () => ({
      available: true,
      port: 8317,
      credentials: [credential('old@x.com'), credential('outsider@x.com')]
    }))
    const monitor = new WorkspaceAutoRotateMonitor({ run, listProxyCredentials: list })
    monitor.start({ ...options, proxySyncTarget: 'cliProxyApi' }, { skipImmediateTick: true })
    ;(monitor as any).workspaceEmails = new Set(['old@x.com'])

    const now = Date.now()
    await monitor.pollProxyQuota(now)
    await monitor.pollProxyQuota(now + 30_000)
    monitor.stop()

    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][0].proxyQuotaEmails).toEqual(['old@x.com'])
  })

  it('không hỏi CPA và không báo lỗi khi đích đồng bộ là none (chỉ Vault)', async () => {
    const run = vi.fn(async () => ({ success: true, checkedMembers: 0, exhaustedCount: 0, swaps: [] }))
    const list = vi.fn(async () => ({ available: false, port: 8317, credentials: [], error: 'ECONNREFUSED' }))
    const monitor = new WorkspaceAutoRotateMonitor({ run, listProxyCredentials: list })
    monitor.start({ ...options, proxySyncTarget: 'none' }, { skipImmediateTick: true })

    await monitor.pollProxyQuota(Date.now())
    monitor.stop()

    expect(list).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(world.alerts).toHaveLength(0)
  })

  it('proxy báo hết quota của acc ngoài Workspace thì không chạy chu kỳ đổi seat', async () => {
    const run = vi.fn(async (_options: any) => ({ success: true, checkedMembers: 0, exhaustedCount: 0, swaps: [] }))
    const monitor = new WorkspaceAutoRotateMonitor({ run })
    monitor.start(options, { skipImmediateTick: true })
    ;(monitor as any).workspaceEmails = new Set(['old@x.com'])

    monitor.triggerNow(['plus@x.com'])
    expect(run).not.toHaveBeenCalled()
    monitor.triggerNow(['plus@x.com', 'Old@x.com'])
    monitor.stop()
    expect(run.mock.calls[0][0].proxyQuotaEmails).toEqual(['Old@x.com'])
  })

  it('triggerNow gọi lúc đang bận sẽ xếp hàng chạy tiếp ngay sau khi chu kỳ hiện tại xong', async () => {
    let releaseFirst!: () => void
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const run = vi.fn(async (opts: any) => {
      if (run.mock.calls.length === 1) {
        await firstDone
      }
      return {
        success: true,
        checkedMembers: 1,
        exhaustedCount: 0,
        swaps: [],
        workspaceEmails: ['old@x.com']
      }
    })
    const monitor = new WorkspaceAutoRotateMonitor({ run })
    monitor.start(options, { skipImmediateTick: true })

    monitor.triggerNow(['old@x.com'])
    monitor.triggerNow(['old@x.com'])
    expect(run).toHaveBeenCalledTimes(1)

    releaseFirst()
    await new Promise((r) => setTimeout(r, 30))
    monitor.stop()

    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0].proxyQuotaEmails).toEqual(['old@x.com'])
  })
})

describe('cảnh báo Telegram', () => {
  it('im lặng khi chưa cấu hình; che email và không gửi lặp khi đã cấu hình', async () => {
    const { sendSeatAlert } = await vi.importActual<any>('../src/main/services/seatAlerts')
    const original = globalThis.fetch
    const fetchMock = vi.fn(async (_url: string, _init: any) => ({ ok: true, status: 200 }))
    globalThis.fetch = fetchMock as any

    expect(await sendSeatAlert('lỗi someone@x.com')).toBe(false)
    process.env.TELEGRAM_BOT_TOKEN = 't'
    process.env.TELEGRAM_CHAT_ID = '1'
    const now = Date.now()
    expect(await sendSeatAlert('lỗi someone@x.com', now)).toBe(true)
    expect(await sendSeatAlert('lỗi someone@x.com', now + 1000)).toBe(false)
    delete process.env.TELEGRAM_BOT_TOKEN
    delete process.env.TELEGRAM_CHAT_ID
    globalThis.fetch = original

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('som***@x.com')

    // Cấu hình trong Cài đặt được dùng khi không có biến môi trường
    world.settings = { telegramBotToken: 'from-ui', telegramChatId: '2' }
    globalThis.fetch = fetchMock as any
    expect(await sendSeatAlert('lỗi khác', now)).toBe(true)
    // Cùng khoá thì không gửi lại dù nội dung đổi
    expect(await sendSeatAlert('còn 10 phút', now, 'Auto-Heal', 'a:fail')).toBe(true)
    expect(await sendSeatAlert('còn 9 phút', now, 'Auto-Heal', 'a:fail')).toBe(false)
    globalThis.fetch = original
    expect(String(fetchMock.mock.calls[1][0])).toContain('botfrom-ui/')
  })
})
