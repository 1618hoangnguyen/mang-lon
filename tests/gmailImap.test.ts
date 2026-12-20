import { describe, it, expect } from 'vitest'
import {
  emailMatchesRecipient,
  extractOpenAiInviteLinkFromRawEmail,
  extractOpenAiOtpFromRawEmail,
  isGmailImapConfigured,
  normalizeEmailForMatch
} from '../src/main/services/gmailImapClient'
import {
  buildEmailLookupConfig,
  hasEmailLookupSource
} from '../src/main/services/emailOtpClient'

describe('gmailImapClient parser & recipient matching', () => {
  it('normalizes Gmail dots and googlemail.com while keeping +alias distinct', () => {
    expect(normalizeEmailForMatch('H.o.a.n.g@googlemail.com')).toBe('hoang@gmail.com')
    expect(normalizeEmailForMatch('h.o.a.n.g+seat1@gmail.com')).toBe('hoang+seat1@gmail.com')
    expect(normalizeEmailForMatch('hoang+seat1@gmail.com')).not.toBe(
      normalizeEmailForMatch('hoang+seat2@gmail.com')
    )
  })

  it('matches recipient across To, Delivered-To, and forwarded headers without mixing aliases', () => {
    const rawAlias = [
      'From: OpenAI <noreply@tm.openai.com>',
      'To: "User" <h.o.a.n.g+seat1@gmail.com>',
      'Delivered-To: hoang@gmail.com',
      'Subject: Test',
      '',
      'body'
    ].join('\r\n')

    expect(emailMatchesRecipient(rawAlias, 'hoang+seat1@gmail.com')).toBe(true)
    expect(emailMatchesRecipient(rawAlias, 'hoang+seat2@gmail.com')).toBe(false)

    const rawForwarded = [
      'From: OpenAI <noreply@tm.openai.com>',
      'To: friend.sub@gmail.com',
      'X-Forwarded-To: central@gmail.com',
      'Subject: Test',
      '',
      'body'
    ].join('\r\n')
    expect(emailMatchesRecipient(rawForwarded, 'friendsub@gmail.com')).toBe(true)
  })

  it('extracts OpenAI OTP from subject, quoted-printable HTML, and base64 MIME while rejecting spoofed senders', () => {
    const rawSubj = [
      'From: OpenAI <noreply@tm.openai.com>',
      'To: user@gmail.com',
      'Subject: Your ChatGPT code is 482913',
      '',
      'Use this code.'
    ].join('\r\n')
    expect(extractOpenAiOtpFromRawEmail(rawSubj)).toBe('482913')

    const htmlBody = Buffer.from(
      '<p>Mã xác minh của bạn là:</p><h1 style="font-size:32px">903412</h1>',
      'utf-8'
    ).toString('base64')
    const rawB64 = [
      'From: ChatGPT <noreply@openai.com>',
      'To: user@gmail.com',
      'Subject: Verify email',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      htmlBody,
      '--b1--'
    ].join('\r\n')
    expect(extractOpenAiOtpFromRawEmail(rawB64)).toBe('903412')

    const spoofed = rawSubj.replace('noreply@tm.openai.com', 'noreply@openai.com.evil.test')
    expect(extractOpenAiOtpFromRawEmail(spoofed)).toBeNull()
  })

  it('extracts Workspace invite link from quoted-printable English and localized Vietnamese OpenAI emails', () => {
    const link = 'https://chatgpt.com/accept-invite?token=abc123&wId=ws99'
    const qpHtml = `<p>Xin chào</p><a href=3D"https://chatgpt.com/accept-in=\r\nvite?token=3Dabc123&amp;wId=3Dws99">Chấp nhận lời mời</a>`
    const rawInvite = [
      'From: OpenAI <noreply@tm.openai.com>',
      'To: user+seat1@gmail.com',
      'Subject: Bạn được mời tham gia ChatGPT Business',
      'Content-Type: multipart/alternative; boundary="bnd"',
      '',
      '--bnd',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      qpHtml,
      '--bnd--'
    ].join('\r\n')

    expect(extractOpenAiInviteLinkFromRawEmail(rawInvite)).toBe(link)

    const fake = rawInvite.replace('noreply@tm.openai.com', 'attacker@evil.com')
    expect(extractOpenAiInviteLinkFromRawEmail(fake)).toBeNull()
  })

  it('buildEmailLookupConfig detects Gmail IMAP availability independently of Cloudflare Worker', () => {
    const cfg = buildEmailLookupConfig({
      emailWorkerUrl: '',
      gmailImapEmail: 'user@gmail.com',
      gmailImapAppPassword: 'abcd efgh ijkl mnop',
      gmailImapHost: 'imap.gmail.com'
    })
    expect(isGmailImapConfigured(cfg.gmailImap)).toBe(true)
    expect(hasEmailLookupSource(cfg)).toBe(true)
    expect(hasEmailLookupSource(buildEmailLookupConfig({}))).toBe(false)
  })
})
