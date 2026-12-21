import { z } from 'zod'

export const CredentialSchema = z.object({
  password: z.string().optional(),
  totpSecret: z.string().optional(),
  recoveryCodes: z.array(z.string()).optional()
})
export type Credential = z.infer<typeof CredentialSchema>

export const TokenSetSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  idToken: z.string().optional(),
  expiresAt: z.string().optional(),
  expiresIn: z.number().optional(),
  lastRefresh: z.string().optional(),
  // Token lấy từ session chatgpt.com (dính phone verify): không dùng được cho Codex/proxy.
  webOnly: z.boolean().optional()
})
export type TokenSet = z.infer<typeof TokenSetSchema>

export const AccountStatusSchema = z.enum([
  'new',
  'ok',
  'expired',
  'failed',
  'needs_manual',
  'locked'
])
export type AccountStatus = z.infer<typeof AccountStatusSchema>

export const TwoFactorStatusSchema = z.enum(['enabled', 'disabled', 'unknown'])
export type TwoFactorStatus = z.infer<typeof TwoFactorStatusSchema>

export const QuotaWindowSchema = z.object({
  usedPercent: z.number(),
  limitWindowSeconds: z.number().optional(),
  resetAfterSeconds: z.number().optional(),
  resetAt: z.number().optional()
})
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>

export const ResetCreditsSchema = z.object({
  availableCount: z.number().default(0),
  applicableAvailableCount: z.number().default(0),
  nextExpiresAt: z.string().optional(),
  nextCreditId: z.string().optional(),
  title: z.string().optional()
})
export type ResetCredits = z.infer<typeof ResetCreditsSchema>

export const AccountQuotaSchema = z.object({
  planType: z.string().optional(),
  limitReached: z.boolean().default(false),
  primary: QuotaWindowSchema.optional(),
  secondary: QuotaWindowSchema.optional(),
  resetCredits: ResetCreditsSchema.optional(),
  checkedAt: z.string(),
  error: z.string().optional()
})
export type AccountQuota = z.infer<typeof AccountQuotaSchema>

export const AccountOfferSchema = z.object({
  campaign: z.enum(['plus', 'business']).optional(),
  status: z.enum(['eligible', 'redeemed', 'not_eligible', 'unavailable', 'error']),
  checkedAt: z.string(),
  redeemedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  planType: z.string().optional(),
  error: z.string().optional()
})
export type AccountOffer = z.infer<typeof AccountOfferSchema>
export const AccountOffersSchema = z.object({
  plus: AccountOfferSchema.optional(),
  business: AccountOfferSchema.optional()
})
export type AccountOffers = z.infer<typeof AccountOffersSchema>

export const AccountSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  credential: CredentialSchema.optional(),
  tokens: TokenSetSchema.optional(),
  chatgptAccountId: z.string().optional(),
  planType: z.string().optional(),
  twoFactorStatus: TwoFactorStatusSchema.default('unknown'),
  last2FaRotatedAt: z.string().optional(),
  quota: AccountQuotaSchema.optional(),
  lastKickedAt: z.string().optional(),
  quotaCooldownUntil: z.string().optional(),
  offer: AccountOfferSchema.optional(),
  offers: AccountOffersSchema.optional(),
  status: AccountStatusSchema.default('new'),
  lastError: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type Account = z.infer<typeof AccountSchema>

export const TwoFactorJobSchema = z.object({
  id: z.string(),
  email: z.string(),
  password: z.string(),
  currentTotpSecret: z.string().optional(),
  action: z.enum(['rotate', 'enable', 'disable']),
  newTotpSecret: z.string().optional(),
  recoveryCodes: z.array(z.string()).optional(),
  status: z.enum(['pending', 'running', 'ok', 'failed', 'needs_manual']),
  step: z.string().optional(),
  error: z.string().optional()
})
export type TwoFactorJob = z.infer<typeof TwoFactorJobSchema>

export interface AppSettings {
  browserChannel: 'chrome' | 'msedge' | 'custom'
  customBrowserPath?: string
  defaultExportDir?: string
  enableAutoRefresh?: boolean
  autoRefreshHours: number
  autoRefreshIntervalMinutes?: number
  autoRefreshProxySyncTarget?: 'none' | 'nineRouter' | 'cliProxyApi' | 'both'
  autoRefreshAutoRelogin?: boolean
  autoRefreshCheckNineRouter401?: boolean
  autoSwitchCodexEnabled?: boolean
  autoSwitchCodexIntervalMinutes?: number
  autoSwitchCodexThresholdPercent?: number
  autoSwitchCodexOnlyTeam?: boolean
  autoSwitchCodexRestartOnSwitch?: boolean
  autoSwitchCodexResumePaseo?: boolean
  theme: 'dark' | 'light' | 'system'
  language: 'vi' | 'en'
  nineRouterPort: number
  cockpitPort: number
  cliProxyAuthDir?: string
  saveCredentialsDefault: boolean
  emailDomains?: string[]
  emailWorkerUrl?: string
  emailWorkerApiKey?: string
  gmailImapEmail?: string
  gmailImapAppPassword?: string
  gmailImapHost?: string
  emailPrefixMode?: 'random' | 'keep_prefix'
  emailReloginAfterChange?: boolean
  viotpApiKey?: string
  telegramBotToken?: string
  telegramChatId?: string
}
