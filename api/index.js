// Vercel serverless entry. The real handler (server/vercelEntry.ts and
// the whole Express app) is bundled by esbuild into dist-server/index.js
// during the Vercel build (see scripts/build-vercel-api.mjs and
// buildCommand in vercel.json). This committed shim exists so Vercel
// detects the function and its file tracer follows the bundle's bare
// package imports into node_modules. Importing the TypeScript source
// directly does NOT work: @vercel/node transpiles only this entry and
// nft cannot parse the .ts graph, so server code and packages were
// missing from the deployed function (FUNCTION_INVOCATION_FAILED:
// Cannot find module '/var/task/server/index.ts').
export { default } from '../dist-server/index.js';
