import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { Vault } from '../src/main/store/vault'
import { Account } from '../src/main/store/models'

describe('Vault upsert and collision handling', () => {
  let tempFile: string
  let vault: Vault

  beforeEach(() => {
    tempFile = path.join(os.tmpdir(), `test-vault-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`)
    vault = new Vault(tempFile)
  })

  afterEach(() => {
    if (fs.existsSync(tempFile)) {
      try {
        fs.unlinkSync(tempFile)
      } catch {}
    }
  })

  it('prevents different accounts with identical workspace ID from overwriting each other', async () => {
    const sharedWorkspaceId = 'shared-team-workspace-123'

    const account1: Account = {
      id: sharedWorkspaceId,
      email: 'user1@example.com',
      chatgptAccountId: sharedWorkspaceId,
      planType: 'team',
      status: 'ok',
      twoFactorStatus: 'unknown',
      tags: ['team'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    await vault.upsert(account1)
    const listAfter1 = await vault.list()
    expect(listAfter1).toHaveLength(1)
    expect(listAfter1[0].email).toBe('user1@example.com')

    // Account 2 comes from the same Team workspace and callers mistakenly pass the same workspace ID as id
    const account2: Account = {
      id: sharedWorkspaceId,
      email: 'user2@example.com',
      chatgptAccountId: sharedWorkspaceId,
      planType: 'team',
      status: 'ok',
      twoFactorStatus: 'unknown',
      tags: ['team'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    await vault.upsert(account2)
    const listAfter2 = await vault.list()

    // Both accounts must coexist! Account 1 must NOT be overwritten!
    expect(listAfter2).toHaveLength(2)

    const acc1Found = await vault.getByEmail('user1@example.com')
    const acc2Found = await vault.getByEmail('user2@example.com')

    expect(acc1Found).toBeDefined()
    expect(acc1Found?.email).toBe('user1@example.com')

    expect(acc2Found).toBeDefined()
    expect(acc2Found?.email).toBe('user2@example.com')

    // Their internal Vault IDs must be distinct!
    expect(acc1Found?.id).not.toBe(acc2Found?.id)
  })

  it('updates an existing account and preserves its original id', async () => {
    const originalId = 'uuid-original-123'
    const account: Account = {
      id: originalId,
      email: 'user@example.com',
      planType: 'free',
      status: 'ok',
      twoFactorStatus: 'unknown',
      tags: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    await vault.upsert(account)

    // Re-upsert with different id passed
    const updated: Account = {
      id: 'some-new-id',
      email: 'user@example.com',
      planType: 'plus',
      status: 'ok',
      twoFactorStatus: 'enabled',
      tags: ['updated'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }

    await vault.upsert(updated)
    const list = await vault.list()
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe(originalId)
    expect(list[0].planType).toBe('plus')
  })
})
