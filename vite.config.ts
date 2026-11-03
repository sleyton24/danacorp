import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
  return {
    root: '.',
    server: {
      port: 3000,
      host: '0.0.0.0',
      proxy: {
        '/api': 'http://localhost:3001',
        '/uploads': 'http://localhost:3001',
      },
    },
    plugins: [react()],
    // NOTA: la API key de Gemini ya NO se inyecta en el bundle (se usaba define para
    // process.env.API_KEY). La extracción con IA ahora va por el backend.
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
        // Stub html2canvas — jspdf-autotable depends on it but we only use
        // the `body:` API (not `html:` DOM capture), so html2canvas is never called.
        // This removes ~200 KB from the production bundle.
        'html2canvas': path.resolve(__dirname, 'src/__stubs__/html2canvas.ts'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          // React cambia muy poco entre despliegues: en su propio chunk el navegador lo
          // mantiene en caché y cada release solo baja el código de la app.
          // Por ruta y no por nombre: { react: ['react','react-dom'] } no captura
          // react-dom/client ni scheduler, que quedaban dentro del chunk de la app.
          manualChunks: (id) =>
            /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id) ? 'react' : undefined,
        },
      },
    },
  };
});
