import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const serverPort = env.SERVER_PORT || '3001'

  return {
    plugins: [vue()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      open: true,
      proxy: {
        // 前端 /coin-api/* 转发到本地后端服务，避免跨域
        '/coin-api': {
          target: `http://127.0.0.1:${serverPort}`,
          changeOrigin: true,
          // 转发 X-Forwarded-For，使后端能拿到真实客户端 IP（用于省份定位）
          xfwd: true,
          rewrite: (path) => path.replace(/^\/coin-api/, '')
        }
      }
    }
  }
})
