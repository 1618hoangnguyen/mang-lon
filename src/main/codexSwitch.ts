import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFile } from 'child_process'
import { Account } from './store/models'

export interface CodexAuthJson {
  OPENAI_API_KEY: string | null
  tokens: {
    id_token: string
    access_token: string
    refresh_token: string
    account_id: string
  }
  last_refresh: string
}

export interface PaseoAgentSummary {
  id: string
  shortId?: string
  name?: string
  provider?: string
  status?: string
  updatedAt?: string
  archivedAt?: string | null
}

const DEFAULT_PASEO_RESUME_PROMPT =
  'Tài khoản Codex vừa được tự động chuyển sang tài khoản mới do chạm ngưỡng quota. Hãy kiểm tra lại trạng thái hiện tại và tiếp tục hoàn thành công việc đang làm dở.'

const RECENT_ERROR_WINDOW_MS = 6 * 60 * 1000
const MAX_RESUME_AGENTS = 10

export function getCodexAuthPath(): string {
  const home = os.homedir()
  return path.join(home, '.codex', 'auth.json')
}

export async function useAccountForCodex(
  account: Account
): Promise<{ success: boolean; backupPath?: string; error?: string }> {
  try {
    if (!account.tokens?.accessToken) {
      return { success: false, error: 'Tài khoản chưa có access token' }
    }
    if (account.tokens.webOnly) {
      return {
        success: false,
        error: 'Tài khoản chỉ có session web (dính phone verify), không dùng được cho Codex'
      }
    }

    const authPath = getCodexAuthPath()
    const codexDir = path.dirname(authPath)

    if (!fs.existsSync(codexDir)) {
      fs.mkdirSync(codexDir, { recursive: true })
    }

    let backupPath: string | undefined

    // Sao lưu file cũ nếu đã tồn tại
    if (fs.existsSync(authPath)) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      backupPath = path.join(codexDir, `auth.json.bak-${timestamp}`)
      fs.copyFileSync(authPath, backupPath)
    }

    const content: CodexAuthJson = {
      OPENAI_API_KEY: null,
      tokens: {
        id_token: account.tokens.idToken || '',
        access_token: account.tokens.accessToken,
        refresh_token: account.tokens.refreshToken || '',
        account_id: account.chatgptAccountId || ''
      },
      last_refresh: account.tokens.lastRefresh || new Date().toISOString()
    }

    // Ghi atomic
    const tmpPath = `${authPath}.tmp.${Date.now()}`
    fs.writeFileSync(tmpPath, JSON.stringify(content, null, 2), 'utf-8')
    fs.renameSync(tmpPath, authPath)

    return { success: true, backupPath }
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  }
}

export function getCurrentCodexEmail(): string | null {
  try {
    const authPath = getCodexAuthPath()
    if (!fs.existsSync(authPath)) return null
    const raw = fs.readFileSync(authPath, 'utf-8')
    const parsed = JSON.parse(raw)
    const at = parsed.tokens?.access_token
    if (at && typeof at === 'string') {
      const parts = at.split('.')
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf-8'))
        return payload.email || payload['https://api.openai.com/profile']?.email || null
      }
    }
  } catch {
    return null
  }
  return null
}

export function isCodexAppServerProcess(name: string, commandLine?: string | null): boolean {
  const n = (name || '').trim().toLowerCase()
  if (n !== 'codex.exe' && n !== 'codex') return false
  const cmd = (commandLine || '').toLowerCase()
  return /\bapp-server\b/.test(cmd)
}

export function extractPaseoAgentIdFromCommandLine(commandLine?: string | null): string | null {
  if (!commandLine) return null
  const match = commandLine.match(/PASEO_AGENT_ID\s*=\s*\\?"?([A-Za-z0-9_-]{6,128})\\?"?/)
  return match ? match[1] : null
}

/**
 * Chỉ chọn các agent Codex trong Paseo đang thực sự làm việc (`running`)
 * hoặc vừa dừng vì lỗi/ngắt trong vài phút gần nhất (vd: chạm limit 100% trước khi kịp switch).
 * Không bao giờ đánh thức các agent `idle`/`closed` hay agent của provider khác.
 */
export function selectPaseoCodexAgentsToResume(
  agents: PaseoAgentSummary[],
  nowMs = Date.now(),
  recentErrorWindowMs = RECENT_ERROR_WINDOW_MS
): PaseoAgentSummary[] {
  const seen = new Set<string>()
  const picked: PaseoAgentSummary[] = []

  for (const agent of agents) {
    const id = String(agent?.id || '').trim()
    if (!id || seen.has(id)) continue
    if (agent.archivedAt) continue

    const provider = String(agent.provider || '').trim().toLowerCase()
    if (!provider.startsWith('codex')) continue

    const status = String(agent.status || '').trim().toLowerCase()
    const isRunning = status === 'running'
    const isRecentError =
      (status === 'error' || status === 'interrupted' || status === 'failed') &&
      Boolean(agent.updatedAt) &&
      nowMs - Date.parse(agent.updatedAt!) <= recentErrorWindowMs

    if (!isRunning && !isRecentError) continue

    seen.add(id)
    picked.push(agent)
    if (picked.length >= MAX_RESUME_AGENTS) break
  }

  return picked
}

function resolvePaseoCliBinDir(): string | null {
  if (process.platform !== 'win32') return null
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Paseo', 'resources', 'bin'),
    path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
      'Programs',
      'Paseo',
      'resources',
      'bin'
    )
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'paseo.cmd'))) {
      return dir
    }
  }
  return null
}

export function mergePathIntoEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraDir: string | null
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  // Xoá PASEO_AGENT_ID nếu có để CLI luôn chạy dưới tư cách người dùng cục bộ
  delete env.PASEO_AGENT_ID
  if (!extraDir) return env

  // Trên Windows (đặc biệt khi mở từ Explorer), biến môi trường thường là `Path` thay vì `PATH`.
  // Tạo thêm key `PATH` song song sẽ ghi đè `Path` trong CreateProcess và làm mất System32 (`spawn cmd.exe ENOENT`).
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const current = env[pathKey] || ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const parts = current
    .split(sep)
    .map((p) => p.trim())
    .filter(Boolean)
  const hasDir = parts.some((p) =>
    process.platform === 'win32' ? p.toLowerCase() === extraDir.toLowerCase() : p === extraDir
  )
  if (!hasDir) {
    env[pathKey] = current ? `${extraDir}${sep}${current}` : extraDir
  }
  return env
}

function runPaseoCli(
  args: string[],
  timeoutMs = 15000
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  const extraBinDir = resolvePaseoCliBinDir()
  const env = mergePathIntoEnv(process.env, extraBinDir)

  const command =
    process.platform === 'win32'
      ? process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
      : 'paseo'
  const finalArgs = process.platform === 'win32' ? ['/d', '/c', 'paseo.cmd', ...args] : args

  return new Promise((resolve) => {
    execFile(
      command,
      finalArgs,
      { timeout: timeoutMs, windowsHide: true, env, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            stdout: String(stdout || ''),
            error: String(stderr || err.message || err).trim()
          })
          return
        }
        resolve({ ok: true, stdout: String(stdout || '') })
      }
    )
  })
}

export async function listPaseoAgents(): Promise<{
  agents: PaseoAgentSummary[]
  error?: string
}> {
  const res = await runPaseoCli(['ls', '-g', '--background', '--json'], 12000)
  if (!res.ok) return { agents: [], error: res.error || 'paseo ls thất bại' }
  if (!res.stdout.trim()) return { agents: [] }
  try {
    const startIdx = res.stdout.indexOf('[')
    const jsonText = startIdx >= 0 ? res.stdout.slice(startIdx) : res.stdout
    const parsed = JSON.parse(jsonText)
    return { agents: Array.isArray(parsed) ? (parsed as PaseoAgentSummary[]) : [] }
  } catch (err: any) {
    return { agents: [], error: `Không đọc được JSON từ paseo ls: ${err?.message || String(err)}` }
  }
}

export async function resumePaseoCodexAgents(
  agentIds: string[],
  prompt = DEFAULT_PASEO_RESUME_PROMPT
): Promise<{ resumed: number; resumedIds: string[]; failed: number; error?: string }> {
  const ids = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))].slice(
    0,
    MAX_RESUME_AGENTS
  )
  if (ids.length === 0) return { resumed: 0, resumedIds: [], failed: 0 }

  // Ghi prompt ra file UTF-8 tạm để tránh mọi lỗi encoding tiếng Việt / escape dấu ngoặc trên Windows cmd.exe
  const promptFile = path.join(
    os.tmpdir(),
    `codex-paseo-resume-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`
  )
  let resumed = 0
  let failed = 0
  const resumedIds: string[] = []
  let lastError: string | undefined

  try {
    fs.writeFileSync(promptFile, prompt, 'utf-8')
    for (const id of ids) {
      const res = await runPaseoCli(
        ['send', id, '--behavior', 'interrupt', '--no-wait', '--prompt-file', promptFile],
        15000
      )
      if (res.ok) {
        resumed++
        resumedIds.push(id)
      } else {
        failed++
        lastError = res.error || `send ${id} failed`
        console.warn(`[CodexSwitch] Không thể gọi dậy Paseo agent ${id}:`, res.error)
      }
    }
  } catch (err: any) {
    failed += Math.max(0, ids.length - resumed - failed)
    lastError = err?.message || String(err)
    console.warn('[CodexSwitch] Lỗi khi gọi dậy Paseo agents:', err?.message || err)
  } finally {
    try {
      if (fs.existsSync(promptFile)) fs.unlinkSync(promptFile)
    } catch {}
  }

  return { resumed, resumedIds, failed, error: lastError }
}

export interface RestartCodexOptions {
  resumePaseo?: boolean
  resumePrompt?: string
  resumeDelayMs?: number
}

export interface RestartCodexResult {
  restarted: number
  resumed?: number
  resumedIds?: string[]
  resumeError?: string
  error?: string
}

async function stopCodexAppServerProcesses(): Promise<{ restarted: number; error?: string }> {
  if (process.platform === 'win32') {
    const psScript = [
      '$procs = Get-CimInstance Win32_Process -Filter "Name = \'codex.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match \'\\bapp-server\\b\' }',
      '$count = 0',
      'foreach ($p in $procs) {',
      '  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $count++ } catch {}',
      '}',
      'Write-Output $count'
    ].join('; ')

    return await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 10000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve({ restarted: 0, error: err.message })
            return
          }
          const num = parseInt(String(stdout || '').trim().split(/\r?\n/).pop() || '0', 10)
          resolve({ restarted: Number.isFinite(num) ? num : 0 })
        }
      )
    })
  }

  return await new Promise((resolve) => {
    execFile('pkill', ['-f', 'codex.*app-server'], { timeout: 5000 }, (err) => {
      if (err && (err as any).code !== 1) {
        resolve({ restarted: 0, error: err.message })
        return
      }
      resolve({ restarted: err ? 0 : 1 })
    })
  })
}

/**
 * Dừng các tiến trình `codex app-server` đang chạy (ví dụ do Paseo/IDE spawn)
 * để lượt chat tiếp theo tự spawn lại với `~/.codex/auth.json` mới.
 * Khi bật `resumePaseo`, tự động gọi dậy các phiên Codex đang chạy trong Paseo để làm tiếp.
 * Không đụng vào Paseo, Codex Auto Login, sandbox service hay Codex CLI mở tay trong terminal.
 */
export async function restartRunningCodexAppServers(
  options: RestartCodexOptions = {}
): Promise<RestartCodexResult> {
  let targetsToResume: PaseoAgentSummary[] = []
  let resumeError: string | undefined
  if (options.resumePaseo) {
    try {
      const listed = await listPaseoAgents()
      if (listed.error) resumeError = listed.error
      targetsToResume = selectPaseoCodexAgentsToResume(listed.agents)
    } catch (err: any) {
      resumeError = err?.message || String(err)
      targetsToResume = []
    }
  }

  const stopRes = await stopCodexAppServerProcesses()

  if (!options.resumePaseo || targetsToResume.length === 0) {
    return {
      restarted: stopRes.restarted,
      resumed: 0,
      resumedIds: [],
      resumeError,
      error: stopRes.error
    }
  }

  // Chờ Paseo nhận tín hiệu process exit sạch trước khi gửi follow-up mở app-server mới
  const delayMs = options.resumeDelayMs ?? (stopRes.restarted > 0 ? 1500 : 300)
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs))
  }

  const resumeRes = await resumePaseoCodexAgents(
    targetsToResume.map((a) => a.id),
    options.resumePrompt || DEFAULT_PASEO_RESUME_PROMPT
  )

  return {
    restarted: stopRes.restarted,
    resumed: resumeRes.resumed,
    resumedIds: resumeRes.resumedIds,
    resumeError: resumeRes.error || resumeError,
    error: stopRes.error
  }
}
