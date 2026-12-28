import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    viteStaticCopy({
      targets: [
        {
          src: 'node_modules/pdfjs-dist/cmaps/*',
          dest: 'cmaps',
          rename: { stripBase: true },
        },
        {
          src: 'node_modules/pdfjs-dist/standard_fonts/*',
          dest: 'standard_fonts',
          rename: { stripBase: true },
        },
      ],
    }),
  ],

  // Tauri 的 CLI 会接管终端输出，别让 Vite 清屏
  clearScreen: false,

  server: {
    // Tauri 的 devUrl 写死了这个端口，所以端口被占用时要报错而不是自动换
    port: 5173,
    strictPort: true,
    // src-tauri 里的改动由 cargo 监听，别让 Vite 重复触发
    watch: { ignored: ['**/src-tauri/**'] },
  },

  build: {
    // Align with Tailwind v4 (`@property` / `color-mix`, Safari 16.4+ /
    // macOS 13.3+ WKWebView) and `ui/tsconfig.json` (`ES2022`).
    target: ['es2022', 'chrome111', 'safari16.4'],
  },
});
