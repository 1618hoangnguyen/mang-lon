import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ActivityLogStore, recordActivityEvent, activityLogStore } from '../src/main/store/activityLog'

describe('ActivityLogStore persistent JSONL logs', () => {
  const tmpDirs: string[] = []

  function makeTmpFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-logs-'))
    tmpDirs.push(dir)
    return path.join(dir, 'activity-logs.jsonl')
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists appended logs to disk and restores them across fresh store instances', () => {
    const file = makeTmpFile()
    const store1 = new ActivityLogStore(file)
    store1.append({
      category: 'autoheal',
      email: 'a@example.com',
      message: 'Làm mới OAuth thành công',
      level: 'success'
    })
    store1.append({
      category: 'workspace',
      email: 'b@example.com',
      message: 'Đã đổi seat hết quota',
      level: 'info'
    })

    // Khởi tạo instance mới (giả lập F5 / restart VPS)
    const store2 = new ActivityLogStore(file)
    const all = store2.list({ limit: 50 })
    expect(all.length).toBe(2)
    expect(all[0].category).toBe('autoheal')
    expect(all[0].email).toBe('a@example.com')
    expect(all[1].category).toBe('workspace')

    const wsOnly = store2.list({ limit: 50, category: 'workspace' })
    expect(wsOnly.length).toBe(1)
    expect(wsOnly[0].message).toContain('đổi seat')

    store2.clear()
    const store3 = new ActivityLogStore(file)
    expect(store3.list({ limit: 50 }).length).toBe(0)
  })

  it('recordActivityEvent maps codex:log, codex:switched custom messages, and workspace:progress', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-evt-'))
    tmpDirs.push(tmpDir)
    const prev = process.env.CODEX_DATA_DIR
    process.env.CODEX_DATA_DIR = tmpDir
    try {
      activityLogStore.clear()
      const e1 = recordActivityEvent('codex:log', {
        email: 'seat@x.com',
        message: 'Codex báo quota chạm 96%',
        level: 'error'
      })
      const e2 = recordActivityEvent('codex:switched', {
        email: 'owner@x.com',
        message: 'Đã chuyển tạm sang Owner'
      })
      const e3 = recordActivityEvent('workspace:progress', {
        email: 'seat@x.com',
        message: 'Đang Auto-Kick seat@x.com',
        level: 'info'
      })
      expect(e1?.category).toBe('codex')
      expect(e1?.level).toBe('error')
      expect(e2?.category).toBe('codex')
      expect(e2?.message).toBe('Đã chuyển tạm sang Owner')
      expect(e3?.category).toBe('workspace')
    } finally {
      if (prev === undefined) delete process.env.CODEX_DATA_DIR
      else process.env.CODEX_DATA_DIR = prev
    }
  })
})
