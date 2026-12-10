import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const personalBanking = env.VITE_BBVA_PERSONAL_PILOT === 'true';
  const supabaseOrigin = personalBanking ? new URL(env.VITE_SUPABASE_URL).origin : '';
  return {
  base: '/', // For custom domain (www.rialnexus.com)
  server: {
    host: "::",
    port: 8080,
  },
  build: {
    // Aumentar el límite de tamaño del chunk para warnings
    chunkSizeWarningLimit: 1000,
    // Optimizaciones de minificación
    minify: 'terser',
    terserOptions: {
      compress: {
        drop_console: mode === 'production',
        drop_debugger: mode === 'production',
        pure_funcs: mode === 'production' ? ['console.log', 'console.info'] : []
      }
    },
    // Sourcemaps solo en desarrollo
    sourcemap: mode === 'development',
    rollupOptions: {
      output: {
        // Code splitting simplificado para evitar problemas de dependencias
        manualChunks: (id) => {
          // React core + ecosystem - TODO lo que podría depender de React
          // Agrupar todo lo que depende de React en un solo chunk para evitar problemas de carga
          if (
            id.includes('node_modules/react') ||
            id.includes('node_modules/react-dom') ||
            id.includes('node_modules/react-router') ||
            id.includes('@radix-ui') ||
            id.includes('@tanstack/react-query') ||
            id.includes('react-hook-form') ||
            id.includes('@hookform') ||
            id.includes('lucide-react') ||
            id.includes('recharts') || // Usa React para renderizado
            id.includes('react-day-picker') // Componente React
          ) {
            return 'vendor-react-ui';
          }
          // Supabase (independiente de React)
          if (id.includes('@supabase/supabase-js')) {
            return 'vendor-db';
          }
          // Date utilities (independiente de React)
          if (id.includes('date-fns')) {
            return 'vendor-dates';
          }
          // Markdown y syntax highlighting (independiente de React)
          if (id.includes('shiki')) {
            return 'vendor-markdown';
          }
          // NO incluir catch-all para evitar agrupar libs que dependen de React
          // Todo lo demás permanece en el bundle principal para garantizar orden de carga
        },
        // Nombres de archivos con hash para cache
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]'
      }
    }
  },
  plugins: [
    react(),
    mode === "development" && !personalBanking && componentTagger(),
    personalBanking && {
      name: 'local-only-banking-shell',
      transformIndexHtml(html: string) {
        const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data:; connect-src 'self' " + supabaseOrigin + "; object-src 'none'; base-uri 'none'; form-action 'self'";
        return html
          .replace(/<script id="legacy-unicorn-animation"[^>]*>[\s\S]*?<\/script>/, '')
          .replace(/<(?:meta|link)[^>]+https:\/\/(?:cdn\.jsdelivr\.net|lovable\.dev)[^>]+>/g, '')
          .replace('<head>', '<head>\n  <meta http-equiv="Content-Security-Policy" content="' + csp + '">\n  <meta name="robots" content="noindex, nofollow">')
          .replace('<html lang="en" class="dark">', '<html lang="es">');
      },
    }
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  // Optimización de dependencias
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-router-dom',
      '@tanstack/react-query'
    ],
    exclude: ['shiki'] // Shiki puede causar problemas en optimización
  }
};
});
