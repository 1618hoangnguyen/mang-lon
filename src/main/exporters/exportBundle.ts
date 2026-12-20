import { Account } from '../store/models'
import { CanonicalRecord, TargetFormat, emitFormat } from '../converter/formatConverter'
import { buildSyntheticIdToken } from '../converter/syntheticToken'

export function accountToCanonical(acc: Account): CanonicalRecord | null {
  if (!acc.tokens?.accessToken) return null

  const idToken =
    acc.tokens.idToken ||
    buildSyntheticIdToken(
      acc.tokens.accessToken,
      acc.email,
      acc.chatgptAccountId,
      acc.planType
    )

  return {
    email: acc.email,
    accessToken: acc.tokens.accessToken,
    refreshToken: acc.tokens.refreshToken,
    idToken,
    accountId: acc.chatgptAccountId || '',
    planType: acc.planType || 'free',
    expiresAt: acc.tokens.expiresAt || new Date(Date.now() + 864000 * 1000).toISOString(),
    expiresIn: acc.tokens.expiresIn || 864000,
    lastRefresh: acc.tokens.lastRefresh || new Date().toISOString()
  }
}

export function exportAccounts(
  accounts: Account[],
  format: TargetFormat | 'csv' | 'twoFactor'
): { name: string; content: string }[] {
  if (format === 'csv') {
    const headers = ['id', 'email', 'planType', 'twoFactorStatus', 'status', 'hasToken', 'updatedAt']
    const rows = accounts.map((a) => [
      a.id,
      a.email,
      a.planType || 'free',
      a.twoFactorStatus,
      a.status,
      Boolean(a.tokens?.accessToken),
      a.updatedAt
    ])
    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n')
    return [{ name: `accounts_export_${Date.now()}.csv`, content: csvContent }]
  }

  if (format === 'twoFactor') {
    const lines = accounts.map((a) => {
      const pwd = a.credential?.password || ''
      const totp = a.credential?.totpSecret || ''
      const recovery = (a.credential?.recoveryCodes || []).join(',')
      return `${a.email}|${pwd}|${totp}${recovery ? `|${recovery}` : ''}`
    })
    return [{ name: `2fa_credentials_${Date.now()}.txt`, content: lines.join('\n') }]
  }

  const records = accounts.map(accountToCanonical).filter(Boolean) as CanonicalRecord[]
  if (records.length === 0) {
    throw new Error('Không có tài khoản nào có Access Token hợp lệ để xuất')
  }

  const emitted = emitFormat(records, format)

  // Nếu là CPA: mỗi tài khoản một file codex-<email>.json
  if (format === 'cpa') {
    return (emitted as any[]).map((item) => ({
      name: `codex-${item.email.replace(/[@.]/g, '_')}.json`,
      content: JSON.stringify(item, null, 2)
    }))
  }

  // Các định dạng khác xuất file JSON gộp
  return [
    {
      name: `${format}_export_${Date.now()}.json`,
      content: JSON.stringify(emitted, null, 2)
    }
  ]
}
