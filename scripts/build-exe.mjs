/**
 * 构建独立 Windows exe：
 *   1) esbuild 把 ESM 后端打包为单文件 CJS（pkg 不支持动态 import）
 *   2) pkg 把 CJS + dist + .env 打进自包含 exe
 */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entry = path.join(rootDir, 'server/index.js')
const bundleOut = path.join(rootDir, 'server.bundle.cjs')

console.log('[1/2] esbuild 打包后端 -> server.bundle.cjs')
await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundleOut,
  // import.meta.url 在 CJS 下不可用，改为 false 让 config.js 走 process.cwd() 兜底，
  // 运行时的真实资源目录由 exe-entry.cjs 通过 APP_ROOT_DIR 指定。
  define: { 'import.meta.url': 'undefined' },
  logLevel: 'warning'
})

console.log('[2/2] pkg 打包 -> release/coin-query.exe')
execFileSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['pkg', 'exe-entry.cjs', '--target', 'node22-win-x64', '--output', 'release/coin-query.exe'],
  { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' }
)

console.log('[完成] release/coin-query.exe')
