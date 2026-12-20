const fs = require('fs')
const path = require('path')
const JavaScriptObfuscator = require('javascript-obfuscator')

const outDir = path.resolve(__dirname, '../out')

const mainObfuscatorOptions = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  deadCodeInjection: false,
  debugProtection: false, // Tránh crash do timeout trên một số máy ảo
  disableConsoleOutput: true,
  identifierNamesGenerator: 'hexadecimal',
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  rotateStringArray: true,
  shuffleStringArray: true,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 6,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayEncoding: ['rc4'],
  stringArrayThreshold: 0.8,
  target: 'node',
  transformObjectKeys: true,
  unicodeEscapeSequence: false
}

const rendererObfuscatorOptions = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: true,
  identifierNamesGenerator: 'hexadecimal',
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  rotateStringArray: true,
  shuffleStringArray: true,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 8,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.7,
  target: 'browser',
  transformObjectKeys: false,
  unicodeEscapeSequence: false
}

function obfuscateFile(filePath, options) {
  if (!fs.existsSync(filePath)) return
  console.log(`[Obfuscator] Đang làm rối mã: ${path.relative(outDir, filePath)}`)
  const code = fs.readFileSync(filePath, 'utf-8')
  const obfuscationResult = JavaScriptObfuscator.obfuscate(code, options)
  fs.writeFileSync(filePath, obfuscationResult.getObfuscatedCode(), 'utf-8')
}

function processDirectory(dir, options) {
  if (!fs.existsSync(dir)) return
  const files = fs.readdirSync(dir)
  for (const file of files) {
    const fullPath = path.join(dir, file)
    const stat = fs.statSync(fullPath)
    if (stat.isDirectory()) {
      processDirectory(fullPath, options)
    } else if (file.endsWith('.js')) {
      obfuscateFile(fullPath, options)
    }
  }
}

function run() {
  console.log('🚀 Bắt đầu quá trình mã hóa và làm rối mã nguồn (Anti-Reverse Engineering)...')

  // 1. Obfuscate Main Process
  const mainFile = path.join(outDir, 'main/index.js')
  obfuscateFile(mainFile, mainObfuscatorOptions)

  // 2. Obfuscate Preload
  const preloadFile = path.join(outDir, 'preload/index.js')
  obfuscateFile(preloadFile, mainObfuscatorOptions)

  // 3. Obfuscate Renderer Assets
  const rendererAssetsDir = path.join(outDir, 'renderer/assets')
  processDirectory(rendererAssetsDir, rendererObfuscatorOptions)

  console.log('✅ Hoàn thành làm rối mã nguồn toàn bộ ứng dụng!')
}

run()
