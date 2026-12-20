import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { Account, AccountSchema } from './models'
import { getAppDataDir } from './settings'

function getSafeStorage(): any | null {
  try {
    if (process.versions?.electron) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require('electron')?.safeStorage || null
    }
  } catch {}
  return null
}

const AES_PREFIX = Buffer.from('CAES1:')

function getLocalAesKey(vaultFilePath: string): Buffer {
  const envSecret = process.env.CODEX_VAULT_SECRET?.trim()
  if (envSecret) {
    return crypto.createHash('sha256').update(envSecret).digest()
  }
  const keyFile = path.join(path.dirname(vaultFilePath), '.vault.key')
  if (fs.existsSync(keyFile)) {
    const existing = fs.readFileSync(keyFile, 'utf-8').trim()
    if (existing.length >= 32) {
      return crypto.createHash('sha256').update(existing).digest()
    }
  }
  const dir = path.dirname(keyFile)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const generated = crypto.randomBytes(32).toString('hex')
  fs.writeFileSync(keyFile, generated, { encoding: 'utf-8', mode: 0o600 })
  return crypto.createHash('sha256').update(generated).digest()
}

function encryptAesGcm(plaintext: string, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([AES_PREFIX, iv, tag, enc])
}

function decryptAesGcm(raw: Buffer, key: Buffer): string {
  const payload = raw.subarray(AES_PREFIX.length)
  const iv = payload.subarray(0, 12)
  const tag = payload.subarray(12, 28)
  const ciphertext = payload.subarray(28)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf-8')
}

export class Vault {
  private filePath: string
  private accounts: Map<string, Account> = new Map()
  private initialized: boolean = false

  constructor(customPath?: string) {
    const userData = getAppDataDir()
    this.filePath = customPath || path.join(userData, 'vault.enc')
  }

  public async init(): Promise<void> {
    if (this.initialized) return

    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath)
        let jsonStr = ''
        const safeStorage = getSafeStorage()

        if (raw.subarray(0, AES_PREFIX.length).equals(AES_PREFIX)) {
          jsonStr = decryptAesGcm(raw, getLocalAesKey(this.filePath))
        } else if (safeStorage && safeStorage.isEncryptionAvailable()) {
          try {
            jsonStr = safeStorage.decryptString(raw)
          } catch {
            // Trường hợp file chưa mã hoá hoặc format cũ
            jsonStr = raw.toString('utf-8')
          }
        } else {
          jsonStr = raw.toString('utf-8')
        }

        const data = JSON.parse(jsonStr)
        if (Array.isArray(data)) {
          this.accounts.clear()
          for (const item of data) {
            const parsed = AccountSchema.safeParse(item)
            if (parsed.success) {
              this.accounts.set(parsed.data.id, parsed.data)
            }
          }
        }
      }
    } catch (err) {
      console.error('[Vault] Failed to load vault, starting with empty store:', err)
      this.accounts.clear()
    }

    this.initialized = true
  }

  private async persist(): Promise<void> {
    const list = Array.from(this.accounts.values())
    const jsonStr = JSON.stringify(list, null, 2)
    let buffer: Buffer
    const safeStorage = getSafeStorage()

    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      buffer = safeStorage.encryptString(jsonStr)
    } else if (!process.versions?.electron && process.env.NODE_ENV !== 'test') {
      buffer = encryptAesGcm(jsonStr, getLocalAesKey(this.filePath))
    } else {
      buffer = Buffer.from(jsonStr, 'utf-8')
    }

    // Ghi atomic qua file tạm rồi đổi tên để tránh hỏng file nếu bị crash
    const tmpFile = `${this.filePath}.tmp.${Date.now()}`
    const dir = path.dirname(this.filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    fs.writeFileSync(tmpFile, buffer)
    fs.renameSync(tmpFile, this.filePath)
  }

  public async list(): Promise<Account[]> {
    await this.init()
    return Array.from(this.accounts.values())
  }

  public async get(id: string): Promise<Account | undefined> {
    await this.init()
    return this.accounts.get(id)
  }

  public async getByEmail(email: string): Promise<Account | undefined> {
    await this.init()
    const lower = email.trim().toLowerCase()
    return Array.from(this.accounts.values()).find((a) => a.email.toLowerCase() === lower)
  }

  public async upsert(account: Account): Promise<void> {
    await this.init()
    const validated = AccountSchema.parse(account)
    const lowerEmail = validated.email.trim().toLowerCase()

    // 1. Kiểm tra xem email này đã tồn tại trong vault chưa
    const existingForEmail = Array.from(this.accounts.values()).find(
      (a) => a.email.trim().toLowerCase() === lowerEmail
    )

    if (existingForEmail) {
      // Đã có account cho email này: luôn dùng lại ID ban đầu của email đó để tránh trùng lặp
      if (validated.id !== existingForEmail.id) {
        this.accounts.delete(validated.id)
        validated.id = existingForEmail.id
      }
    } else {
      // Email mới: kiểm tra xem ID này có bị trùng với account khác đã có trong vault không
      const existingWithSameId = this.accounts.get(validated.id)
      if (existingWithSameId && existingWithSameId.email.trim().toLowerCase() !== lowerEmail) {
        // ID này đang thuộc về một email khác! Tuyệt đối không được ghi đè! Cấp UUID mới
        validated.id = crypto.randomUUID()
      }
    }

    this.accounts.set(validated.id, validated)
    await this.persist()
  }

  public async replaceEmail(
    oldEmail: string,
    newEmail: string,
    updates?: Partial<Account>
  ): Promise<Account> {
    await this.init()
    const oldLower = oldEmail.trim().toLowerCase()
    const newLower = newEmail.trim().toLowerCase()
    const now = new Date().toISOString()

    const existingOld = Array.from(this.accounts.values()).find(
      (a) => a.email.trim().toLowerCase() === oldLower
    )
    const existingNew = Array.from(this.accounts.values()).find(
      (a) => a.email.trim().toLowerCase() === newLower
    )

    if (existingNew && existingOld && existingNew.id !== existingOld.id) {
      this.accounts.delete(existingNew.id)
    }

    const base: Account = existingOld ||
      existingNew || {
        id: crypto.randomUUID(),
        email: newLower,
        twoFactorStatus: 'unknown',
        status: 'expired',
        tags: [],
        createdAt: now,
        updatedAt: now
      }

    const updated = AccountSchema.parse({
      ...base,
      ...updates,
      id: base.id,
      email: newLower,
      updatedAt: now
    })

    this.accounts.set(updated.id, updated)
    await this.persist()
    return updated
  }

  public async delete(id: string): Promise<boolean> {
    await this.init()
    const existed = this.accounts.delete(id)
    if (existed) {
      await this.persist()
    }
    return existed
  }

  public async clear(): Promise<void> {
    await this.init()
    this.accounts.clear()
    await this.persist()
  }
}

export const vault = new Vault()
