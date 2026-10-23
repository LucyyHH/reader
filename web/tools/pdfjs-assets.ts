import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import type { Plugin } from 'vite';

/** Keep all PDF decoding resources on this server and in the PWA cache. */
export function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const folders = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
  return {
    name: 'reader-pdfjs-assets',
    async generateBundle() {
      for (const folder of folders) {
        const entries = await readdir(resolve(root, folder), { recursive: true, withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const path = resolve(entry.parentPath, entry.name);
          const relative = path.slice(root.length + 1).split(sep).join('/');
          this.emitFile({ type: 'asset', fileName: `pdfjs/${relative}`, source: await readFile(path) });
        }
      }
    },
    configureServer(server) {
      // import.meta.url resolves under /src/formats/ in Vite's dev server.
      server.middlewares.use('/src/pdfjs', (request, response, next) => {
        let relative: string;
        try { relative = decodeURIComponent((request.url ?? '').split('?')[0]!).replace(/^\/+/, ''); }
        catch { next(); return; }
        const file = resolve(root, relative);
        if (!folders.some(folder => file.startsWith(`${resolve(root, folder)}${sep}`))) { next(); return; }
        const stream = createReadStream(file);
        stream.on('error', () => { if (!response.headersSent) next(); else response.destroy(); });
        response.setHeader('content-type', extname(file) === '.wasm' ? 'application/wasm' : 'application/octet-stream');
        stream.pipe(response);
      });
    },
  };
}
