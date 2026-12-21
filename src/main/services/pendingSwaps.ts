import fs from 'fs'
import path from 'path'
import { getAppDataDir } from '../store/settings'

/** Một lần đổi seat đã bắt đầu nhưng chưa xong, để chu kỳ sau làm tiếp. */
export interface PendingSwap {
  workspaceId: string
  /** Rỗng khi đây là lượt lấp một seat đang trống sẵn, không kick ai */
  kickedEmail: string
  kickedReason: string
  replacementEmail?: string
  /** Tổng thành viên + lời mời cần có khi đã lấp đủ seat */
  targetSeatCount: number
  joined: boolean
  attempts: number
  failedReplacements: string[]
  createdAt: string
  /** Thời điểm gửi lời mời gần nhất cho replacementEmail để không lấy nhầm link mời cũ */
  invitedAt?: string
}

function filePath(): string {
  return path.join(getAppDataDir(), 'pending-swaps.json')
}

export function loadPendingSwaps(): PendingSwap[] {
  if (!fs.existsSync(filePath())) return []
  // File hỏng thì ném lỗi để dừng chu kỳ, tránh ghi đè mất các seat đang dang dở
  const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf-8'))
  if (!Array.isArray(parsed)) throw new Error('pending-swaps.json không đúng định dạng')
  return parsed as PendingSwap[]
}

export function savePendingSwaps(swaps: PendingSwap[]): void {
  fs.mkdirSync(path.dirname(filePath()), { recursive: true })
  const tmp = `${filePath()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(swaps, null, 2), 'utf-8')
  fs.renameSync(tmp, filePath())
}
