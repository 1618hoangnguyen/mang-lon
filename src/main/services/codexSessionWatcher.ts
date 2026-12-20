import fs from 'fs'
import os from 'os'
import path from 'path'

export interface CodexSessionLimitSignal {
  filePath: string
  timestamp: string
  usedPercent?: number
  reason: string
}

export interface CodexSessionWatcherOptions {
  sessionsDir?: string
  getThresholdPercent: () => number
  onLimitDetected: (signal: CodexSessionLimitSignal) => void | Promise<void>
  pollIntervalMs?: number
  debounceMs?: number
  cooldownMs?: number
}

const LIMIT_ERROR_REGEX =
  /(usage_limit_reached|rate_limit_exceeded|hit your usage limit|usage limit|too many requests|\b429\b)/i

export function parseCodexSessionLineForLimit(
  line: string,
  thresholdPercent: number
): Omit<CodexSessionLimitSignal, 'filePath'> | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  const lower = trimmed.toLowerCase()
  if (
    !lower.includes('rate_limits') &&
    !lower.includes('usage_limit') &&
    !lower.includes('rate_limit') &&
    !lower.includes('usage limit') &&
    !lower.includes('too many requests') &&
    !lower.includes('429')
  ) {
    return null
  }

  let parsed: any
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object') return null
  const timestamp =
    typeof parsed.timestamp === 'string' && parsed.timestamp.trim()
      ? parsed.timestamp
      : new Date().toISOString()

  const payload = parsed.payload
  if (parsed.type === 'event_msg' && payload && typeof payload === 'object') {
    if (payload.type === 'token_count' && payload.rate_limits && typeof payload.rate_limits === 'object') {
      const rl = payload.rate_limits
      const primaryUsed = Number(rl.primary?.used_percent ?? rl.primary?.usedPercent)
      const secondaryUsed = Number(rl.secondary?.used_percent ?? rl.secondary?.usedPercent)
      const maxUsed = Math.max(
        Number.isFinite(primaryUsed) ? primaryUsed : -1,
        Number.isFinite(secondaryUsed) ? secondaryUsed : -1
      )
      const reachedType = rl.rate_limit_reached_type ?? rl.rateLimitReachedType
      if (Boolean(reachedType) || (maxUsed >= 0 && maxUsed >= thresholdPercent)) {
        const pct = maxUsed >= 0 ? Math.round(maxUsed * 10) / 10 : 100
        return {
          timestamp,
          usedPercent: pct,
          reason: reachedType
            ? `Codex báo chạm limit (${String(reachedType)}, đã dùng ${pct}%)`
            : `Codex báo quota chạm ${pct}% (>= ngưỡng ${thresholdPercent}%)`
        }
      }
      return null
    }

    const pType = String(payload.type || '').toLowerCase()
    if (
      pType.includes('error') ||
      pType === 'turn_aborted' ||
      pType === 'warning' ||
      payload.error
    ) {
      const errText = [
        typeof payload.message === 'string' ? payload.message : '',
        typeof payload.reason === 'string' ? payload.reason : '',
        typeof payload.error === 'string' ? payload.error : '',
        typeof payload.error?.message === 'string' ? payload.error.message : '',
        typeof payload.error?.code === 'string' ? payload.error.code : ''
      ]
        .filter(Boolean)
        .join(' ')
        .trim()

      if (errText && LIMIT_ERROR_REGEX.test(errText)) {
        return {
          timestamp,
          usedPercent: 100,
          reason: `Codex báo lỗi limit: ${errText.slice(0, 140)}`
        }
      }
    }
  }

  return null
}

function getCandidateDateDirs(sessionsDir: string, now = new Date()): string[] {
  const dirs = new Set<string>()
  const addDate = (d: Date, useUtc: boolean) => {
    const y = String(useUtc ? d.getUTCFullYear() : d.getFullYear())
    const m = String((useUtc ? d.getUTCMonth() : d.getMonth()) + 1).padStart(2, '0')
    const day = String(useUtc ? d.getUTCDate() : d.getDate()).padStart(2, '0')
    dirs.add(path.join(sessionsDir, y, m, day))
  }
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  addDate(now, false)
  addDate(now, true)
  addDate(yesterday, false)
  addDate(yesterday, true)
  return [...dirs]
}

interface FileCursor {
  offset: number
  remainder: string
}

const MAX_INITIAL_UNSEEN_BYTES = 64 * 1024

export class CodexSessionLimitWatcher {
  private sessionsDir: string
  private running = false
  private watcher: fs.FSWatcher | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private debounceTimer: NodeJS.Timeout | null = null
  private fileStates = new Map<string, FileCursor>()
  private ignoreBeforeMs = 0
  private lastTriggeredAtMs = 0
  private pendingSignal: CodexSessionLimitSignal | null = null
  private pollIntervalMs: number
  private debounceMs: number
  private cooldownMs: number

  constructor(private options: CodexSessionWatcherOptions) {
    this.sessionsDir = options.sessionsDir || path.join(os.homedir(), '.codex', 'sessions')
    this.pollIntervalMs = Math.max(500, options.pollIntervalMs ?? 5000)
    this.debounceMs = Math.max(50, options.debounceMs ?? 400)
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 15000)
  }

  public isRunning(): boolean {
    return this.running
  }

  public markSwitchedNow(nowMs = Date.now()): void {
    this.ignoreBeforeMs = Math.max(this.ignoreBeforeMs, nowMs)
    this.pendingSignal = null
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  public start(nowMs = Date.now()): void {
    if (this.running) return
    this.running = true
    this.ignoreBeforeMs = nowMs
    this.seedExistingFiles()
    this.tryAttachFsWatch()

    this.pollTimer = setInterval(() => {
      if (!this.watcher) this.tryAttachFsWatch()
      this.scanRecentFiles()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  public stop(): void {
    this.running = false
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {}
      this.watcher = null
    }
    this.pendingSignal = null
    this.fileStates.clear()
  }

  private tryAttachFsWatch(): void {
    if (this.watcher || !fs.existsSync(this.sessionsDir)) return
    try {
      this.watcher = fs.watch(this.sessionsDir, { recursive: true }, (_eventType, filename) => {
        if (!this.running || !filename) return
        const name = String(filename)
        if (!name.toLowerCase().endsWith('.jsonl')) return
        const fullPath = path.join(this.sessionsDir, name)
        this.scanFile(fullPath)
      })
      this.watcher.on('error', () => {
        try {
          this.watcher?.close()
        } catch {}
        this.watcher = null
      })
    } catch {
      this.watcher = null
    }
  }

  private listRecentRolloutFiles(): string[] {
    const found: string[] = []
    for (const dir of getCandidateDateDirs(this.sessionsDir)) {
      if (!fs.existsSync(dir)) continue
      try {
        for (const entry of fs.readdirSync(dir)) {
          if (entry.endsWith('.jsonl')) {
            found.push(path.join(dir, entry))
          }
        }
      } catch {
        // Ignore transient directory errors
      }
    }
    return found
  }

  private seedExistingFiles(): void {
    for (const filePath of this.listRecentRolloutFiles()) {
      try {
        const stat = fs.statSync(filePath)
        this.fileStates.set(filePath, { offset: stat.size, remainder: '' })
      } catch {
        // File vanished
      }
    }
  }

  public scanRecentFiles(): void {
    if (!this.running) return
    const files = this.listRecentRolloutFiles()
    const seen = new Set(files)
    for (const tracked of this.fileStates.keys()) {
      if (!seen.has(tracked) && !fs.existsSync(tracked)) {
        this.fileStates.delete(tracked)
      }
    }
    for (const filePath of files) {
      this.scanFile(filePath)
    }
  }

  public scanFile(filePath: string): void {
    if (!this.running) return
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      this.fileStates.delete(filePath)
      return
    }
    if (!stat.isFile()) return

    let state = this.fileStates.get(filePath)
    if (!state) {
      // File mới xuất hiện sau khi watcher chạy: đọc từ đầu (hoặc 64KB cuối nếu file đã lớn sẵn)
      const startOffset = stat.size > MAX_INITIAL_UNSEEN_BYTES ? stat.size - MAX_INITIAL_UNSEEN_BYTES : 0
      state = { offset: startOffset, remainder: '' }
      this.fileStates.set(filePath, state)
    }

    if (stat.size < state.offset) {
      state.offset = 0
      state.remainder = ''
    }
    if (stat.size === state.offset) return

    const bytesToRead = stat.size - state.offset
    const buf = Buffer.alloc(bytesToRead)
    let fd: number | null = null
    try {
      fd = fs.openSync(filePath, 'r')
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, state.offset)
      state.offset += bytesRead
      if (bytesRead <= 0) return

      const chunk = state.remainder + buf.subarray(0, bytesRead).toString('utf-8')
      const lines = chunk.split(/\r?\n/)
      state.remainder = lines.pop() || ''

      const threshold = Math.max(50, Math.min(100, Number(this.options.getThresholdPercent() || 95)))
      let matchedSignal: CodexSessionLimitSignal | null = null

      for (const line of lines) {
        const hit = parseCodexSessionLineForLimit(line, threshold)
        if (!hit) continue
        const hitTs = Date.parse(hit.timestamp)
        if (Number.isFinite(hitTs) && hitTs < this.ignoreBeforeMs) continue
        matchedSignal = { ...hit, filePath }
      }

      if (matchedSignal) {
        this.queueSignal(matchedSignal)
      }
    } catch {
      // Non-fatal: file may be locked or rotated mid-read
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
  }

  private queueSignal(signal: CodexSessionLimitSignal): void {
    const now = Date.now()
    if (now - this.lastTriggeredAtMs < this.cooldownMs) return
    this.pendingSignal = signal
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      const sig = this.pendingSignal
      this.pendingSignal = null
      if (!sig || !this.running) return
      const fireTime = Date.now()
      if (fireTime - this.lastTriggeredAtMs < this.cooldownMs) return
      this.lastTriggeredAtMs = fireTime
      Promise.resolve(this.options.onLimitDetected(sig)).catch((err) => {
        console.warn('[CodexSessionWatcher] Callback error:', err?.message || err)
      })
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }
}
