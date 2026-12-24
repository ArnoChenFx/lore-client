import babel from '@rolldown/plugin-babel'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Tauri 在移动端开发时会通过环境变量注入宿主地址；桌面开发则保持本机回环地址。
const tauriHost = process.env.TAURI_DEV_HOST

export default defineConfig({
  plugins: [
    react(),
    // React Compiler：经 @rolldown/plugin-babel 在 Oxc 转换管线中按需执行 Babel 编译，
    // 自动记忆组件与 Hook（target 19 使用 React 内置 react/compiler-runtime）；
    // 无法安全编译的函数默认跳过，不阻断构建。插件内部按代码特征过滤，仅客户端环境生效。
    babel({ presets: [reactCompilerPreset({ target: '19' })] })
  ],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: tauriHost ?? '127.0.0.1',
    hmr: tauriHost
      ? {
          protocol: 'ws',
          host: tauriHost,
          port: 1421
        }
      : undefined,
    watch: {
      // 本地构建、中间测试证据和截图都不参与模块依赖。监听它们会增加冷启动开销并触发无关的刷新。
      ignored: ['**/nsh/**', '**/src-tauri/**', '**/.browser-profile/**', '**/artifacts/**', '**/docs/note/**']
    }
  }
})
