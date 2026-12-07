import { defineConfig, type Plugin } from 'vite';

function zeroNetworkLeakCspPlugin(): Plugin {
  return {
    name: 'zero-network-leak-csp',
    transformIndexHtml(html, ctx) {
      const connectDirective = ctx.bundle
        ? "connect-src 'none'"
        : "connect-src 'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*";
      const csp = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "worker-src 'self' blob:",
        connectDirective,
        "font-src 'self'",
        "media-src 'none'",
        "object-src 'none'",
        "child-src 'none'",
        "base-uri 'self'",
        "form-action 'none'",
      ].join('; ');
      return html.replace('__CSP_CONTENT__', csp);
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [zeroNetworkLeakCspPlugin()],
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
