import { Account } from '../store/models'

const CHATGPT_API_BASE = 'https://chatgpt.com/backend-api'
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export interface WorkspaceMember {
  id: string
  email: string
  name?: string
  role: string
  seatType?: string
  createdAt?: string
}

export interface WorkspaceInvite {
  id?: string
  emailAddress: string
  role: string
  seatType?: string
  createdTime?: string
}

export interface WorkspaceInfo {
  accountId: string
  name?: string
  planType?: string
  seatsEntitled?: number
  seatsOnHold?: number
  seatsInUse: number
  seatsAvailable?: number
  members: WorkspaceMember[]
  invites: WorkspaceInvite[]
}

export class WorkspaceApiError extends Error {
  public readonly status: number
  public readonly detail: string

  constructor(status: number, detail: string) {
    super(detail || `Workspace API HTTP ${status}`)
    this.name = 'WorkspaceApiError'
    this.status = status
    this.detail = detail
  }
}

function buildHeaders(accessToken: string, accountId?: string, hasBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken.trim()}`,
    Accept: 'application/json',
    'User-Agent': DEFAULT_UA
  }
  if (accountId?.trim()) {
    headers['ChatGPT-Account-Id'] = accountId.trim()
  }
  if (hasBody) {
    headers['Content-Type'] = 'application/json'
  }
  return headers
}

async function workspaceFetch<T>(
  accessToken: string,
  endpoint: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; accountId?: string; body?: unknown } = {}
): Promise<T> {
  const res = await fetch(`${CHATGPT_API_BASE}${endpoint}`, {
    method: options.method || 'GET',
    headers: buildHeaders(accessToken, options.accountId, options.body !== undefined),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15000)
  })

  const text = await res.text()
  let parsed: any = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  if (!res.ok) {
    const detail =
      parsed?.detail ||
      parsed?.error?.message ||
      parsed?.message ||
      (typeof text === 'string' && text.length < 240 ? text : '') ||
      `HTTP ${res.status}`
    throw new WorkspaceApiError(res.status, String(detail))
  }

  return parsed as T
}

/**
 * Tìm danh sách Team/Business workspace mà tài khoản có quyền truy cập
 */
export async function discoverWorkspaces(
  accessToken: string
): Promise<Array<{ accountId: string; name?: string; planType?: string; role?: string }>> {
  const data = await workspaceFetch<any>(accessToken, '/accounts/check/v4-2023-04-27')
  const accountsMap = data?.accounts || {}
  const results: Array<{ accountId: string; name?: string; planType?: string; role?: string }> = []

  for (const [id, entry] of Object.entries<any>(accountsMap)) {
    if (!id || id === 'default') continue
    const acc = entry?.account || {}
    const planType = String(acc.plan_type || entry?.entitlement?.subscription_plan || '').toLowerCase()
    const structure = String(acc.structure || '').toLowerCase()
    const role = String(acc.account_user_role || '').toLowerCase()

    if (
      structure === 'workspace' ||
      planType.includes('team') ||
      planType.includes('business') ||
      planType.includes('enterprise') ||
      role.includes('owner') ||
      role.includes('admin')
    ) {
      results.push({
        accountId: id,
        name: acc.name || acc.organization_id || id,
        planType: planType || 'team',
        role: acc.account_user_role || 'member'
      })
    }
  }

  return results
}

export async function resolveWorkspaceAccountId(ownerAccount: Account): Promise<string> {
  if (!ownerAccount.tokens?.accessToken) {
    throw new WorkspaceApiError(401, 'Tài khoản Owner chưa có access token')
  }

  try {
    const discovered = await discoverWorkspaces(ownerAccount.tokens.accessToken)
    const adminWs = discovered.find((w) => /owner|admin/i.test(w.role || ''))
    if (adminWs) return adminWs.accountId
    if (discovered.length > 0) return discovered[0].accountId
  } catch {
    // fallback xuống chatgptAccountId đã lưu trong Vault
  }

  if (ownerAccount.chatgptAccountId?.trim()) {
    return ownerAccount.chatgptAccountId.trim()
  }

  throw new WorkspaceApiError(
    400,
    'Không xác định được Workspace Account ID. Vui lòng đảm bảo tài khoản này là Owner/Admin của gói Team/Business.'
  )
}

export async function listWorkspaceMembers(
  accessToken: string,
  accountId: string
): Promise<{ items: WorkspaceMember[]; total: number }> {
  const data = await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/users?offset=0&limit=100&query=`,
    { accountId }
  )

  const rawItems: any[] = Array.isArray(data?.items) ? data.items : []
  const items: WorkspaceMember[] = rawItems.map((u) => ({
    id: String(u.id || u.user_id || ''),
    email: String(u.email || '').toLowerCase(),
    name: u.name || undefined,
    role: String(u.role || 'standard-user'),
    seatType: u.seat_type || u.seatType || undefined,
    createdAt: u.created_time || u.created || undefined
  }))

  return {
    items,
    total: Number(data?.total ?? items.length)
  }
}

export async function listWorkspaceInvites(
  accessToken: string,
  accountId: string
): Promise<{ items: WorkspaceInvite[]; total: number }> {
  const data = await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/invites?offset=0&limit=100&query=`,
    { accountId }
  )

  const rawItems: any[] = Array.isArray(data?.items) ? data.items : []
  const items: WorkspaceInvite[] = rawItems.map((inv) => ({
    id: inv.id ? String(inv.id) : undefined,
    emailAddress: String(inv.email_address || inv.email || '').toLowerCase(),
    role: String(inv.role || 'standard-user'),
    seatType: inv.seat_type || inv.seatType || undefined,
    createdTime: inv.created_time || inv.created || undefined
  }))

  return {
    items,
    total: Number(data?.total ?? items.length)
  }
}

export async function getWorkspaceOverview(
  accessToken: string,
  accountId: string
): Promise<WorkspaceInfo> {
  const [membersRes, invitesRes, subRes] = await Promise.all([
    listWorkspaceMembers(accessToken, accountId),
    listWorkspaceInvites(accessToken, accountId),
    workspaceFetch<any>(
      accessToken,
      `/subscriptions?account_id=${encodeURIComponent(accountId)}`,
      { accountId }
    ).catch(() => null)
  ])

  const seatsInUse = membersRes.items.length + invitesRes.items.length
  // Lời mời không chỉ định loại seat nên chỉ tính seat "default" đã trả tiền, chưa bị lên lịch bỏ
  // và không bị OpenAI giữ (on_hold / held), tránh tự mời lố hoặc loop khi Workspace không còn seat trống.
  const defaultSeats = subRes?.seat_capacity?.find?.(
    (s: any) => s?.type === 'default' || s?.type === 'standard'
  )
  const explicitHoldCandidates = [
    defaultSeats?.on_hold,
    defaultSeats?.held,
    defaultSeats?.seats_on_hold,
    defaultSeats?.pending_hold,
    Array.isArray(defaultSeats?.holds) ? defaultSeats.holds.length : undefined,
    subRes?.seats_on_hold,
    subRes?.on_hold_seats
  ]
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0)
  const explicitHold = explicitHoldCandidates.length > 0 ? Math.max(...explicitHoldCandidates) : 0

  const paidNet = defaultSeats
    ? Number(defaultSeats.paid) - Number(defaultSeats.pending_unoccupied_removal || 0)
    : NaN
  const assignedRaw = Number(defaultSeats?.assigned ?? defaultSeats?.occupied ?? defaultSeats?.in_use)
  const availableRaw = Number(defaultSeats?.available)
  const impliedHold =
    Number.isFinite(paidNet) && Number.isFinite(assignedRaw) && Number.isFinite(availableRaw)
      ? Math.max(0, paidNet - assignedRaw - availableRaw)
      : 0
  const seatsOnHold = Math.max(explicitHold, impliedHold)

  const seatsEntitledRaw = Number(
    defaultSeats
      ? paidNet - seatsOnHold
      : (subRes?.seats_entitled ?? subRes?.seats_in_use_limit ?? subRes?.seat_limit) - seatsOnHold
  )
  const seatsEntitled =
    Number.isFinite(seatsEntitledRaw) && seatsEntitledRaw >= 0 ? seatsEntitledRaw : undefined

  return {
    accountId,
    planType: subRes?.plan_type || 'team',
    seatsEntitled,
    seatsOnHold: seatsOnHold > 0 ? seatsOnHold : undefined,
    seatsInUse,
    seatsAvailable: seatsEntitled !== undefined ? Math.max(0, seatsEntitled - seatsInUse) : undefined,
    members: membersRes.items,
    invites: invitesRes.items
  }
}

export async function inviteWorkspaceMembers(
  accessToken: string,
  accountId: string,
  emails: string[],
  role: string = 'standard-user',
  seatType?: string
): Promise<any> {
  const cleanEmails = Array.from(
    new Set(
      emails
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes('@'))
    )
  )
  if (cleanEmails.length === 0) {
    throw new WorkspaceApiError(400, 'Danh sách email mời trống hoặc không hợp lệ')
  }

  const body: Record<string, any> = {
    email_addresses: cleanEmails,
    role,
    resend_emails: true
  }
  if (seatType) {
    body.seat_type = seatType
  }

  return await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/invites`,
    {
      method: 'POST',
      accountId,
      body
    }
  )
}

export async function revokeWorkspaceInvite(
  accessToken: string,
  accountId: string,
  emailAddress: string
): Promise<void> {
  await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/invites`,
    {
      method: 'DELETE',
      accountId,
      body: { email_address: emailAddress.trim().toLowerCase() }
    }
  )
}

export async function removeWorkspaceMember(
  accessToken: string,
  accountId: string,
  userId: string
): Promise<void> {
  await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE',
      accountId
    }
  )
}

export async function updateWorkspaceMemberSeat(
  accessToken: string,
  accountId: string,
  userId: string,
  seatType: string
): Promise<void> {
  await workspaceFetch<any>(
    accessToken,
    `/accounts/${encodeURIComponent(accountId)}/users/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      accountId,
      body: { seat_type: seatType }
    }
  )
}
