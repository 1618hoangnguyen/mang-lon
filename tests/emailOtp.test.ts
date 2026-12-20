import fs from 'fs'
import { describe, it, expect, vi } from 'vitest'
import { fetchEmailOtpOnce } from '../src/main/services/emailOtpClient'

function loadWorker(apiKey: string): any {
  const tsx = fs.readFileSync('src/renderer/src/pages/EmailChange.tsx', 'utf-8').replace(/\r\n/g, '\n')
  const start = tsx.indexOf('return `/**') + 'return `'.length
  const template = tsx.slice(start, tsx.indexOf('\n};`\n', start) + 3)
  const code = new Function('safeKey', 'return `' + template + '`')(apiKey) as string
  return new Function(code.replace('export default', 'return'))()
}

function kv() {
  const store = new Map<string, string>()
  return {
    store,
    put: async (k: string, v: string) => void store.set(k, v),
    get: async (k: string) => store.get(k) ?? null
  }
}

const kreaRawEmail = [
  'Mime-Version: 1.0',
  'Date: Sat, 19 Dec 2026 02:51:36 +0000',
  'From: Krea AI <auth@krea.ai>',
  'To: krea.mhsi97@example.com',
  'Subject: Confirm your email address',
  'Content-Transfer-Encoding: quoted-printable',
  'Content-Type: text/html; charset=UTF-8',
  '',
  '<!DOCTYPE html>',
  '<html><head><style>.code-box { color: #ffffff !important; }</style></head>',
  '<body class=3D"email-body">',
  '<div class=3D"email-container" style=3D"background-color: #ffffff;">',
  '<h2 class=3D"email-heading">Verify your account</h2>',
  '<p class=3D"email-text">This is a one-time verification code for your krea.=',
  'ai account.</p>',
  '<div class=3D"code-box" style=3D"background-color: #f0f=',
  '0f0; padding: 15px; font-size: 24px; letter-spacing: 2px; color: #00000=',
  '0;">',
  '    14666986',
  '</div>',
  '<p class=3D"email-text">This code will expire in 15 minutes.</p>',
  '</div>',
  '<img alt=3D"" src=3D"https://nhrm65f3.r.us-west-2.awstrack.me/I0/010101a28c364536-000000/abc">',
  '</body></html>'
].join('\r\n')

describe('Email Worker & Client: bắt OTP 6-8 số (OpenAI + Krea AI)', () => {
  it('bắt đúng mã OTP 8 số từ mail mẫu Krea AI (quoted-printable HTML)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    const worker = loadWorker('secret-key')
    const env = { OTP_KV: kv() }

    await worker.email(
      {
        to: 'krea.mhsi97@example.com',
        from: '010101@us-west-2.amazonses.com',
        headers: new Map([
          ['from', 'Krea AI <auth@krea.ai>'],
          ['subject', 'Confirm your email address']
        ]),
        raw: kreaRawEmail
      },
      env,
      undefined
    )

    const res = await worker.fetch(
      new Request('https://w.dev/otp?email=krea.mhsi97@example.com&key=secret-key'),
      env
    )
    const data = await res.json()
    expect(data).toMatchObject({
      success: true,
      code: '14666986',
      from: 'Krea AI <auth@krea.ai>',
      subject: 'Confirm your email address'
    })
    fetchSpy.mockRestore()
  })

  it('vẫn bắt đúng mã OTP 6 số từ OpenAI', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    const worker = loadWorker('secret-key')
    const env = { OTP_KV: kv() }

    await worker.email(
      {
        to: 'user@example.com',
        from: 'bounce@tm.openai.com',
        headers: new Map([
          ['from', 'OpenAI <noreply@tm.openai.com>'],
          ['subject', 'Your ChatGPT code is 654321']
        ]),
        raw: 'Content-Type: text/plain\r\n\r\nEnter this code: 654321'
      },
      env,
      undefined
    )

    const res = await worker.fetch(
      new Request('https://w.dev/otp?email=user@example.com&key=secret-key'),
      env
    )
    expect(await res.json()).toMatchObject({ success: true, code: '654321' })
    fetchSpy.mockRestore()
  })

  it('không bắt nhầm ngày YYYYMMDD, chuỗi toàn 0 hoặc mã màu CSS', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    const worker = loadWorker('secret-key')
    const env = { OTP_KV: kv() }

    await worker.email(
      {
        to: 'noise@example.com',
        from: 'news@example.com',
        headers: new Map([
          ['from', 'Newsletter <news@example.com>'],
          ['subject', 'Weekly digest 20261219']
        ]),
        raw: 'Content-Type: text/html\r\n\r\n<html><body style="color:#333333;background:#000000"><td>20261219</td><p>00000000</p><p>Invoice 12345678</p></body></html>'
      },
      env,
      undefined
    )

    expect(env.OTP_KV.store.has('otp:noise@example.com')).toBe(false)
    fetchSpy.mockRestore()
  })

  it('fetchEmailOtpOnce nhận cả OTP 6 số và 8 số, bỏ qua độ dài không hợp lệ', async () => {
    const now = Date.now()
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, found: true, code: '14666986', receivedAt: now }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, found: true, code: '123456', receivedAt: now }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, found: true, code: '12345', receivedAt: now }))
      )

    expect(
      await fetchEmailOtpOnce({ workerUrl: 'https://w.dev', apiKey: 'k' }, 'krea@example.com', now - 1000)
    ).toBe('14666986')
    expect(
      await fetchEmailOtpOnce({ workerUrl: 'https://w.dev', apiKey: 'k' }, 'openai@example.com', now - 1000)
    ).toBe('123456')
    expect(
      await fetchEmailOtpOnce({ workerUrl: 'https://w.dev', apiKey: 'k' }, 'bad@example.com', now - 1000)
    ).toBeNull()

    spy.mockRestore()
  })
})
