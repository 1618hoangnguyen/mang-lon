import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CodexSessionLimitWatcher,
  parseCodexSessionLineForLimit
} from '../src/main/services/codexSessionWatcher'

describe('CodexSessionLimitWatcher', () => {
  const tmpDirs: string[] = []
  const watchers: CodexSessionLimitWatcher[] = []

  function makeTodaySessionsDir(): { root: string; dayDir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sessions-'))
    tmpDirs.push(root)
    const now = new Date()
    const y = String(now.getFullYear())
    const m = String(now.getMonth() + 1).padStart(2, '0')
    const d = String(now.getDate()).padStart(2, '0')
    const dayDir = path.join(root, y, m, d)
    fs.mkdirSync(dayDir, { recursive: true })
    return { root, dayDir }
  }

  afterEach(() => {
    for (const w of watchers.splice(0)) w.stop()
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses token_count rate_limits hitting threshold or rate_limit_reached_type', () => {
    const below = JSON.stringify({
      timestamp: '2026-12-20T06:01:59.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 94.0 },
          secondary: { used_percent: 15.0 },
          rate_limit_reached_type: null
        }
      }
    })
    expect(parseCodexSessionLineForLimit(below, 95)).toBeNull()

    const hit = JSON.stringify({
      timestamp: '2026-12-20T06:02:20.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 95.0 },
          secondary: { used_percent: 15.0 },
          rate_limit_reached_type: null
        }
      }
    })
    const sig = parseCodexSessionLineForLimit(hit, 95)
    expect(sig).not.toBeNull()
    expect(sig?.usedPercent).toBe(95)

    const reachedFlag = JSON.stringify({
      timestamp: '2026-12-20T06:04:41.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 80.0 },
          rate_limit_reached_type: 'primary'
        }
      }
    })
    expect(parseCodexSessionLineForLimit(reachedFlag, 95)?.reason).toContain('primary')
  })

  it('parses error / turn_aborted limit messages', () => {
    const errLine = JSON.stringify({
      timestamp: '2026-12-20T06:05:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'error',
        message: 'You have hit your usage limit (HTTP 429 usage_limit_reached)'
      }
    })
    const sig = parseCodexSessionLineForLimit(errLine, 95)
    expect(sig).not.toBeNull()
    expect(sig?.usedPercent).toBe(100)
    expect(sig?.reason).toContain('usage limit')
  })

  it('ignores historical lines before start, detects newly appended lines across partial chunks, and ignores pre-switch timestamps', async () => {
    const { root, dayDir } = makeTodaySessionsDir()
    const file = path.join(dayDir, 'rollout-test.jsonl')
    const baseMs = Date.now()
    const oldLine = JSON.stringify({
      timestamp: new Date(baseMs - 60_000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 100.0 } }
      }
    })
    fs.writeFileSync(file, oldLine + '\n', 'utf-8')

    const detected: any[] = []
    const watcher = new CodexSessionLimitWatcher({
      sessionsDir: root,
      getThresholdPercent: () => 95,
      onLimitDetected: (sig) => {
        detected.push(sig)
      },
      pollIntervalMs: 60_000,
      debounceMs: 50,
      cooldownMs: 0
    })
    watchers.push(watcher)
    watcher.start(baseMs)

    // Historical line must not fire
    watcher.scanRecentFiles()
    await new Promise((r) => setTimeout(r, 80))
    expect(detected).toHaveLength(0)

    // Append a new 96% event split across two writes (partial JSON line)
    const freshLine = JSON.stringify({
      timestamp: new Date(baseMs + 2000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 96.0 } }
      }
    })
    const mid = Math.floor(freshLine.length / 2)
    fs.appendFileSync(file, freshLine.slice(0, mid), 'utf-8')
    watcher.scanFile(file)
    await new Promise((r) => setTimeout(r, 80))
    expect(detected).toHaveLength(0)

    fs.appendFileSync(file, freshLine.slice(mid) + '\n', 'utf-8')
    watcher.scanFile(file)
    await new Promise((r) => setTimeout(r, 100))
    expect(detected).toHaveLength(1)
    expect(detected[0].usedPercent).toBe(96)

    // Mark switched at baseMs + 10_000; an event with timestamp baseMs + 5_000 must be ignored
    watcher.markSwitchedNow(baseMs + 10_000)
    const staleTrailingLine = JSON.stringify({
      timestamp: new Date(baseMs + 5000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 100.0 } }
      }
    })
    fs.appendFileSync(file, staleTrailingLine + '\n', 'utf-8')
    watcher.scanFile(file)
    await new Promise((r) => setTimeout(r, 100))
    expect(detected).toHaveLength(1)
  })
})
