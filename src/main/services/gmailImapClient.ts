import tls from 'tls'

export interface GmailImapConfig {
  email?: string
  appPassword?: string
  host?: string
  port?: number
}

export interface ImapFetchedMessage {
  uid: number
  internalDateMs: number
  raw: string
}

const DEFAULT_IMAP_HOST = 'imap.gmail.com'
const DEFAULT_IMAP_PORT = 993
const MAX_FETCH_MESSAGES = 20

export function isGmailImapConfigured(config?: GmailImapConfig | null): boolean {
  return Boolean(config?.email?.trim() && config?.appPassword?.replace(/\s+/g, '').trim())
}

function escapeImapString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function formatImapDate(d: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec'
  ]
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${day}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`
}

/**
 * Chuẩn hoá địa chỉ để so khớp: giữ nguyên `+alias` (để không nhầm seat1 với seat2),
 * nhưng coi dấu chấm ở phần tên của gmail.com / googlemail.com là tương đương.
 */
export function normalizeEmailForMatch(email: string): string {
  const clean = String(email || '').trim().toLowerCase()
  const atIdx = clean.indexOf('@')
  if (atIdx <= 0) return clean
  let local = clean.slice(0, atIdx)
  let domain = clean.slice(atIdx + 1)
  if (domain === 'googlemail.com') domain = 'gmail.com'
  if (domain === 'gmail.com') {
    const plusIdx = local.indexOf('+')
    if (plusIdx >= 0) {
      local = local.slice(0, plusIdx).replace(/\./g, '') + local.slice(plusIdx)
    } else {
      local = local.replace(/\./g, '')
    }
  }
  return `${local}@${domain}`
}

function unfoldHeaders(headerBlock: string): string {
  return headerBlock.replace(/\r?\n[ \t]+/g, ' ')
}

export function extractHeaderValue(rawEmail: string, headerName: string): string {
  const splitIdx = rawEmail.search(/\r?\n\r?\n/)
  const headerBlock = unfoldHeaders(splitIdx >= 0 ? rawEmail.slice(0, splitIdx) : rawEmail)
  const regex = new RegExp(`^${headerName}:\\s*(.*)$`, 'gim')
  const values: string[] = []
  let m: RegExpExecArray | null
  while ((m = regex.exec(headerBlock)) !== null) {
    if (m[1]?.trim()) values.push(m[1].trim())
  }
  return values.join(', ')
}

function decodeMimeHeaderWords(value: string): string {
  return value.replace(
    /=\?([^?]+)\?([QB])\?([^?]*)\?=/gi,
    (_full, _charset: string, enc: string, text: string) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(text, 'base64').toString('utf-8')
        }
        const bytes: number[] = []
        const q = text.replace(/_/g, ' ')
        for (let i = 0; i < q.length; i++) {
          if (q[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(q.slice(i + 1, i + 3))) {
            bytes.push(parseInt(q.slice(i + 1, i + 3), 16))
            i += 2
          } else {
            bytes.push(q.charCodeAt(i))
          }
        }
        return Buffer.from(bytes).toString('utf-8')
      } catch {
        return text
      }
    }
  )
}

export function decodeQuotedPrintable(input: string): string {
  const soft = String(input || '').replace(/=\r?\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < soft.length; i++) {
    if (soft[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      const code = soft.charCodeAt(i)
      if (code < 128) {
        bytes.push(code)
      } else {
        for (const b of Buffer.from(soft[i], 'utf-8')) bytes.push(b)
      }
    }
  }
  return Buffer.from(bytes).toString('utf-8')
}

function decodeBase64Safe(input: string): string {
  try {
    const cleaned = String(input || '').replace(/[^A-Za-z0-9+/=]/g, '')
    if (!cleaned || cleaned.length < 8) return ''
    return Buffer.from(cleaned, 'base64').toString('utf-8')
  } catch {
    return ''
  }
}

function cleanHtml(input: string): string {
  return String(input || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li|td)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function isFromOpenAi(fromHeader: string): boolean {
  return /@([a-z0-9-]+\.)*(openai|chatgpt)\.com>?\s*$/i.test(String(fromHeader || '').trim())
}

export function emailMatchesRecipient(rawEmail: string, targetEmail: string): boolean {
  const targetNorm = normalizeEmailForMatch(targetEmail)
  if (!targetNorm) return false

  const headerFields = ['To', 'Delivered-To', 'X-Original-To', 'Envelope-To', 'X-Forwarded-To', 'Cc']
  const found = new Set<string>()
  for (const field of headerFields) {
    const val = extractHeaderValue(rawEmail, field)
    if (!val) continue
    for (const m of val.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
      found.add(normalizeEmailForMatch(m[0]))
    }
  }
  return found.has(targetNorm)
}

function extractAllTextFromEmail(rawEmail: string): { rawBody: string; cleanedText: string } {
  const raw = String(rawEmail || '')
  const splitIdx = raw.search(/\r?\n\r?\n/)
  const headers = splitIdx >= 0 ? raw.slice(0, splitIdx) : ''
  const body = splitIdx >= 0 ? raw.slice(splitIdx + 2) : raw
  const parts: string[] = []

  if (/Content-Transfer-Encoding:\s*base64/i.test(headers) && !/multipart\//i.test(headers)) {
    const dec = decodeBase64Safe(body)
    if (dec) parts.push(dec)
  } else if (
    /Content-Transfer-Encoding:\s*quoted-printable/i.test(headers) &&
    !/multipart\//i.test(headers)
  ) {
    parts.push(decodeQuotedPrintable(body))
  }

  const b64Regex =
    /Content-Transfer-Encoding:\s*base64[\s\S]*?\r?\n\r?\n([\s\S]*?)(?:\r?\n--|$)/gi
  let match: RegExpExecArray | null
  while ((match = b64Regex.exec(raw)) !== null) {
    const dec = decodeBase64Safe(match[1])
    if (dec) parts.push(dec)
  }

  const qpRegex =
    /Content-Transfer-Encoding:\s*quoted-printable[\s\S]*?\r?\n\r?\n([\s\S]*?)(?:\r?\n--|$)/gi
  while ((match = qpRegex.exec(raw)) !== null) {
    parts.push(decodeQuotedPrintable(match[1]))
  }

  parts.push(decodeQuotedPrintable(body))
  const combined = parts.join('\n\n')
  return { rawBody: combined, cleanedText: cleanHtml(combined) }
}

/**
 * Bóc link mời Workspace từ thư gốc của OpenAI (hỗ trợ cả thư tiếng Anh và tiếng Việt,
 * quoted-printable / base64 / 7bit).
 */
export function extractOpenAiInviteLinkFromRawEmail(rawEmail: string): string | null {
  const from = extractHeaderValue(rawEmail, 'From')
  if (!isFromOpenAi(from)) return null

  const raw = String(rawEmail || '')
  const segments = raw.split(/\r?\n--[^\r\n]+/)
  for (const part of segments) {
    const idx = part.search(/\r?\n\r?\n/)
    if (idx === -1) continue
    const head = part.slice(0, idx)
    let body = part.slice(idx)
    if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(head)) {
      body = decodeQuotedPrintable(body)
    } else if (/Content-Transfer-Encoding:\s*base64/i.test(head)) {
      body = decodeBase64Safe(body)
    }
    for (const m of body.matchAll(/<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = m[1].replace(/&amp;/gi, '&').trim()
      if (
        /^https:\/\/([a-z0-9-]+\.)*(chatgpt|openai)\.com\/accept-invite\b/i.test(href) ||
        (/join\s+workspace|accept\s+invit|tham\s+gia\s+workspace|chấp\s+nhận\s+lời\s+mời/i.test(
          cleanHtml(m[2])
        ) &&
          /^https:\/\/([a-z0-9-]+\.)*(chatgpt|openai)\.com\//i.test(href))
      ) {
        return href
      }
    }
  }
  return null
}

/**
 * Bóc mã OTP 6–8 chữ số từ thư xác minh của OpenAI.
 */
export function extractOpenAiOtpFromRawEmail(rawEmail: string): string | null {
  const from = extractHeaderValue(rawEmail, 'From')
  if (!isFromOpenAi(from)) return null

  const isLikelyDate = (s: string) =>
    /^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(s)
  const subject = decodeMimeHeaderWords(extractHeaderValue(rawEmail, 'Subject'))
  const subjMatch =
    subject.match(/(?:code|otp|mã)[^0-9]{0,30}\b(\d{6,8})\b/i) || subject.match(/\b(\d{6})\b/)
  if (subjMatch && !/^0+$/.test(subjMatch[1])) return subjMatch[1]

  const { rawBody, cleanedText } = extractAllTextFromEmail(rawEmail)
  const cleanRawHtml = rawBody
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')

  const styledHtmlPatterns = [
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*class=["'][^"']*\b(?:code|otp)[^"']*["'][^>]*>[\s\r\n]*(\d{6,8})[\s\r\n]*<\//i,
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*font-size[^>]*>[\s\r\n]*(\d{6,8})[\s\r\n]*<\//i,
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*letter-spacing[^>]*>[\s\r\n]*(\d{6,8})[\s\r\n]*<\//i,
    /<(?:h[1-4]|b|strong)[^>]*>[\s\r\n]*(\d{6,8})[\s\r\n]*<\//i,
    /<(?:td|div|span|p)[^>]*>[\s\r\n]*(\d{6,8})[\s\r\n]*<\/(?:td|div|span|p)>/i
  ]
  for (const pat of styledHtmlPatterns) {
    const m = cleanRawHtml.match(pat)
    if (m && !/^0+$/.test(m[1]) && !isLikelyDate(m[1])) return m[1]
  }

  const kwMatch = cleanedText.match(
    /(?:one-time\s*verification\s*code|verification\s*code|verify\s*your\s*(?:email|account)|confirm\s*your\s*email|enter\s*this\s*code|your\s*code|use\s*this\s*code|security\s*code|confirmation\s*code|mã\s*xác\s*minh|mã\s*xác\s*nhận|mã\s*otp|otp)[^0-9]{0,300}?\b(\d{6,8})\b/i
  )
  if (kwMatch && !/^0+$/.test(kwMatch[1])) return kwMatch[1]

  for (const line of cleanedText.split(/\r?\n/).map((l) => l.trim())) {
    const m = line.match(/^(\d{6,8})$/)
    if (m && !/^0+$/.test(m[1]) && !isLikelyDate(m[1])) return m[1]
  }

  return null
}

class SimpleImapClient {
  private socket: tls.TLSSocket | null = null
  private buffer = Buffer.alloc(0)
  private tagCounter = 0
  private pendingLiteralBytes = 0
  private currentChunks: Buffer[] = []
  private waiter: {
    tag: string | null
    lines: string[]
    resolve: (res: { ok: boolean; status: string; lines: string[]; raw: Buffer }) => void
    reject: (err: Error) => void
  } | null = null

  public async connect(host: string, port: number, timeoutMs = 12000): Promise<void> {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.destroy()
        reject(new Error(`Hết thời gian kết nối tới ${host}:${port}`))
      }, timeoutMs)

      const socket = tls.connect({ host, port, servername: host }, () => {
        // Chờ dòng greeting "* OK ..." từ server
      })
      this.socket = socket

      this.waiter = {
        tag: null,
        lines: [],
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      }

      socket.on('data', (chunk: Buffer) => this.onData(chunk))
      socket.on('error', (err) => {
        clearTimeout(timer)
        const w = this.waiter
        this.waiter = null
        w?.reject(err)
      })
      socket.on('close', () => {
        clearTimeout(timer)
        const w = this.waiter
        this.waiter = null
        if (w) w.reject(new Error('Kết nối IMAP đã đóng đột ngột'))
      })
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.processBuffer()
  }

  private processBuffer(): void {
    while (this.waiter) {
      if (this.pendingLiteralBytes > 0) {
        if (this.buffer.length < this.pendingLiteralBytes) return
        const lit = this.buffer.subarray(0, this.pendingLiteralBytes)
        this.buffer = this.buffer.subarray(this.pendingLiteralBytes)
        this.pendingLiteralBytes = 0
        this.currentChunks.push(lit)
        continue
      }

      const crlfIdx = this.buffer.indexOf('\r\n')
      if (crlfIdx === -1) return

      const lineBuf = this.buffer.subarray(0, crlfIdx)
      this.buffer = this.buffer.subarray(crlfIdx + 2)
      const lineStr = lineBuf.toString('utf-8')
      this.currentChunks.push(lineBuf, Buffer.from('\r\n'))

      // Greeting ban đầu (không có tag)
      if (this.waiter.tag === null) {
        const w = this.waiter
        this.waiter = null
        const raw = Buffer.concat(this.currentChunks)
        this.currentChunks = []
        if (/^\*\s+OK\b/i.test(lineStr)) {
          w.resolve({ ok: true, status: lineStr, lines: [lineStr], raw })
        } else {
          w.reject(new Error(`IMAP server từ chối kết nối: ${lineStr}`))
        }
        return
      }

      // Kiểm tra literal {N} ở cuối dòng (RFC 3501)
      const litMatch = lineStr.match(/\{(\d+)\}$/)
      if (litMatch) {
        const size = parseInt(litMatch[1], 10)
        if (Number.isFinite(size) && size > 0) {
          this.pendingLiteralBytes = size
          this.waiter.lines.push(lineStr)
          continue
        }
      }

      this.waiter.lines.push(lineStr)
      const tagPrefix = `${this.waiter.tag} `
      if (lineStr.startsWith(tagPrefix)) {
        const w = this.waiter
        this.waiter = null
        const raw = Buffer.concat(this.currentChunks)
        this.currentChunks = []
        const rest = lineStr.slice(tagPrefix.length).trim()
        const ok = /^OK\b/i.test(rest)
        w.resolve({ ok, status: rest, lines: w.lines, raw })
        return
      }
    }
  }

  public async command(
    cmd: string,
    timeoutMs = 15000
  ): Promise<{ ok: boolean; status: string; lines: string[]; raw: Buffer }> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('IMAP socket chưa sẵn sàng')
    }
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`
    this.currentChunks = []

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter?.tag === tag) {
          this.waiter = null
        }
        reject(new Error(`IMAP lệnh "${cmd.split(' ')[0]}" quá thời gian chờ`))
      }, timeoutMs)

      this.waiter = {
        tag,
        lines: [],
        resolve: (res) => {
          clearTimeout(timer)
          resolve(res)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      }

      this.socket!.write(`${tag} ${cmd}\r\n`, 'utf-8')
    })
  }

  public async logout(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed) {
        await this.command('LOGOUT', 3000).catch(() => {})
      }
    } finally {
      this.destroy()
    }
  }

  public destroy(): void {
    this.waiter = null
    if (this.socket) {
      try {
        this.socket.destroy()
      } catch {}
      this.socket = null
    }
  }
}

function parseFetchedMessages(rawBuf: Buffer): ImapFetchedMessage[] {
  const messages: ImapFetchedMessage[] = []
  let pos = 0

  while (pos < rawBuf.length) {
    const crlfIdx = rawBuf.indexOf('\r\n', pos)
    if (crlfIdx === -1) break
    const line = rawBuf.subarray(pos, crlfIdx).toString('utf-8')
    pos = crlfIdx + 2

    const litMatch = line.match(/\{(\d+)\}$/)
    if (litMatch) {
      const size = parseInt(litMatch[1], 10)
      const literalBuf = rawBuf.subarray(pos, pos + size)
      pos += size
      // Bỏ qua phần đuôi ")\r\n" của mục FETCH
      const tailEnd = rawBuf.indexOf('\r\n', pos)
      if (tailEnd !== -1) pos = tailEnd + 2

      if (/^\*\s+\d+\s+FETCH\b/i.test(line)) {
        const uidMatch = line.match(/\bUID\s+(\d+)/i)
        const dateMatch = line.match(/\bINTERNALDATE\s+"([^"]+)"/i)
        const uid = uidMatch ? parseInt(uidMatch[1], 10) : 0
        const parsedDate = dateMatch ? Date.parse(dateMatch[1]) : NaN
        const rawStr = literalBuf.toString('utf-8')
        const headerDate = extractHeaderValue(rawStr, 'Date')
        const fallbackDate = headerDate ? Date.parse(headerDate) : NaN
        const internalDateMs = Number.isFinite(parsedDate)
          ? parsedDate
          : Number.isFinite(fallbackDate)
          ? fallbackDate
          : Date.now()
        messages.push({ uid, internalDateMs, raw: rawStr })
      }
    }
  }

  return messages
}

async function openGmailMailbox(client: SimpleImapClient): Promise<string> {
  // Ưu tiên [Gmail]/All Mail để bắt cả thư rơi vào mục Updates/Promotions; lỗi thì fallback INBOX
  const allMail = await client.command('EXAMINE "[Gmail]/All Mail"')
  if (allMail.ok) return '[Gmail]/All Mail'
  const inbox = await client.command('EXAMINE INBOX')
  if (inbox.ok) return 'INBOX'
  throw new Error(`Không mở được hộp thư Gmail: ${inbox.status}`)
}

async function fetchRecentGmailMessages(
  config: GmailImapConfig,
  sinceMs: number
): Promise<ImapFetchedMessage[]> {
  const email = (config.email || '').trim()
  const appPassword = (config.appPassword || '').replace(/\s+/g, '').trim()
  const host = (config.host || DEFAULT_IMAP_HOST).trim() || DEFAULT_IMAP_HOST
  const port = Number(config.port || DEFAULT_IMAP_PORT) || DEFAULT_IMAP_PORT

  if (!email || !appPassword) {
    throw new Error('Chưa cấu hình Gmail và App Password.')
  }

  const client = new SimpleImapClient()
  try {
    await client.connect(host, port, 12000)
    const login = await client.command(
      `LOGIN ${escapeImapString(email)} ${escapeImapString(appPassword)}`,
      12000
    )
    if (!login.ok) {
      throw new Error(`Đăng nhập Gmail IMAP thất bại: ${login.status}`)
    }

    await openGmailMailbox(client)

    // Lấy từ hôm qua để tránh lệch múi giờ ngày IMAP (IMAP SINCE chỉ chính xác theo ngày)
    const sinceDate = new Date(Math.min(Date.now(), sinceMs || Date.now()) - 24 * 60 * 60 * 1000)
    const search = await client.command(`UID SEARCH SINCE ${formatImapDate(sinceDate)}`, 12000)
    if (!search.ok) return []

    const uids: number[] = []
    for (const line of search.lines) {
      if (!/^\*\s+SEARCH\b/i.test(line)) continue
      const parts = line.replace(/^\*\s+SEARCH\s*/i, '').trim().split(/\s+/)
      for (const p of parts) {
        const n = parseInt(p, 10)
        if (Number.isFinite(n) && n > 0) uids.push(n)
      }
    }
    if (uids.length === 0) return []

    const recentUids = uids.slice(-MAX_FETCH_MESSAGES)
    const fetched = await client.command(
      `UID FETCH ${recentUids.join(',')} (UID INTERNALDATE BODY.PEEK[])`,
      20000
    )
    if (!fetched.ok) return []

    return parseFetchedMessages(fetched.raw).sort((a, b) => b.internalDateMs - a.internalDateMs)
  } finally {
    await client.logout().catch(() => {})
  }
}

export async function testGmailImapConnection(
  config: GmailImapConfig
): Promise<{ success: boolean; mailbox?: string; message: string }> {
  const email = (config.email || '').trim()
  const appPassword = (config.appPassword || '').replace(/\s+/g, '').trim()
  const host = (config.host || DEFAULT_IMAP_HOST).trim() || DEFAULT_IMAP_HOST
  const port = Number(config.port || DEFAULT_IMAP_PORT) || DEFAULT_IMAP_PORT

  if (!email) return { success: false, message: 'Chưa nhập địa chỉ Gmail.' }
  if (!appPassword) {
    return {
      success: false,
      message: 'Chưa nhập Google App Password (16 ký tự, không phải mật khẩu Gmail thường).'
    }
  }

  const client = new SimpleImapClient()
  try {
    await client.connect(host, port, 12000)
    const login = await client.command(
      `LOGIN ${escapeImapString(email)} ${escapeImapString(appPassword)}`,
      12000
    )
    if (!login.ok) {
      const hint = /AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(
        login.status
      )
        ? ' Hãy bật Xác minh 2 bước Google và dùng Mật khẩu ứng dụng (App Password 16 ký tự).'
        : ''
      return {
        success: false,
        message: `Đăng nhập Gmail IMAP thất bại (${login.status}).${hint}`
      }
    }
    const mailbox = await openGmailMailbox(client)
    return {
      success: true,
      mailbox,
      message: `Kết nối Gmail IMAP thành công (${email} • hộp thư: ${mailbox})!`
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Không thể kết nối Gmail IMAP: ${err?.message || String(err)}`
    }
  } finally {
    await client.logout().catch(() => {})
  }
}

export async function fetchGmailOtpOnce(
  config: GmailImapConfig,
  targetEmail: string,
  afterTimestampMs: number,
  skewMs = 5 * 60 * 1000
): Promise<string | null> {
  if (!isGmailImapConfigured(config)) return null
  const minTime = afterTimestampMs > 0 ? afterTimestampMs - skewMs : Date.now() - 15 * 60 * 1000

  try {
    const messages = await fetchRecentGmailMessages(config, minTime)
    for (const msg of messages) {
      if (msg.internalDateMs < minTime) continue
      if (!emailMatchesRecipient(msg.raw, targetEmail)) continue
      const otp = extractOpenAiOtpFromRawEmail(msg.raw)
      if (otp) return otp
    }
  } catch (err: any) {
    console.warn('[GmailImap] Lỗi đọc OTP:', err?.message || err)
  }
  return null
}

export async function fetchGmailInviteLinkOnce(
  config: GmailImapConfig,
  targetEmail: string,
  afterTimestampMs: number
): Promise<{ link?: string; error?: string; fatal?: boolean }> {
  if (!isGmailImapConfigured(config)) {
    return { error: 'chưa cấu hình Gmail IMAP', fatal: true }
  }
  const minTime = afterTimestampMs > 0 ? afterTimestampMs - 5 * 60 * 1000 : Date.now() - 30 * 60 * 1000

  try {
    const messages = await fetchRecentGmailMessages(config, minTime)
    for (const msg of messages) {
      if (msg.internalDateMs < minTime) continue
      if (!emailMatchesRecipient(msg.raw, targetEmail)) continue
      const link = extractOpenAiInviteLinkFromRawEmail(msg.raw)
      if (link) return { link }
    }
    return { error: 'chưa thấy thư mời gửi tới Gmail' }
  } catch (err: any) {
    const detail = err?.message || String(err)
    const fatal = /Đăng nhập Gmail IMAP thất bại|AUTHENTICATIONFAILED|Invalid credentials/i.test(detail)
    return { error: detail, fatal }
  }
}
