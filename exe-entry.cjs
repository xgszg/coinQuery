'use strict'
/**
 * 独立 exe 启动入口（供 @yao-pkg/pkg 打包使用）。
 *
 * pkg 不支持 ESM 的动态 import()，因此 server 端由 esbuild 预先打包为
 * 单文件 CJS（server.bundle.cjs）后，这里用 require 加载。
 * pkg 会把 scripts 与 assets 放进只读 snapshot，__dirname 指向虚拟路径，
 * 所以显式把资源根目录指向 snapshot 内的 dist 与 .env。
 */
const path = require('node:path')

const rootDir = __dirname

if (!process.env.APP_ROOT_DIR) process.env.APP_ROOT_DIR = rootDir
if (!process.env.APP_STATIC_DIR) process.env.APP_STATIC_DIR = path.join(rootDir, 'dist')
process.env.SERVER_SERVE_STATIC = 'true'
if (!process.env.OPEN_BROWSER) process.env.OPEN_BROWSER = 'true'

console.log(`[启动] 资源目录: ${rootDir}`)

require('./server.bundle.cjs')
