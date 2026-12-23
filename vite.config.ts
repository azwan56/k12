import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  const isCn = process.env.VITE_APP_REGION === 'cn';
  const firebaseStub = path.resolve(__dirname, 'src/lib/stubs/firebase-stub.ts');
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
        ...(isCn
          ? {
              'firebase/app': firebaseStub,
              'firebase/auth': firebaseStub,
              'firebase/firestore': firebaseStub,
              'firebase/functions': firebaseStub,
            }
          : {}),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      ...(isCn
        ? {
            proxy: {
              '/api': {
                target: 'http://127.0.0.1:8787',
                changeOrigin: true,
              },
            },
          }
        : {}),
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            ...(isCn ? {} : { firebase: ['firebase/app', 'firebase/auth', 'firebase/firestore'] }),
            react: ['react', 'react-dom'],
            vendor: ['lucide-react', 'motion']
          }
        }
      }
    }
  };
});
