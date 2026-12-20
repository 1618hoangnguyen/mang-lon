import fs from 'fs'
import { describe, it, expect, vi } from 'vitest'
import { fetchInviteLink } from '../src/main/services/emailOtpClient'
import { isTrustedInviteLink } from '../src/main/automation/workspaceJoinFlow'

// Chạy đúng code Worker mà người dùng sẽ copy từ trang Đổi Email.
function loadWorker(apiKey: string): any {
  const tsx = fs.readFileSync('src/renderer/src/pages/EmailChange.tsx', 'utf-8').replace(/\r\n/g, '\n')
  const start = tsx.indexOf('return `/**') + 'return `'.length
  const template = tsx.slice(start, tsx.indexOf('\n};`\n', start) + 3)
  const code = new Function('safeKey', 'return `' + template + '`')(apiKey) as string
  return new Function(code.replace('export default', 'return'))()
}

const link = 'https://chatgpt.com/auth/login?inv_email=a%40x.com&wId=3fab&accept_wId=3fab'

function mail(from: string, body: string, encoding: string) {
  const raw = [
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    `Content-Transfer-Encoding: ${encoding}`,
    '',
    body,
    '--b1--'
  ].join('\r\n')
  const headers = new Map([['from', from], ['subject', 'Hoang has invited you to ChatGPT Business']])
  return { to: 'a@x.com', from: 'bounce@mailer.example', headers, raw }
}

const html = `<p>Invite 123456</p><a href="https://openai.com/help">contact us</a><a style="x" href="${link.replace(/&/g, '&amp;')}"><span>Join workspace</span></a>`
const quotedPrintable = html.replace(/=/g, '=3D').replace('accept_wId', 'accept_=\r\nwId')
const sender = 'OpenAI <noreply@tm.openai.com>'

function kv() {
  const store = new Map<string, string>()
  return { store, put: async (k: string, v: string) => void store.set(k, v), get: async (k: string) => store.get(k) ?? null }
}

describe('Email Worker: link mời Workspace', () => {
  for (const [encoding, body] of [['quoted-printable', quotedPrintable], ['7bit', html]]) {
    it(`đọc đúng link từ thư ${encoding}, không đẩy ra dịch vụ ngoài`, async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      const worker = loadWorker('k')
      const env = { OTP_KV: kv() }
      await worker.email(mail(sender, body, encoding), env, undefined)

      const res = await worker.fetch(new Request('https://w.dev/invite?email=a@x.com&key=k'), env)
      expect(await res.json()).toMatchObject({ success: true, link })
      expect([...env.OTP_KV.store.keys()]).toEqual(['invite:a@x.com'])
      expect(fetchSpy).not.toHaveBeenCalled()
      fetchSpy.mockRestore()
    })
  }

  it('bỏ qua thư không phải từ openai.com', async () => {
    const worker = loadWorker('k')
    const env = { OTP_KV: kv() }
    const fake = mail('OpenAI <noreply@openai.com.evil.test>', html.replace('123456', ''), '7bit')
    await worker.email(fake, env, undefined)
    expect(env.OTP_KV.store.has('invite:a@x.com')).toBe(false)
  })

  it('/invite luôn đòi API key', async () => {
    const open = await loadWorker('').fetch(new Request('https://w.dev/invite?email=a@x.com'), {})
    expect(open.status).toBe(401)
    const wrong = await loadWorker('k').fetch(new Request('https://w.dev/invite?email=a@x.com'), {})
    expect(wrong.status).toBe(401)
  })

  it('Worker trả chữ thường cho /invite thì coi là lỗi cấu hình, không chờ tiếp', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Email router is active'))
    expect(await fetchInviteLink({ workerUrl: 'https://w.dev', apiKey: 'k' }, 'a@x.com', 0)).toMatchObject({
      fatal: true
    })
    spy.mockRestore()
  })

  it('app chỉ mở link của OpenAI', () => {
    expect(isTrustedInviteLink(link)).toBe(true)
    expect(isTrustedInviteLink('https://tm.openai.com/c/abc')).toBe(true)
    expect(isTrustedInviteLink('https://chatgpt.com.evil.test/x')).toBe(false)
    expect(isTrustedInviteLink('http://chatgpt.com/x')).toBe(false)
  })
})
