import fs from 'fs'
import path from 'path'
import { getAppDataDir } from './settings'

export type ActivityLogCategory =
  | 'system'
  | 'autologin'
  | 'twofactor'
  | 'emailchange'
  | 'workspace'
  | 'autoheal'
  | 'codex'

export interface ActivityLogEntry {
  id: string
  timestamp: string
  category: ActivityLogCategory
  email?: string
  message: string
  level: 'info' | 'success' | 'error'
}

const MAX_MEMORY_ENTRIES = 1200
const COMPACT_TRIGGER_LINES = 2500
const COMPACT_KEEP_LINES = 2000

export class ActivityLogStore {
  private loaded = false
  private entries: ActivityLogEntry[] = []
  private lineCount = 0
  private customFilePath?: string

  constructor(customFilePath?: string) {
    this.customFilePath = customFilePath
  }

  private getFilePath(): string {
    return this.customFilePath || path.join(getAppDataDir(), 'activity-logs.jsonl')
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      const filePath = this.getFilePath()
      if (!fs.existsSync(filePath)) return
      const raw = fs.readFileSync(filePath, 'utf-8')
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
      this.lineCount = lines.length
      const parsed: ActivityLogEntry[] = []
      const sliceStart = Math.max(0, lines.length - MAX_MEMORY_ENTRIES)
      for (let i = sliceStart; i < lines.length; i++) {
        try {
          const item = JSON.parse(lines[i]) as ActivityLogEntry
          if (item && typeof item.message === 'string') {
            parsed.push(item)
          }
        } catch {
          // Bỏ qua dòng hỏng nếu có
        }
      }
      this.entries = parsed
    } catch (err) {
      console.warn('[ActivityLog] Failed to load persisted logs:', err)
    }
  }

  private compactFileIfNeeded(): void {
    if (this.lineCount < COMPACT_TRIGGER_LINES) return
    try {
      const filePath = this.getFilePath()
      if (!fs.existsSync(filePath)) return
      const lines = fs
        .readFileSync(filePath, 'utf-8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
      const kept = lines.slice(-COMPACT_KEEP_LINES)
      fs.writeFileSync(filePath, kept.join('\n') + '\n', 'utf-8')
      this.lineCount = kept.length
    } catch {
      // Non-fatal
    }
  }

  public append(entry: Omit<ActivityLogEntry, 'id' | 'timestamp'> & { id?: string; timestamp?: string }): ActivityLogEntry {
    this.ensureLoaded()
    const cleanMsg = String(entry.message || '').trim()
    const item: ActivityLogEntry = {
      id: entry.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      category: entry.category,
      email: entry.email ? String(entry.email).trim() : undefined,
      message: cleanMsg,
      level: entry.level
    }

    if (!item.message) return item

    this.entries.push(item)
    if (this.entries.length > MAX_MEMORY_ENTRIES) {
      this.entries = this.entries.slice(-MAX_MEMORY_ENTRIES)
    }

    try {
      const filePath = this.getFilePath()
      const dir = path.dirname(filePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      fs.appendFileSync(filePath, JSON.stringify(item) + '\n', 'utf-8')
      this.lineCount++
      this.compactFileIfNeeded()
    } catch (err) {
      console.warn('[ActivityLog] Failed to append log:', err)
    }

    return item
  }

  public list(options?: { limit?: number; category?: string }): ActivityLogEntry[] {
    this.ensureLoaded()
    const limit = Math.max(1, Math.min(MAX_MEMORY_ENTRIES, Number(options?.limit || 500)))
    let result = this.entries
    if (options?.category && options.category !== 'all') {
      const cat = options.category
      result = result.filter((e) =>
        cat === 'system' ? e.category === 'system' || e.category === 'codex' : e.category === cat
      )
    }
    return result.slice(-limit)
  }

  public clear(): void {
    this.loaded = true
    this.entries = []
    this.lineCount = 0
    try {
      const filePath = this.getFilePath()
      if (fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, '', 'utf-8')
      }
    } catch (err) {
      console.warn('[ActivityLog] Failed to clear log file:', err)
    }
  }
}

export const activityLogStore = new ActivityLogStore()

/**
 * Tự động ghi các sự kiện realtime (SSE/IPC) vào kho log bền vững trên đĩa.
 */
export function recordActivityEvent(channel: string, data: any): ActivityLogEntry | null {
  if (!data || typeof data !== 'object') return null

  switch (channel) {
    case 'autologin:progress':
      if (!data.step) return null
      return activityLogStore.append({
        category: 'autologin',
        email: data.email,
        message: String(data.step),
        level: data.status === 'ok' ? 'success' : data.status === 'failed' ? 'error' : 'info'
      })

    case 'twofactor:progress':
      if (!data.step) return null
      return activityLogStore.append({
        category: 'twofactor',
        email: data.email,
        message: String(data.step),
        level: data.status === 'ok' ? 'success' : data.status === 'failed' ? 'error' : 'info'
      })

    case 'accounts:reloginProgress':
      if (!data.step) return null
      return activityLogStore.append({
        category: 'autologin',
        email: data.email,
        message: String(data.step),
        level: 'info'
      })

    case 'codex:switched':
      if (!data.email) return null
      return activityLogStore.append({
        category: 'codex',
        email: data.email,
        message: data.message
          ? String(data.message)
          : `Đã chuyển tài khoản Codex CLI sang ${data.email}`,
        level: 'success',
        timestamp: typeof data.time === 'string' ? data.time : undefined
      })

    case 'codex:log':
      if (!data.message) return null
      return activityLogStore.append({
        category: 'codex',
        email: data.email,
        message: String(data.message),
        level: data.level || 'info',
        timestamp: typeof data.time === 'string' ? data.time : undefined
      })

    case 'emailchange:progress':
      if (!data.step) return null
      return activityLogStore.append({
        category: 'emailchange',
        email: data.email,
        message: String(data.step),
        level: data.status === 'ok' ? 'success' : data.status === 'failed' ? 'error' : 'info'
      })

    case 'workspace:progress':
      if (!data.message) return null
      return activityLogStore.append({
        category: 'workspace',
        email: data.email,
        message: String(data.message),
        level: data.level || 'info',
        timestamp: typeof data.time === 'string' ? data.time : undefined
      })

    case 'tokenRefresher:log':
      if (!data.message) return null
      return activityLogStore.append({
        category: 'autoheal',
        email: data.email,
        message: String(data.message),
        level: data.level || 'info',
        timestamp: typeof data.time === 'string' ? data.time : undefined
      })

    default:
      return null
  }
}
