// Bundle the Vercel serverless entry (server/vercelEntry.ts + the whole
// Express app graph) into dist-server/index.js with esbuild.
//
// Why: the codebase imports TypeScript sources with explicit .ts
// extensions (Node type-stripping locally). @vercel/node transpiles
// only the api/ entry file and @vercel/nft cannot parse the .ts
// graph, so a direct `import '../server/index.ts'` deployed a
// function with no server code and no traced node_modules — it
// crashed at import. Bundling app code to plain JS and leaving
// packages external lets nft trace express/pg/sharp/onnxruntime-node/
// tesseract.js etc. from the bundle's bare imports. Native binaries
// stay in node_modules (see excludeFiles in vercel.json).
import { buildSync } from 'esbuild';
import fs from 'node:fs';

fs.mkdirSync('dist-server', { recursive: true });
buildSync({
  entryPoints: ['server/vercelEntry.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  outfile: 'dist-server/index.js',
  logLevel: 'info',
});
