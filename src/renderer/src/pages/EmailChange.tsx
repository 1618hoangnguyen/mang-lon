import React, { useState, useEffect, useMemo } from 'react'
import {
  Mail,
  Play,
  Square,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Copy,
  Check,
  Database,
  Plus,
  X,
  RefreshCw,
  Code2,
  PlugZap,
  Trash2,
  ArrowRight,
  KeyRound,
  Eye,
  EyeOff
} from 'lucide-react'
import VaultAccountPickerModal from '../components/VaultAccountPickerModal'
import { showToast } from '../components/Toast'

function buildWorkerScriptCode(embeddedApiKey: string): string {
  const safeKey = (embeddedApiKey || '').trim().replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  return `/**
 * Cloudflare Email Worker - Tự động bắt mã OTP 6-8 số (OpenAI, Krea AI...) và link mời Workspace từ OpenAI / ChatGPT
 * 1. Workers & Pages -> Create Worker -> Dán code này -> Deploy
 * 2. Bảo mật API Key: Đã được nhúng sẵn vào FALLBACK_API_KEY bên dưới
 * 3. Domain -> Email -> Email Routing -> Routing Rules -> Catch-all -> Send to Worker này
 */
const FALLBACK_API_KEY = '${safeKey}';
const MEMORY_STORE = new Map();
const INVITE_STORE = new Map();
const TTL_MS = 15 * 60 * 1000;

function cleanup() {
  const now = Date.now();
  for (const [k, v] of MEMORY_STORE.entries()) {
    if (now - v.receivedAt > TTL_MS) MEMORY_STORE.delete(k);
  }
}

async function getRelayTopic(apiKey, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanKey = String(apiKey || '').trim() || 'public';
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('codex_otp_v1:' + cleanKey + ':' + cleanEmail)
  );
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return 'codex_otp_' + hex.slice(0, 28);
}

function cleanHtml(html) {
  return String(html || '')
    .replace(/<style[\\s\\S]*?<\\/style>/gi, ' ')
    .replace(/<script[\\s\\S]*?<\\/script>/gi, ' ')
    .replace(/<head[\\s\\S]*?<\\/head>/gi, ' ')
    .replace(/<!--[\\s\\S]*?-->/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \\t]+/g, ' ')
    .replace(/\\r?\\n\\s*\\r?\\n/g, '\\n');
}

function decodeQuotedPrintable(str) {
  return String(str || '')
    .replace(/=\\r?\\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeBase64Safe(b64) {
  try {
    const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
    if (clean.length < 8) return '';
    const pad = clean.length % 4;
    const padded = pad ? clean + '='.repeat(4 - pad) : clean;
    return atob(padded);
  } catch {
    return '';
  }
}

function extractAllTextFromEmail(rawEmail) {
  const raw = String(rawEmail || '');
  const splitIdx = raw.search(/\\r?\\n\\r?\\n/);
  const headers = splitIdx !== -1 ? raw.slice(0, splitIdx) : '';
  const body = splitIdx !== -1 ? raw.slice(splitIdx) : raw;

  const parts = [];

  if (/Content-Transfer-Encoding:\\s*base64/i.test(headers) && !/multipart\\//i.test(headers)) {
    const decoded = decodeBase64Safe(body);
    if (decoded) parts.push(decoded);
  }

  if (/Content-Transfer-Encoding:\\s*quoted-printable/i.test(headers) && !/multipart\\//i.test(headers)) {
    parts.push(decodeQuotedPrintable(body));
  }

  const b64Regex = /Content-Transfer-Encoding:\\s*base64[\\s\\S]*?\\r?\\n\\r?\\n([\\s\\S]*?)(?:\\r?\\n--|$)/gi;
  let b64Match;
  while ((b64Match = b64Regex.exec(raw)) !== null) {
    const decoded = decodeBase64Safe(b64Match[1]);
    if (decoded) parts.push(decoded);
  }

  const qpRegex = /Content-Transfer-Encoding:\\s*quoted-printable[\\s\\S]*?\\r?\\n\\r?\\n([\\s\\S]*?)(?:\\r?\\n--|$)/gi;
  let qpMatch;
  while ((qpMatch = qpRegex.exec(raw)) !== null) {
    const decoded = decodeQuotedPrintable(qpMatch[1]);
    if (decoded) parts.push(decoded);
  }

  parts.push(decodeQuotedPrintable(body));

  const rawChunks = body.split(/\\r?\\n--[^\\r\\n]+\\r?\\n/);
  for (const chunk of rawChunks) {
    const cleanChunk = chunk.replace(/^[A-Za-z\\-]+:.*$/gm, '').trim();
    if (cleanChunk.length > 30 && /^[A-Za-z0-9+/=\\s]+$/.test(cleanChunk)) {
      const dec = decodeBase64Safe(cleanChunk);
      if (dec && dec.length > 10) parts.push(dec);
    }
  }

  const combinedDecoded = parts.join('\\n\\n');
  const cleanedText = cleanHtml(combinedDecoded);

  return { headers, rawBody: combinedDecoded, cleanedText };
}

// Chỉ nhận thư từ openai.com. Giải mã từng phần MIME theo đúng encoding của nó để không làm hỏng URL.
function findInviteLink(from, rawEmailText) {
  if (!/@([a-z0-9-]+\\.)*openai\\.com>?\\s*$/i.test(String(from || '').trim())) return null;
  for (const part of String(rawEmailText || '').split(/\\r?\\n--[^\\r\\n]+/)) {
    const idx = part.search(/\\r?\\n\\r?\\n/);
    if (idx === -1) continue;
    const head = part.slice(0, idx);
    let body = part.slice(idx);
    if (/Content-Transfer-Encoding:\\s*quoted-printable/i.test(head)) body = decodeQuotedPrintable(body);
    else if (/Content-Transfer-Encoding:\\s*base64/i.test(head)) body = decodeBase64Safe(body);
    for (const m of body.matchAll(/<a\\b[^>]*?href=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/a>/gi)) {
      const href = m[1].replace(/&amp;/gi, '&');
      // Thư mời được OpenAI dịch theo ngôn ngữ người nhận nên nhận theo đường dẫn, chữ trên nút chỉ là phương án dự phòng.
      if (
        /^https:\\/\\/([a-z0-9-]+\\.)*(chatgpt|openai)\\.com\\/accept-invite\\b/i.test(href) ||
        /join\\s+workspace|accept\\s+invit/i.test(cleanHtml(m[2]))
      ) return href;
    }
  }
  return null;
}

function findOtp(subject = '', rawEmailText = '') {
  const isLikelyDate = (s) => /^(19|20)\\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\\d|3[01])$/.test(s);
  const subjStr = String(subject || '');
  const subjMatch =
    subjStr.match(/(?:code|otp|mã)[^0-9]{0,30}\\b(\\d{6,8})\\b/i) ||
    subjStr.match(/\\b(\\d{6})\\b/);
  if (subjMatch && !/^0+$/.test(subjMatch[1])) return subjMatch[1];

  const { cleanedText, rawBody } = extractAllTextFromEmail(rawEmailText);
  const cleanRawHtml = rawBody
    .replace(/<style[\\s\\S]*?<\\/style>/gi, ' ')
    .replace(/<script[\\s\\S]*?<\\/script>/gi, ' ')
    .replace(/<head[\\s\\S]*?<\\/head>/gi, ' ')
    .replace(/<!--[\\s\\S]*?-->/g, ' ');

  const styledHtmlPatterns = [
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*class=["'][^"']*\\b(?:code|otp)[^"']*["'][^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*<\\//i,
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*font-size[^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*<\\//i,
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*letter-spacing[^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*<\\//i,
    /<(?:h[1-4]|b|strong)[^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*<\\//i,
    /(?:letter-spacing|font-size:[^;>]{1,20}(?:2[4-9]|3\\d|4\\d)px)[^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*</i,
    /<(?:h[1-4]|b|strong|span|div|p|td)[^>]*>[\\s\\r\\n]*(?:(\\d{3})[\\s\\-]+(\\d{3})|(\\d{4})[\\s\\-]+(\\d{4}))[\\s\\r\\n]*<\\//i
  ];
  for (const pat of styledHtmlPatterns) {
    const m = cleanRawHtml.match(pat);
    if (m) {
      const cand = m[3] && m[4] ? m[3] + m[4] : m[2] ? m[1] + m[2] : m[1];
      if (cand && !/^0+$/.test(cand)) return cand;
    }
  }

  const genericHtmlMatch = cleanRawHtml.match(/<(?:td|div|span|p)[^>]*>[\\s\\r\\n]*(\\d{6,8})[\\s\\r\\n]*<\\/(?:td|div|span|p)>/i);
  if (genericHtmlMatch && !/^0+$/.test(genericHtmlMatch[1]) && !isLikelyDate(genericHtmlMatch[1])) {
    return genericHtmlMatch[1];
  }

  const kwRegex = /(?:one-time\\s*verification\\s*code|verification\\s*code|verify\\s*your\\s*(?:email|account)|confirm\\s*your\\s*email|verify|enter\\s*this\\s*code|your\\s*code|use\\s*this\\s*code|here\\s*is\\s*your\\s*code|security\\s*code|confirmation\\s*code|code\\s*is|code:|mã\\s*xác\\s*minh|mã\\s*xác\\s*nhận|mã\\s*otp|otp)[^0-9]{0,300}?\\b(\\d{6,8})\\b/i;
  const kwMatch = cleanedText.match(kwRegex);
  if (kwMatch && !/^0+$/.test(kwMatch[1])) return kwMatch[1];

  const kwSplitRegex = /(?:verification\\s*code|verify|code|mã\\s*xác\\s*minh|otp)[^0-9]{0,300}?\\b(?:(\\d{3})[\\s\\-]+(\\d{3})|(\\d{4})[\\s\\-]+(\\d{4}))\\b/i;
  const kwSplitMatch = cleanedText.match(kwSplitRegex);
  if (kwSplitMatch) {
    const splitCode = kwSplitMatch[3] && kwSplitMatch[4] ? kwSplitMatch[3] + kwSplitMatch[4] : kwSplitMatch[1] + kwSplitMatch[2];
    if (!/^0+$/.test(splitCode)) return splitCode;
  }

  const kwSpacedRegex = /(?:verification\\s*code|code|otp)[^0-9]{0,100}?\\b((?:\\d\\s+){5,7}\\d)\\b/i;
  const kwSpacedMatch = cleanedText.match(kwSpacedRegex);
  if (kwSpacedMatch) {
    const joined = kwSpacedMatch[1].replace(/\\s+/g, '');
    if (!/^0+$/.test(joined)) return joined;
  }

  const lines = cleanedText.split(/\\r?\\n/).map((l) => l.trim());
  for (const line of lines) {
    const m = line.match(/^(\\d{6,8})$/);
    if (m && !/^0+$/.test(m[1]) && !isLikelyDate(m[1])) return m[1];
    const mSplit = line.match(/^(\\d{3})[\\s\\-]+(\\d{3})$/) || line.match(/^(\\d{4})[\\s\\-]+(\\d{4})$/);
    if (mSplit && !/^0+$/.test(mSplit[1] + mSplit[2])) return mSplit[1] + mSplit[2];
  }

  const anyMatches = [...cleanedText.matchAll(/(?<![#0-9A-Za-z])(\\d{6})(?![0-9A-Za-z])/g)];
  for (const m of anyMatches) {
    const candidate = m[1];
    if (candidate !== '000000' && !/^(19|20)\\d{4}$/.test(candidate)) {
      return candidate;
    }
  }

  return null;
}

function authorized(req, env) {
  const key = (env.API_KEY || FALLBACK_API_KEY || '').trim();
  if (!key) return true;
  const u = new URL(req.url);
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\\s+/i, '').trim();
  return u.searchParams.get('key') === key || req.headers.get('x-api-key') === key || bearer === key;
}

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json; charset=utf-8'
};

export default {
  async email(message, env, ctx) {
    try {
      let to = String(message.to || message.headers?.get('to') || '')
        .replace(/^.*<|>.*$/g, '')
        .toLowerCase()
        .trim();
      const subject = message.headers.get('subject') || '';
      const fromHeader = message.headers.get('from') || message.from || '';
      const raw = await new Response(message.raw).text();
      const link = findInviteLink(fromHeader, raw);
      if (to && link) {
        const invite = { email: to, link, receivedAt: Date.now() };
        INVITE_STORE.set(to, invite);
        // Link mời không đẩy qua ntfy.sh, chỉ giữ trong Worker và KV.
        if (env.OTP_KV?.put) await env.OTP_KV.put('invite:' + to, JSON.stringify(invite), { expirationTtl: 86400 });
      }
      const code = link ? null : findOtp(subject, raw);
      if (to && code) {
        const rec = { email: to, from: fromHeader, subject, code, receivedAt: Date.now() };
        cleanup();
        MEMORY_STORE.set(to, rec);
        if (env.OTP_KV?.put) {
          const kvPromise = env.OTP_KV.put('otp:' + to, JSON.stringify(rec), { expirationTtl: 900 });
          if (ctx?.waitUntil) ctx.waitUntil(kvPromise);
          else await kvPromise;
        }
        const key = (env.API_KEY || FALLBACK_API_KEY || '').trim();
        const topic = await getRelayTopic(key, to);
        const relayPromise = (async () => {
          for (let i = 0; i < 4; i++) {
            try {
              const r = await fetch('https://ntfy.sh/' + topic, { method: 'POST', body: JSON.stringify(rec) });
              if (r.ok) return;
            } catch (e) {}
            await new Promise((res) => setTimeout(res, 600 * (i + 1)));
          }
        })();
        if (ctx?.waitUntil) ctx.waitUntil(relayPromise);
        await relayPromise;
      }
      if (env.FORWARD_TO && message.forward) await message.forward(env.FORWARD_TO);
    } catch (e) { console.error(e); }
  },
  async fetch(request, env) {
    if (!authorized(request, env)) {
      return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), { status: 401, headers: HEADERS });
    }
    const u = new URL(request.url);
    const path = u.pathname.replace(/\\/+$/, '') || '/';
    const key = (env.API_KEY || FALLBACK_API_KEY || '').trim();
    if (path === '/health' || path === '/') {
      const authProtected = Boolean(key);
      return new Response(JSON.stringify({ ok: true, version: '2.5-otp-6-8', authProtected, kvBound: Boolean(env.OTP_KV), cached: MEMORY_STORE.size }), { headers: HEADERS });
    }
    if (path === '/debug') {
      return new Response(JSON.stringify({
        ok: true,
        cachedEntries: Array.from(MEMORY_STORE.entries()).map(([k, v]) => ({ email: k, code: v.code, ageSec: Math.round((Date.now() - v.receivedAt) / 1000) }))
      }), { headers: HEADERS });
    }
    if (path === '/invite') {
      if (!key) {
        return new Response(JSON.stringify({ ok: false, error: 'API_KEY required' }), { status: 401, headers: HEADERS });
      }
      const email = (u.searchParams.get('email') || '').toLowerCase().trim();
      const after = Number(u.searchParams.get('after') || '0');
      let rec = INVITE_STORE.get(email) || null;
      const stored = env.OTP_KV?.get ? await env.OTP_KV.get('invite:' + email) : null;
      if (stored) try { rec = JSON.parse(stored); } catch {}
      if (rec && rec.link && rec.receivedAt >= after) {
        return new Response(JSON.stringify({ success: true, link: rec.link, receivedAt: rec.receivedAt }), { headers: HEADERS });
      }
      return new Response(JSON.stringify({ success: false, pending: true, email }), { headers: HEADERS });
    }
    if (path === '/otp') {
      let email = (u.searchParams.get('email') || '').toLowerCase().trim();
      email = email.replace(/^.*<|>.*$/g, '').trim();
      const after = Number(u.searchParams.get('after') || '0');
      const minAllowed = after > 0 ? after - 5 * 60 * 1000 : 0;
      cleanup();
      let rec = MEMORY_STORE.get(email) || null;
      if ((!rec || (minAllowed > 0 && rec.receivedAt < minAllowed)) && env.OTP_KV?.get) {
        const raw = await env.OTP_KV.get('otp:' + email);
        if (raw) try { rec = JSON.parse(raw); } catch {}
      }
      if (!rec || (minAllowed > 0 && rec.receivedAt < minAllowed)) {
        try {
          const topic = await getRelayTopic(key, email);
          const r = await fetch('https://ntfy.sh/' + topic + '/json?poll=1');
          if (r.ok) {
            for (const line of (await r.text()).split(/\\r?\\n/).filter(Boolean)) {
              try {
                const ev = JSON.parse(line);
                if (ev?.event === 'message' && ev.message) {
                  const p = JSON.parse(ev.message);
                  if (p?.code && (!rec || p.receivedAt >= rec.receivedAt)) {
                    rec = p;
                    MEMORY_STORE.set(email, p);
                  }
                }
              } catch {}
            }
          }
        } catch {}
      }
      if (rec && rec.code && (!minAllowed || rec.receivedAt >= minAllowed)) {
        return new Response(JSON.stringify({ success: true, ...rec }), { headers: HEADERS });
      }
      return new Response(JSON.stringify({ success: false, pending: true, email }), { headers: HEADERS });
    }
    return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404, headers: HEADERS });
  }
};`
}

interface EmailChangeProps {
  preset?: { text: string; ts: number } | null
  onBatchFinished?: () => void
}

interface ParsedEmailChangeLine {
  oldEmail: string
  password: string
  totpSecret?: string
  explicitNewEmail?: string
}

function generateRandomPrefix(seedIndex: number, salt: number): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = chars[Math.floor(Math.random() * 26)] // chữ cái đầu
  let n = Math.abs(Math.floor(Math.random() * 1e9) + seedIndex * 7919 + salt)
  for (let i = 0; i < 8; i++) {
    out += chars[(n + Math.floor(Math.random() * chars.length)) % chars.length]
    n = Math.floor(n / 3)
  }
  return out
}

export default function EmailChangePage({
  preset,
  onBatchFinished
}: EmailChangeProps): JSX.Element {
  const [rawText, setRawText] = useState<string>('')
  const [domains, setDomains] = useState<string[]>([])
  const [newDomainInput, setNewDomainInput] = useState<string>('')
  const [selectedDomain, setSelectedDomain] = useState<string>('__all__')
  const [prefixMode, setPrefixMode] = useState<'random' | 'keep_prefix'>('random')
  const [randomSeed, setRandomSeed] = useState<number>(() => Date.now())

  const [workerUrl, setWorkerUrl] = useState<string>('')
  const [workerApiKey, setWorkerApiKey] = useState<string>('')
  const [showApiKey, setShowApiKey] = useState<boolean>(false)
  const [testingWorker, setTestingWorker] = useState<boolean>(false)
  const [workerStatus, setWorkerStatus] = useState<{
    ok: boolean
    message: string
  } | null>(null)
  const [showWorkerModal, setShowWorkerModal] = useState<boolean>(false)
  const [copiedWorkerCode, setCopiedWorkerCode] = useState<boolean>(false)
  const [showVaultPicker, setShowVaultPicker] = useState<boolean>(false)

  const [concurrency, setConcurrency] = useState<number>(1)
  const [headed, setHeaded] = useState<boolean>(true)
  const [saveVault, setSaveVault] = useState<boolean>(true)
  const [reloginAfterChange, setReloginAfterChange] = useState<boolean>(true)

  const [isRunning, setIsRunning] = useState<boolean>(false)
  const [jobs, setJobs] = useState<Map<string, any>>(new Map())
  const [copiedField, setCopiedField] = useState<string | null>(null)
  const [colOldEmail, setColOldEmail] = useState<string>('')
  const [colNewEmail, setColNewEmail] = useState<string>('')
  const [col2faPreview, setCol2faPreview] = useState<string>('all')
  const [colStep, setColStep] = useState<string>('')
  const [colStatus, setColStatus] = useState<string>('all')

  const notify = (type: 'success' | 'error', message: string) => {
    showToast(type, message, 4000)
  }

  const flashCopy = (key: string, text: string) => {
    navigator.clipboard.writeText(text)
    setCopiedField(key)
    setTimeout(() => {
      setCopiedField((prev) => (prev === key ? null : prev))
    }, 2000)
  }

  useEffect(() => {
    window.api?.settings
      .get()
      .then((s) => {
        if (!s) return
        if (Array.isArray(s.emailDomains)) {
          setDomains(s.emailDomains)
          if (s.emailDomains.length === 1) {
            setSelectedDomain(s.emailDomains[0])
          }
        }
        if (s.emailWorkerUrl) setWorkerUrl(s.emailWorkerUrl)
        if (s.emailWorkerApiKey) setWorkerApiKey(s.emailWorkerApiKey)
        if (s.emailPrefixMode) setPrefixMode(s.emailPrefixMode)
        if (typeof s.emailReloginAfterChange === 'boolean') {
          setReloginAfterChange(s.emailReloginAfterChange)
        }
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (preset?.text) {
      setRawText(preset.text)
    }
  }, [preset])

  useEffect(() => {
    if (!window.api?.on) return
    window.api?.jobs?.status?.().then((st) => {
      if (st?.activeTask === 'emailchange') setIsRunning(true)
    }).catch(() => {})

    const handleProgress = (_event: any, maybeProgress?: any) => {
      const progress = maybeProgress && maybeProgress.id ? maybeProgress : _event
      if (!progress?.id) return
      if (progress.status === 'running' || progress.status === 'pending') {
        setIsRunning(true)
      }
      setJobs((prev) => {
        const next = new Map(prev)
        next.set(progress.id, progress)
        return next
      })
    }

    const handleDone = (_event: any, info?: { success?: boolean; error?: string }) => {
      setIsRunning(false)
      if (info && info.success === false && info.error) {
        notify('error', `Đổi Email kết thúc có lỗi: ${info.error}`)
      }
      onBatchFinished?.()
    }

    const unsub = window.api.on('emailchange:progress', handleProgress)
    const unsubDone = window.api.on('emailchange:done', handleDone)
    return () => {
      if (typeof unsub === 'function') unsub()
      else window.api?.off?.('emailchange:progress', handleProgress)
      if (typeof unsubDone === 'function') unsubDone()
      else window.api?.off?.('emailchange:done', handleDone)
    }
  }, [])

  const persistEmailSettings = async (patch: Record<string, any>) => {
    try {
      await window.api?.settings.save(patch)
    } catch {
      // ignore
    }
  }

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = newDomainInput
      .trim()
      .toLowerCase()
      .replace(/^@+/, '')
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')

    if (!clean || !clean.includes('.')) {
      notify('error', 'Vui lòng nhập tên miền hợp lệ (VD: maildomain.com)')
      return
    }
    if (domains.includes(clean)) {
      setNewDomainInput('')
      setSelectedDomain(clean)
      return
    }
    const updated = [...domains, clean]
    setDomains(updated)
    setSelectedDomain(clean)
    setNewDomainInput('')
    await persistEmailSettings({ emailDomains: updated })
  }

  const handleRemoveDomain = async (dom: string) => {
    const updated = domains.filter((d) => d !== dom)
    setDomains(updated)
    if (selectedDomain === dom) {
      setSelectedDomain(updated[0] || '__all__')
    }
    await persistEmailSettings({ emailDomains: updated })
  }

  const handleTestWorker = async () => {
    setTestingWorker(true)
    setWorkerStatus(null)
    await persistEmailSettings({
      emailWorkerUrl: workerUrl.trim(),
      emailWorkerApiKey: workerApiKey.trim()
    })
    try {
      const res = await window.api?.emailchange.testWorker({
        workerUrl: workerUrl.trim(),
        apiKey: workerApiKey.trim()
      })
      if (res) {
        setWorkerStatus({ ok: res.success, message: res.message })
      }
    } catch (err: any) {
      setWorkerStatus({ ok: false, message: err?.message || String(err) })
    } finally {
      setTestingWorker(false)
    }
  }

  const handleGenerateApiKey = async () => {
    const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    let key = 'ck_'
    for (let i = 0; i < 24; i++) {
      key += chars.charAt(Math.floor(Math.random() * chars.length))
    }
    setWorkerApiKey(key)
    await persistEmailSettings({ emailWorkerApiKey: key })
    notify(
      'success',
      'Đã tạo API Key mới! Hãy copy lại Code Worker hoặc thêm biến API_KEY trên Cloudflare.'
    )
  }

  const handleLoadFromVault = () => {
    setShowVaultPicker(true)
  }

  // Phân tích dòng nhập: hỗ trợ email_cu|pass|2fa hoặc email_cu|pass|2fa|email_moi
  const parsedLines = useMemo<ParsedEmailChangeLine[]>(() => {
    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))

    const result: ParsedEmailChangeLine[] = []
    const seen = new Set<string>()

    for (const line of lines) {
      const parts = line.split(/[|:\t]/).map((p) => p.trim())
      if (parts.length < 2) continue
      const oldEmail = parts[0].toLowerCase()
      if (!oldEmail.includes('@') || seen.has(oldEmail)) continue
      const password = parts[1]
      if (!password) continue

      let totpSecret: string | undefined
      let explicitNewEmail: string | undefined

      if (parts[2]) {
        if (parts[2].includes('@')) {
          explicitNewEmail = parts[2].toLowerCase()
        } else {
          totpSecret = parts[2].replace(/\s+/g, '')
        }
      }
      if (parts[3] && parts[3].includes('@')) {
        explicitNewEmail = parts[3].toLowerCase()
      }

      seen.add(oldEmail)
      result.push({
        oldEmail,
        password,
        totpSecret,
        explicitNewEmail
      })
    }
    return result
  }, [rawText])

  // Sinh danh sách cặp oldEmail -> newEmail theo domain & quy tắc đã chọn
  const plannedItems = useMemo(() => {
    const activeDomains =
      selectedDomain !== '__all__' && domains.includes(selectedDomain)
        ? [selectedDomain]
        : domains

    return parsedLines.map((item, idx) => {
      if (item.explicitNewEmail) {
        return {
          ...item,
          newEmail: item.explicitNewEmail
        }
      }

      const targetDomain =
        activeDomains.length > 0 ? activeDomains[idx % activeDomains.length] : ''

      if (!targetDomain) {
        return {
          ...item,
          newEmail: ''
        }
      }

      const oldPrefix = item.oldEmail
        .split('@')[0]
        .replace(/[^a-zA-Z0-9._-]/g, '')
        .toLowerCase()

      if (prefixMode === 'keep_prefix' && oldPrefix) {
        const sameDomain = item.oldEmail.endsWith(`@${targetDomain}`)
        const finalPrefix = sameDomain
          ? `${oldPrefix}.${generateRandomPrefix(idx, randomSeed).slice(0, 4)}`
          : oldPrefix
        return {
          ...item,
          newEmail: `${finalPrefix}@${targetDomain}`
        }
      }

      return {
        ...item,
        newEmail: `${generateRandomPrefix(idx, randomSeed)}@${targetDomain}`
      }
    })
  }, [parsedLines, domains, selectedDomain, prefixMode, randomSeed])

  const readyItems = plannedItems.filter(
    (i) => i.newEmail && i.newEmail.includes('@') && i.newEmail !== i.oldEmail
  )

  const handleStart = async () => {
    if (readyItems.length === 0) {
      notify(
        'error',
        domains.length === 0
          ? 'Vui lòng thêm ít nhất 1 Mail Domain vào Vault trước khi đổi Email.'
          : 'Chưa có danh sách tài khoản hợp lệ để đổi Email.'
      )
      return
    }

    await persistEmailSettings({
      emailDomains: domains,
      emailWorkerUrl: workerUrl.trim(),
      emailWorkerApiKey: workerApiKey.trim(),
      emailPrefixMode: prefixMode,
      emailReloginAfterChange: reloginAfterChange
    })

    setIsRunning(true)
    setJobs(new Map())

    let isAsync = false
    try {
      const res: any = await window.api?.emailchange.start({
        items: readyItems.map((i) => ({
          oldEmail: i.oldEmail,
          newEmail: i.newEmail,
          password: i.password,
          totpSecret: i.totpSecret
        })),
        concurrency,
        headed,
        saveVault,
        reloginAfterChange,
        workerUrl: workerUrl.trim(),
        workerApiKey: workerApiKey.trim()
      })
      if (res?.success === false) {
        notify('error', res.error || 'Không thể khởi chạy Đổi Email')
      } else if (res?.async) {
        isAsync = true
      } else {
        onBatchFinished?.()
      }
    } catch (err: any) {
      notify('error', `Lỗi khi chạy Đổi Email: ${err?.message || String(err)}`)
    } finally {
      if (!isAsync) {
        setIsRunning(false)
      }
    }
  }

  const handleCancel = async () => {
    await window.api?.emailchange.cancel()
    notify('success', 'Đã gửi lệnh dừng Đổi Email, đang kết thúc phiên trình duyệt hiện tại...')
  }

  const jobsList = Array.from(jobs.values())
  const successfulJobs = jobsList.filter((j) => j.status === 'ok')
  const failedJobsCount = jobsList.filter((j) => j.status === 'failed').length

  const handleCopySuccessfulList = () => {
    if (successfulJobs.length === 0) return
    const lines = successfulJobs.map((j) => {
      const orig = readyItems.find(
        (r) => r.oldEmail.toLowerCase() === j.email.toLowerCase()
      )
      const newMail = j.result?.newEmail || orig?.newEmail || j.email
      const pass = orig?.password || ''
      const totp = orig?.totpSecret || ''
      return totp ? `${newMail}|${pass}|${totp}` : `${newMail}|${pass}`
    })
    flashCopy('all_new_emails', lines.join('\n'))
  }

  return (
    <div className="flex flex-col lg:h-full min-h-0 lg:overflow-hidden space-y-3.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap md:flex-nowrap shrink-0">
        <div className="min-w-0">
          <h2 className="text-lg font-bold tracking-tight text-slate-100 md:truncate">
            Đổi Email ChatGPT (Vault Mail Domain & Cloudflare Routing)
          </h2>
          <p className="text-xs text-slate-400 md:truncate">
            Tự động đổi sang tên miền riêng của bạn, đọc OTP 6 số qua Cloudflare Email Worker và lấy lại OAuth Token mới
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowWorkerModal(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 text-xs font-semibold transition whitespace-nowrap shrink-0"
        >
          <Code2 className="h-3.5 w-3.5 shrink-0" />
          <span>Code Cloudflare Worker & Hướng dẫn</span>
        </button>
      </div>

      {/* Top Config Row: Vault Mail Domains + Cloudflare Worker */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 shrink-0">
        {/* Card 1: Vault Mail Domains */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
              <Mail className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
              <span>Kho Mail Domain (Vault Domains)</span>
            </span>

            <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setPrefixMode('random')
                  persistEmailSettings({ emailPrefixMode: 'random' })
                }}
                className={`px-2 py-0.5 rounded font-medium transition whitespace-nowrap ${
                  prefixMode === 'random'
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Tên ngẫu nhiên
              </button>
              <button
                type="button"
                onClick={() => {
                  setPrefixMode('keep_prefix')
                  persistEmailSettings({ emailPrefixMode: 'keep_prefix' })
                }}
                className={`px-2 py-0.5 rounded font-medium transition whitespace-nowrap ${
                  prefixMode === 'keep_prefix'
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Giữ prefix cũ
              </button>
              {prefixMode === 'random' && (
                <button
                  type="button"
                  onClick={() => setRandomSeed(Date.now())}
                  title="Đảo lại tên email ngẫu nhiên mới"
                  className="p-1 text-slate-400 hover:text-emerald-400 transition"
                >
                  <RefreshCw className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <form onSubmit={handleAddDomain} className="flex items-center gap-2">
            <input
              type="text"
              value={newDomainInput}
              onChange={(e) => setNewDomainInput(e.target.value)}
              placeholder="Thêm domain (VD: example.com)..."
              className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 font-mono"
            />
            <button
              type="submit"
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>Thêm Domain</span>
            </button>
          </form>

          <div className="flex items-center gap-1.5 flex-wrap min-h-[26px]">
            {domains.length === 0 ? (
              <span className="text-[11px] text-amber-400/90">
                Chưa có domain nào. Nhập domain Cloudflare của anh ở ô trên rồi bấm "Thêm Domain".
              </span>
            ) : (
              <>
                {domains.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setSelectedDomain('__all__')}
                    className={`px-2 py-0.5 rounded-md text-[11px] font-medium border transition whitespace-nowrap ${
                      selectedDomain === '__all__'
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200'
                    }`}
                  >
                    Xoay vòng ({domains.length})
                  </button>
                )}
                {domains.map((dom) => (
                  <div
                    key={dom}
                    onClick={() => setSelectedDomain(dom)}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-mono cursor-pointer border transition whitespace-nowrap ${
                      selectedDomain === dom
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 font-semibold'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <span>@{dom}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleRemoveDomain(dom)
                      }}
                      className="text-slate-500 hover:text-rose-400"
                      title="Xoá domain này"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {/* Card 2: Cloudflare Email Worker API */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
              <PlugZap className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
              <span>Cloudflare Email Worker (Đọc OTP 6 số tự động)</span>
            </span>
            {workerStatus && (
              <span
                className={`text-[11px] font-medium truncate max-w-[260px] ${
                  workerStatus.ok ? 'text-emerald-400' : 'text-rose-400'
                }`}
                title={workerStatus.message}
              >
                {workerStatus.message}
              </span>
            )}
          </div>

          <div className="space-y-2">
            <input
              type="text"
              value={workerUrl}
              onChange={(e) => setWorkerUrl(e.target.value)}
              onBlur={() => persistEmailSettings({ emailWorkerUrl: workerUrl.trim() })}
              placeholder="URL Worker (VD: https://codex-mail-otp.ten-anh.workers.dev)"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 font-mono"
            />
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <input
                  type={showApiKey ? 'text' : 'password'}
                  value={workerApiKey}
                  onChange={(e) => setWorkerApiKey(e.target.value)}
                  onBlur={() => persistEmailSettings({ emailWorkerApiKey: workerApiKey.trim() })}
                  placeholder="API Key bảo vệ (khuyên dùng)"
                  className="w-full pl-2.5 pr-8 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-emerald-500 font-mono"
                />
                {workerApiKey && (
                  <button
                    type="button"
                    onClick={() => setShowApiKey((v) => !v)}
                    title={showApiKey ? 'Ẩn API Key' : 'Hiện API Key'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 transition"
                  >
                    {showApiKey ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={handleGenerateApiKey}
                title="Tạo ngẫu nhiên API Key bảo mật và tự nhúng vào Code Worker"
                className="px-2.5 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 text-xs font-medium transition whitespace-nowrap shrink-0"
              >
                Tạo Key
              </button>
              <button
                type="button"
                onClick={handleTestWorker}
                disabled={testingWorker}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium transition whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {testingWorker ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : (
                  <PlugZap className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
                )}
                <span>Test kết nối</span>
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 pt-0.5">
            <label className="flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={reloginAfterChange}
                onChange={(e) => {
                  setReloginAfterChange(e.target.checked)
                  persistEmailSettings({ emailReloginAfterChange: e.target.checked })
                }}
                className="rounded border-slate-700 bg-slate-950 text-emerald-500 focus:ring-0"
              />
              <span className="text-slate-300 font-medium">
                Đổi xong tự đăng nhập lại bằng Email mới để lấy OAuth Token mới vào Vault
              </span>
            </label>
          </div>
        </div>
      </div>

      {/* Main Content Grid: Left Input, Right Preview & Live Progress */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5 flex-1 min-h-0">
        {/* Left: Input Accounts */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 flex flex-col space-y-2.5 min-h-0">
          <div className="flex items-center justify-between gap-2 shrink-0">
            <label className="text-xs font-semibold text-slate-300">
              Danh sách cần đổi ({readyItems.length} sẵn sàng)
            </label>
            <button
              type="button"
              onClick={handleLoadFromVault}
              disabled={isRunning}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold transition whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Database className="h-3 w-3 shrink-0" />
              <span>Nạp từ Vault</span>
            </button>
          </div>

          <textarea
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            disabled={isRunning}
            placeholder={
              'email_cu@domain.com|mat_khau|2FA_SECRET\n# Hoặc chỉ định email mới:\nemail_cu@domain.com|mat_khau|2FA_SECRET|email_moi@domain.com'
            }
            className="w-full flex-1 p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-emerald-500 resize-none"
          />

          <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/80 shrink-0 text-xs">
            <div className="flex items-center gap-2">
              <span className="text-slate-400">Số luồng:</span>
              <input
                type="number"
                min={1}
                max={5}
                value={concurrency}
                onChange={(e) =>
                  setConcurrency(Math.min(5, Math.max(1, Number(e.target.value) || 1)))
                }
                disabled={isRunning}
                className="w-14 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-xs text-center text-slate-200"
              />
            </div>

            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-300">
              <input
                type="checkbox"
                checked={headed}
                onChange={(e) => setHeaded(e.target.checked)}
                disabled={isRunning}
                className="rounded border-slate-700 bg-slate-950 text-emerald-500 focus:ring-0"
              />
              <span>Hiện trình duyệt</span>
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-300">
              <input
                type="checkbox"
                checked={saveVault}
                onChange={(e) => setSaveVault(e.target.checked)}
                disabled={isRunning}
                className="rounded border-slate-700 bg-slate-950 text-emerald-500 focus:ring-0"
              />
              <span>Lưu Vault</span>
            </label>
          </div>

          <div className="shrink-0">
            {!isRunning ? (
              <button
                type="button"
                onClick={handleStart}
                disabled={readyItems.length === 0}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold text-xs shadow-lg shadow-emerald-600/20 transition whitespace-nowrap"
              >
                <Play className="h-4 w-4 fill-current shrink-0" />
                <span>Bắt đầu Đổi Email ({readyItems.length} tài khoản)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleCancel}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs transition whitespace-nowrap"
              >
                <Square className="h-4 w-4 fill-current shrink-0" />
                <span>Dừng tiến trình</span>
              </button>
            )}
          </div>
        </div>

        {/* Right: Preview & Live Execution Table */}
        <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 flex flex-col space-y-2.5 min-h-0">
          <div className="flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-3">
              <h3 className="text-xs font-semibold text-slate-300">
                {jobsList.length > 0
                  ? 'Tiến trình & Kết quả Đổi Email'
                  : 'Xem trước cặp Email cũ → Email mới'}
              </h3>
              {jobsList.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-emerald-400 font-semibold">
                    Thành công: {successfulJobs.length}
                  </span>
                  {failedJobsCount > 0 && (
                    <>
                      <span className="text-slate-600">|</span>
                      <span className="text-rose-400 font-semibold">
                        Thất bại: {failedJobsCount}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {jobsList.length > 0 && !isRunning && (
                <button
                  type="button"
                  onClick={() => setJobs(new Map())}
                  className="flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 text-xs transition whitespace-nowrap"
                  title="Quay lại bảng xem trước"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                </button>
              )}

              <button
                type="button"
                onClick={handleCopySuccessfulList}
                disabled={successfulJobs.length === 0}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium transition whitespace-nowrap shrink-0 disabled:opacity-50 ${
                  copiedField === 'all_new_emails'
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                }`}
              >
                {copiedField === 'all_new_emails' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <Copy className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {copiedField === 'all_new_emails'
                    ? 'Đã copy danh sách mới'
                    : 'Copy email_mới|pass|2fa'}
                </span>
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 rounded-lg border border-slate-800 bg-slate-950 overflow-hidden flex flex-col">
            {jobsList.length === 0 && plannedItems.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-xs text-slate-500 p-8 text-center">
                Bấm "Nạp từ Vault" hoặc dán danh sách tài khoản ở cột trái để xem trước địa chỉ Email mới sẽ được tạo.
              </div>
            ) : jobsList.length === 0 ? (
              <div className="overflow-auto flex-1">
                <table className="w-full min-w-[600px] table-fixed text-left border-collapse text-xs">
                  <colgroup>
                    <col className="w-[42%]" />
                    <col className="w-10" />
                    <col className="w-[42%]" />
                    <col className="w-[84px]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                    <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                      <th className="p-2.5">Email hiện tại</th>
                      <th className="p-2.5 text-center">→</th>
                      <th className="p-2.5">Email mới (dự kiến)</th>
                      <th className="p-2.5 text-right">2FA</th>
                    </tr>
                    <tr className="bg-slate-950/95 border-t border-slate-800/80">
                      <th className="p-1.5">
                        <input
                          type="text"
                          value={colOldEmail}
                          onChange={(e) => setColOldEmail(e.target.value)}
                          placeholder="Lọc email cũ..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5" />
                      <th className="p-1.5">
                        <input
                          type="text"
                          value={colNewEmail}
                          onChange={(e) => setColNewEmail(e.target.value)}
                          placeholder="Lọc email mới..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5">
                        <select
                          value={col2faPreview}
                          onChange={(e) => setCol2faPreview(e.target.value)}
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="yes">Có 2FA</option>
                          <option value="no">Không</option>
                        </select>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-300">
                    {plannedItems
                      .filter((item) => {
                        if (colOldEmail.trim() && !item.oldEmail.toLowerCase().includes(colOldEmail.trim().toLowerCase()))
                          return false
                        if (colNewEmail.trim() && !(item.newEmail || '').toLowerCase().includes(colNewEmail.trim().toLowerCase()))
                          return false
                        if (col2faPreview === 'yes' && !item.totpSecret) return false
                        if (col2faPreview === 'no' && item.totpSecret) return false
                        return true
                      })
                      .map((item, idx) => (
                      <tr key={idx} className="hover:bg-slate-900/40">
                        <td className="p-2.5 font-mono text-slate-300 truncate" title={item.oldEmail}>
                          {item.oldEmail}
                        </td>
                        <td className="p-2.5 text-center text-slate-500">
                          <ArrowRight className="h-3.5 w-3.5 inline" />
                        </td>
                        <td className="p-2.5 font-mono text-emerald-400 truncate" title={item.newEmail || ''}>
                          {item.newEmail || (
                            <span className="text-amber-400 font-sans">
                              (Hãy thêm Mail Domain ở trên)
                            </span>
                          )}
                        </td>
                        <td className="p-2.5 text-right whitespace-nowrap text-slate-400">
                          {item.totpSecret ? 'Có 2FA' : 'Không'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="overflow-auto flex-1">
                <table className="w-full min-w-[720px] table-fixed text-left border-collapse text-xs">
                  <colgroup>
                    <col className="w-[24%]" />
                    <col className="w-[25%]" />
                    <col className="w-[37%]" />
                    <col className="w-[104px]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-slate-900 shadow-[0_1px_0_0_rgba(30,41,59,1)]">
                    <tr className="bg-slate-900 text-slate-400 font-medium whitespace-nowrap">
                      <th className="p-2.5">Email cũ</th>
                      <th className="p-2.5">Email mới</th>
                      <th className="p-2.5">Bước hiện tại / Chi tiết</th>
                      <th className="p-2.5 text-right">Trạng thái</th>
                    </tr>
                    <tr className="bg-slate-950/95 border-t border-slate-800/80">
                      <th className="p-1.5">
                        <input
                          type="text"
                          value={colOldEmail}
                          onChange={(e) => setColOldEmail(e.target.value)}
                          placeholder="Lọc email cũ..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5">
                        <input
                          type="text"
                          value={colNewEmail}
                          onChange={(e) => setColNewEmail(e.target.value)}
                          placeholder="Lọc email mới..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5">
                        <input
                          type="text"
                          value={colStep}
                          onChange={(e) => setColStep(e.target.value)}
                          placeholder="Lọc chi tiết / lỗi..."
                          className="w-full px-2 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 placeholder-slate-500 focus:outline-none focus:border-emerald-500"
                        />
                      </th>
                      <th className="p-1.5">
                        <select
                          value={colStatus}
                          onChange={(e) => setColStatus(e.target.value)}
                          className="w-full px-1 py-1 rounded bg-slate-900 border border-slate-800 text-[11px] font-normal text-slate-200 focus:outline-none focus:border-emerald-500"
                        >
                          <option value="all">Tất cả</option>
                          <option value="ok">Hoàn tất</option>
                          <option value="failed">Thất bại</option>
                          <option value="running">Đang đổi</option>
                          <option value="pending">Chờ</option>
                        </select>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-300">
                    {jobsList
                      .filter((job) => {
                        const matchedPlanned = readyItems.find(
                          (r) => r.oldEmail.toLowerCase() === String(job.email || '').toLowerCase()
                        )
                        const newMail = job.result?.newEmail || matchedPlanned?.newEmail || ''
                        if (colOldEmail.trim() && !String(job.email || '').toLowerCase().includes(colOldEmail.trim().toLowerCase()))
                          return false
                        if (colNewEmail.trim() && !newMail.toLowerCase().includes(colNewEmail.trim().toLowerCase()))
                          return false
                        if (colStep.trim() && !String(job.step || '').toLowerCase().includes(colStep.trim().toLowerCase()))
                          return false
                        if (colStatus !== 'all' && job.status !== colStatus) return false
                        return true
                      })
                      .map((job) => {
                      const matchedPlanned = readyItems.find(
                        (r) => r.oldEmail.toLowerCase() === String(job.email || '').toLowerCase()
                      )
                      const newMail = job.result?.newEmail || matchedPlanned?.newEmail || ''
                      return (
                        <tr key={job.id} className="hover:bg-slate-900/40 transition">
                          <td className="p-2.5 font-mono text-slate-400 truncate" title={job.email}>
                            {job.email}
                          </td>
                          <td className="p-2.5 font-mono text-emerald-400">
                            {newMail ? (
                              <button
                                type="button"
                                onClick={() => flashCopy(`row_${job.id}`, newMail)}
                                className="inline-flex items-center gap-1.5 max-w-full px-2 py-0.5 rounded bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/20 text-emerald-300 transition"
                                title={`Bấm để sao chép: ${newMail}`}
                              >
                                <span className="truncate">{newMail}</span>
                                {copiedField === `row_${job.id}` ? (
                                  <Check className="h-3 w-3 text-emerald-400 shrink-0" />
                                ) : (
                                  <Copy className="h-3 w-3 opacity-70 shrink-0" />
                                )}
                              </button>
                            ) : (
                              '-'
                            )}
                          </td>
                          <td
                            className={`p-2.5 break-words ${
                              job.status === 'failed' ? 'text-rose-300/90' : 'text-slate-300'
                            }`}
                            title={job.step}
                          >
                            {job.step}
                          </td>
                          <td className="p-2.5 text-right whitespace-nowrap">
                            {job.status === 'ok' ? (
                              <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                                <span>Hoàn tất</span>
                              </span>
                            ) : job.status === 'failed' ? (
                              <span className="inline-flex items-center gap-1 text-rose-400 font-medium">
                                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                                <span>Thất bại</span>
                              </span>
                            ) : job.status === 'running' ? (
                              <span className="inline-flex items-center gap-1 text-sky-400 font-medium">
                                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                                <span>Đang đổi</span>
                              </span>
                            ) : (
                              <span className="text-slate-500">Chờ...</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Modal Code Cloudflare Email Worker */}
      {showWorkerModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-4 flex flex-col max-h-[88vh]">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3 shrink-0">
              <div className="flex items-center gap-2">
                <Code2 className="h-5 w-5 text-indigo-400" />
                <h3 className="text-base font-semibold text-slate-100">
                  Cài đặt Cloudflare Email Worker đọc mã OTP 6 số
                </h3>
              </div>
              <button
                onClick={() => setShowWorkerModal(false)}
                className="text-slate-400 hover:text-slate-200 text-sm"
              >
                ✕
              </button>
            </div>

            <div className="text-xs text-slate-300 space-y-1.5 bg-slate-950/80 border border-slate-800 rounded-xl p-3.5 shrink-0">
              <p className="font-semibold text-emerald-400">
                4 bước cấu hình trên Cloudflare (chỉ làm 1 lần cho mọi domain):
              </p>
              <ol className="list-decimal list-inside space-y-1 text-slate-300">
                <li>
                  Bấm nút <b>Tạo Key</b> bên dưới để sinh mã bảo mật <code className="text-indigo-300">API_KEY</code> (Code Worker bên dưới sẽ tự nhúng sẵn key này, hoặc anh có thể vào Cloudflare Worker → <b>Settings</b> → <b>Variables and Secrets</b> → thêm biến <code className="text-indigo-300">API_KEY</code>).
                </li>
                <li>
                  Vào Cloudflare Dashboard → <b>Workers & Pages</b> → <b>Create Worker</b> → đặt tên
                  (VD: <code className="text-emerald-300">codex-mail-otp</code>) → bấm <b>Edit Code</b>, dán đoạn code bên dưới vào rồi bấm <b>Deploy</b>.
                </li>
                <li>
                  Vào từng Domain của anh trên Cloudflare → <b>Email</b> → <b>Email Routing</b> →{' '}
                  <b>Routing Rules</b> → bật <b>Catch-all address</b> → chọn Action:{' '}
                  <b>Send to a Worker</b> → chọn Worker vừa tạo.
                </li>
                <li>
                  Dán đường dẫn <code className="text-cyan-300">https://...workers.dev</code> của
                  Worker vào ô <b>URL Worker</b> trong app và bấm <b>Test kết nối</b>!
                </li>
              </ol>
            </div>

            <div className="flex-1 min-h-0 flex flex-col space-y-2">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center flex-wrap gap-2">
                  <span className="text-xs font-medium text-slate-400 font-mono">
                    cloudflare/email-worker.js
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] font-mono border ${
                      workerApiKey.trim()
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    }`}
                  >
                    {workerApiKey.trim()
                      ? `Đã nhúng API Key: ${workerApiKey.trim()}`
                      : 'Chưa đặt API Key (Nên bấm Tạo Key)'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleGenerateApiKey}
                    className="px-2.5 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 text-xs font-semibold transition whitespace-nowrap"
                  >
                    Tạo Key ngẫu nhiên
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(buildWorkerScriptCode(workerApiKey))
                      setCopiedWorkerCode(true)
                      setTimeout(() => setCopiedWorkerCode(false), 2000)
                    }}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition whitespace-nowrap ${
                      copiedWorkerCode
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500'
                    }`}
                  >
                    {copiedWorkerCode ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Đã sao chép Code Worker</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        <span>Sao chép toàn bộ Code Worker</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <pre className="flex-1 overflow-auto p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300 select-all">
                {buildWorkerScriptCode(workerApiKey)}
              </pre>
            </div>
          </div>
        </div>
      )}

      <VaultAccountPickerModal
        open={showVaultPicker}
        title="Chọn tài khoản từ Vault để Đổi Email"
        onClose={() => setShowVaultPicker(false)}
        onSelectLines={(linesText, count) => {
          setRawText(linesText)
          notify('success', `Đã nạp ${count} tài khoản từ Vault!`)
        }}
      />
    </div>
  )
}
