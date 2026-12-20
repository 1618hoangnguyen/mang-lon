import zlib from 'zlib'
import { describe, it, expect } from 'vitest'
import { buildExportDownloadPayload, buildZipBuffer } from '../src/main/exporters/zipBuilder'

function parseZipEntries(zip: Buffer): Array<{ name: string; content: string }> {
  const entries: Array<{ name: string; content: string }> = []
  let offset = 0
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8)
    const compressedSize = zip.readUInt32LE(offset + 18)
    const uncompressedSize = zip.readUInt32LE(offset + 22)
    const nameLen = zip.readUInt16LE(offset + 26)
    const extraLen = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = zip.subarray(nameStart, nameStart + nameLen).toString('utf-8')
    const dataStart = nameStart + nameLen + extraLen
    const compressed = zip.subarray(dataStart, dataStart + compressedSize)
    expect(method).toBe(8)
    const raw = zlib.inflateRawSync(compressed)
    expect(raw.length).toBe(uncompressedSize)
    entries.push({ name, content: raw.toString('utf-8') })
    offset = dataStart + compressedSize
  }
  // Immediately after local entries must be central directory header
  expect(zip.readUInt32LE(offset)).toBe(0x02014b50)
  // End of buffer must be EOCD signature
  expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50)
  expect(zip.readUInt16LE(zip.length - 12)).toBe(entries.length)
  return entries
}

describe('Web Export download payload & ZIP builder', () => {
  it('returns raw file payload directly for single-file exports', () => {
    const txt = buildExportDownloadPayload(
      [{ name: '2fa_credentials_123.txt', content: 'a@b.com|pass|SECRET' }],
      'twoFactor'
    )
    expect(txt.fileName).toBe('2fa_credentials_123.txt')
    expect(txt.mimeType).toBe('text/plain; charset=utf-8')
    expect(txt.filesCount).toBe(1)
    expect(txt.body.toString('utf-8')).toBe('a@b.com|pass|SECRET')

    const csv = buildExportDownloadPayload(
      [{ name: 'accounts_export_123.csv', content: 'id,email\n1,a@b.com' }],
      'csv'
    )
    expect(csv.mimeType).toBe('text/csv; charset=utf-8')

    const json = buildExportDownloadPayload(
      [{ name: 'nineRouter_export_123.json', content: '[{"email":"a@b.com"}]' }],
      'nineRouter'
    )
    expect(json.mimeType).toBe('application/json; charset=utf-8')
  })

  it('packs multi-file exports (e.g. CPA) into a valid PKZIP archive', () => {
    const files = [
      { name: 'codex-a_example_com.json', content: JSON.stringify({ email: 'a@example.com', note: 'Xin chào' }) },
      { name: 'codex-b_example_com.json', content: JSON.stringify({ email: 'b@example.com', token: 'tok-123' }) }
    ]
    const dl = buildExportDownloadPayload(files, 'cpa')
    expect(dl.fileName).toMatch(/^cpa_export_\d+\.zip$/)
    expect(dl.mimeType).toBe('application/zip')
    expect(dl.filesCount).toBe(2)

    const extracted = parseZipEntries(dl.body)
    expect(extracted).toEqual(files)
  })

  it('produces valid ZIP buffer directly via buildZipBuffer', () => {
    const zip = buildZipBuffer([{ name: 'hello.txt', content: 'world' }])
    expect(parseZipEntries(zip)).toEqual([{ name: 'hello.txt', content: 'world' }])
  })
})
