import zlib from 'zlib'

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function getDosDateTime(date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear())
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f)
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f)
  return { dosTime, dosDate }
}

/**
 * Đóng gói danh sách file vào buffer .zip chuẩn PKZIP (DEFLATE, cờ UTF-8).
 */
export function buildZipBuffer(files: { name: string; content: string | Buffer }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  const { dosTime, dosDate } = getDosDateTime()
  let offset = 0

  for (const file of files) {
    const safeName = file.name.replace(/^[/\\]+/, '').replace(/\\/g, '/')
    const nameBuf = Buffer.from(safeName, 'utf-8')
    const rawBuf = Buffer.isBuffer(file.content)
      ? file.content
      : Buffer.from(file.content, 'utf-8')
    const compressedBuf = zlib.deflateRawSync(rawBuf)
    const checksum = crc32(rawBuf)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // Local file header signature
    localHeader.writeUInt16LE(20, 4) // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8) // Compression method: DEFLATE
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(compressedBuf.length, 18)
    localHeader.writeUInt32LE(rawBuf.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28) // Extra field length

    localParts.push(localHeader, nameBuf, compressedBuf)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0) // Central directory signature
    centralHeader.writeUInt16LE(20, 4) // Version made by
    centralHeader.writeUInt16LE(20, 6) // Version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10) // Compression method: DEFLATE
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(compressedBuf.length, 20)
    centralHeader.writeUInt32LE(rawBuf.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // Extra length
    centralHeader.writeUInt16LE(0, 32) // Comment length
    centralHeader.writeUInt16LE(0, 34) // Disk number start
    centralHeader.writeUInt16LE(0, 36) // Internal attributes
    centralHeader.writeUInt32LE(0, 38) // External attributes
    centralHeader.writeUInt32LE(offset, 42) // Relative offset of local header

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressedBuf.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // End of central directory signature
  eocd.writeUInt16LE(0, 4) // Number of this disk
  eocd.writeUInt16LE(0, 6) // Disk where central directory starts
  eocd.writeUInt16LE(files.length, 8) // Entries on this disk
  eocd.writeUInt16LE(files.length, 10) // Total entries
  eocd.writeUInt32LE(centralDir.length, 12) // Size of central directory
  eocd.writeUInt32LE(offset, 16) // Offset of central directory
  eocd.writeUInt16LE(0, 20) // Comment length

  return Buffer.concat([...localParts, centralDir, eocd])
}

export function buildExportDownloadPayload(
  files: { name: string; content: string }[],
  format: string
): { fileName: string; mimeType: string; body: Buffer; filesCount: number } {
  if (files.length === 0) {
    throw new Error('Không có file nào được tạo để tải xuống')
  }

  if (files.length === 1) {
    const file = files[0]
    const lower = file.name.toLowerCase()
    const mimeType = lower.endsWith('.json')
      ? 'application/json; charset=utf-8'
      : lower.endsWith('.csv')
      ? 'text/csv; charset=utf-8'
      : 'text/plain; charset=utf-8'
    return {
      fileName: file.name,
      mimeType,
      body: Buffer.from(file.content, 'utf-8'),
      filesCount: 1
    }
  }

  const safeFormat = format.replace(/[^a-zA-Z0-9_-]/g, '') || 'accounts'
  return {
    fileName: `${safeFormat}_export_${Date.now()}.zip`,
    mimeType: 'application/zip',
    body: buildZipBuffer(files),
    filesCount: files.length
  }
}
