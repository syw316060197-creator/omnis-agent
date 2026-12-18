import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  root: 'src/ui', plugins: [vue()], base: '/',
  build: { outDir: '../../dist/ui', emptyOutDir: true, sourcemap: false },
  server: { port: 4319, strictPort: true, proxy: { '/api/': { target: 'http://127.0.0.1:4318', changeOrigin: true } } },
})
