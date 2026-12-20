import { describe, it, expect, vi, afterEach } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  buildNineRouterConnection,
  detectNineRouter,
  importTo9Router,
  readNineRouterCliToken,
  removeFrom9RouterByEmail
} from '../src/main/integrations/nineRouter'
import {
  detectCliProxyApi,
  pushAccountsToCliProxyApi,
  removeAccountFromCliProxyApiByEmail
} from '../src/main/integrations/cliProxyApi'
import {
  resolveProxySyncFlags,
  syncSwappedSeatToLocalProxies,
  WorkspaceSwapRecord
} from '../src/main/services/workspaceAutoRotate'
import { Account } from '../src/main/store/models'

function makeAccount(overrides: Partial<Account>): Account {
  const now = new Date().toISOString()
  return {
    id: overrides.id || 'acc-new',
    email: overrides.email || 'newseat@example.com',
    status: 'ok',
    planType: 'team',
    chatgptAccountId: 'ws-team-1',
    twoFactorStatus: 'unknown',
    tags: [],
    createdAt: now,
    updatedAt: now,
    tokens: {
      accessToken: 'eyJhbGciOiJub25lIn0.eyJlbWFpbCI6Im5ld3NlYXRAZXhhbXBsZS5jb20ifQ.sig',
      refreshToken: 'rt-new-123',
      expiresIn: 864000,
      lastRefresh: now
    },
    ...overrides
  }
}

describe('9router & CLIProxyAPI auto-sync integrations', () => {
  const originalFetch = globalThis.fetch
  const tmpDirs: string[] = []

  function createTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tmpDirs.push(dir)
    return dir
  }

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('computes 9router CLI auth token matching machine-id + cli-secret formula', () => {
    const dir = createTmpDir('9r-test-')
    fs.writeFileSync(path.join(dir, 'machine-id'), 'machine-abc-123\n', 'utf-8')
    fs.mkdirSync(path.join(dir, 'auth'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'auth', 'cli-secret'), 'secret-xyz-789\n', 'utf-8')

    const expected = crypto
      .createHash('sha256')
      .update('machine-abc-1239r-cli-authsecret-xyz-789')
      .digest('hex')
      .substring(0, 16)

    expect(readNineRouterCliToken(dir)).toBe(expected)
  })

  it('detects 9router on port 20128 and imports via /api/oauth/codex/bulk-import with CLI token', async () => {
    const dir = createTmpDir('9r-api-')
    fs.writeFileSync(path.join(dir, 'machine-id'), 'mid-1', 'utf-8')
    fs.mkdirSync(path.join(dir, 'auth'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'auth', 'cli-secret'), 'sec-1', 'utf-8')
    const expectedToken = readNineRouterCliToken(dir)!

    const calls: Array<{ url: string; method: string; token?: string; body?: any }> = []
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const u = String(url)
      const method = init?.method || 'GET'
      const headers = (init?.headers || {}) as Record<string, string>
      calls.push({
        url: u,
        method,
        token: headers['x-9r-cli-token'],
        body: init?.body ? JSON.parse(init.body) : undefined
      })

      if (u === 'http://127.0.0.1:20128/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u === 'http://127.0.0.1:20128/api/providers' && method === 'GET') {
        return new Response(
          JSON.stringify({
            connections: [
              { id: 'old-conn-1', provider: 'codex', email: 'newseat@example.com' }
            ]
          }),
          { status: 200 }
        )
      }
      if (u === 'http://127.0.0.1:20128/api/providers/old-conn-1' && method === 'DELETE') {
        return new Response(JSON.stringify({ message: 'deleted' }), { status: 200 })
      }
      if (u === 'http://127.0.0.1:20128/api/oauth/codex/bulk-import' && method === 'POST') {
        return new Response(
          JSON.stringify({ success: 1, failed: 0, results: [{ index: 0, ok: true, id: 'new-1' }] }),
          { status: 200 }
        )
      }
      return new Response('Not found', { status: 404 })
    }) as any

    const detected = await detectNineRouter(9876, dir)
    expect(detected.available).toBe(true)
    expect(detected.port).toBe(20128)
    expect(detected.hasCliAuth).toBe(true)

    const conn = buildNineRouterConnection('tok-access-12345678901234567890', 'rt-1', 'id-1', 864000, {
      email: 'newseat@example.com',
      accountId: 'ws-team-1',
      planType: 'team'
    })
    const res = await importTo9Router(conn, 20128, { dataDir: dir })
    expect(res.success).toBe(true)
    expect(res.replaced).toBe(1)
    expect(res.port).toBe(20128)

    const bulkCall = calls.find((c) => c.url.includes('/api/oauth/codex/bulk-import'))
    expect(bulkCall).toBeDefined()
    expect(bulkCall?.token).toBe(expectedToken)
    expect(bulkCall?.body?.accounts?.[0]?.email).toBe('newseat@example.com')
  })

  it('pushes and cleans up CLIProxyAPI auth files by email with valid ISO expired timestamp', () => {
    const cpaDir = createTmpDir('cpa-auth-')
    // Tạo file cũ có tên khác nhưng cùng email để test deduplicate & remove
    fs.writeFileSync(
      path.join(cpaDir, 'codex-legacy-oldseat.json'),
      JSON.stringify({ type: 'codex', email: 'oldseat@example.com', access_token: 'old' }),
      'utf-8'
    )
    fs.writeFileSync(
      path.join(cpaDir, 'codex-legacy-newseat.json'),
      JSON.stringify({ type: 'codex', email: 'newseat@example.com', access_token: 'stale' }),
      'utf-8'
    )

    const detected = detectCliProxyApi(cpaDir)
    expect(detected.available).toBe(true)
    expect(detected.fileCount).toBe(2)

    const rm = removeAccountFromCliProxyApiByEmail('oldseat@example.com', cpaDir)
    expect(rm.success).toBe(true)
    expect(rm.removedFiles).toEqual(['codex-legacy-oldseat.json'])

    const push = pushAccountsToCliProxyApi([makeAccount({})], cpaDir)
    expect(push.success).toBe(true)
    expect(push.count).toBe(1)

    const remaining = fs.readdirSync(cpaDir)
    expect(remaining).toEqual(['codex-newseat_example_com.json'])

    const parsed = JSON.parse(fs.readFileSync(path.join(cpaDir, remaining[0]), 'utf-8'))
    expect(parsed.type).toBe('codex')
    expect(parsed.email).toBe('newseat@example.com')
    expect(parsed.disabled).toBe(false)
    expect(typeof parsed.expired).toBe('string')
    expect(Number.isNaN(Date.parse(parsed.expired))).toBe(false)
  })

  it('syncSwappedSeatToLocalProxies removes kicked seat and adds replacement to both 9router and CLIProxyAPI', async () => {
    const cpaDir = createTmpDir('cpa-swap-')
    const nineDir = createTmpDir('9r-swap-')
    fs.writeFileSync(path.join(nineDir, 'machine-id'), 'mid-swap', 'utf-8')
    fs.mkdirSync(path.join(nineDir, 'auth'), { recursive: true })
    fs.writeFileSync(path.join(nineDir, 'auth', 'cli-secret'), 'sec-swap', 'utf-8')

    fs.writeFileSync(
      path.join(cpaDir, 'codex-kicked_example_com.json'),
      JSON.stringify({ type: 'codex', email: 'kicked@example.com', access_token: 'old' }),
      'utf-8'
    )

    const deletedIds: string[] = []
    const importedEmails: string[] = []

    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const u = String(url)
      const method = init?.method || 'GET'
      if (u.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.endsWith('/api/providers') && method === 'GET') {
        return new Response(
          JSON.stringify({
            connections: [{ id: 'conn-kicked', provider: 'codex', email: 'kicked@example.com' }]
          }),
          { status: 200 }
        )
      }
      if (u.includes('/api/providers/') && method === 'DELETE') {
        deletedIds.push(u.split('/').pop()!)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.endsWith('/api/oauth/codex/bulk-import') && method === 'POST') {
        const body = JSON.parse(init.body)
        importedEmails.push(body.accounts[0].email)
        return new Response(JSON.stringify({ success: 1, failed: 0, results: [{ ok: true }] }), {
          status: 200
        })
      }
      return new Response('Not found', { status: 404 })
    }) as any

    const record: WorkspaceSwapRecord = {
      kickedEmail: 'kicked@example.com',
      kickedReason: 'Hết quota',
      replacementEmail: 'newseat@example.com',
      kicked: true,
      invited: true,
      joined: true,
      reloggedIn: true
    }

    const logs: string[] = []
    await syncSwappedSeatToLocalProxies({
      kickedEmail: 'kicked@example.com',
      replacement: makeAccount({ email: 'newseat@example.com' }),
      record,
      detectedNineRouter: { available: true, port: 20128, hasCliAuth: true },
      detectedCliProxy: detectCliProxyApi(cpaDir),
      autoSyncNineRouter: true,
      autoSyncCliProxyApi: true,
      removeKickedFromProxies: true,
      emit: (m) => logs.push(m),
      nineRouterDataDir: nineDir
    })

    expect(record.removedKickedFromNineRouter).toBe(true)
    expect(record.removedKickedFromCliProxyApi).toBe(true)
    expect(record.syncedNineRouter).toBe(true)
    expect(record.syncedCliProxyApi).toBe(true)
    expect(deletedIds).toEqual(['conn-kicked'])
    expect(importedEmails).toEqual(['newseat@example.com'])
    expect(fs.readdirSync(cpaDir)).toEqual(['codex-newseat_example_com.json'])

    // Verify removeFrom9RouterByEmail handles empty/missing gracefully
    const emptyRm = await removeFrom9RouterByEmail('', 20128, nineDir)
    expect(emptyRm.success).toBe(false)
  })

  it('resolveProxySyncFlags defaults to off (not both) and isolates single proxy target', async () => {
    expect(resolveProxySyncFlags({})).toEqual({
      autoSyncNineRouter: false,
      autoSyncCliProxyApi: false
    })
    expect(resolveProxySyncFlags({ proxySyncTarget: 'nineRouter' })).toEqual({
      autoSyncNineRouter: true,
      autoSyncCliProxyApi: false
    })
    expect(resolveProxySyncFlags({ proxySyncTarget: 'cliProxyApi' })).toEqual({
      autoSyncNineRouter: false,
      autoSyncCliProxyApi: true
    })
    expect(resolveProxySyncFlags({ proxySyncTarget: 'both' })).toEqual({
      autoSyncNineRouter: true,
      autoSyncCliProxyApi: true
    })

    // Chọn chỉ đẩy CLIProxyAPI -> tuyệt đối không gọi 9router và chỉ xử lý CPA
    const cpaDir = createTmpDir('cpa-only-')
    fs.writeFileSync(
      path.join(cpaDir, 'codex-kicked_example_com.json'),
      JSON.stringify({ type: 'codex', email: 'kicked@example.com', access_token: 'old' }),
      'utf-8'
    )
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as any

    const record: WorkspaceSwapRecord = {
      kickedEmail: 'kicked@example.com',
      kickedReason: 'Hết quota',
      replacementEmail: 'newseat@example.com',
      kicked: true,
      invited: true,
      joined: true,
      reloggedIn: true
    }

    await syncSwappedSeatToLocalProxies({
      kickedEmail: 'kicked@example.com',
      replacement: makeAccount({ email: 'newseat@example.com' }),
      record,
      detectedNineRouter: { available: true, port: 20128, hasCliAuth: true },
      detectedCliProxy: detectCliProxyApi(cpaDir),
      autoSyncNineRouter: false,
      autoSyncCliProxyApi: true,
      removeKickedFromProxies: true,
      emit: () => {}
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(record.syncedNineRouter).toBeUndefined()
    expect(record.removedKickedFromNineRouter).toBeUndefined()
    expect(record.removedKickedFromCliProxyApi).toBe(true)
    expect(record.syncedCliProxyApi).toBe(true)
  })
})
