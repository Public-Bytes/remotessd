// Lets Node load code that imports "cloudflare:workers" (the OAuth library does) for offline tests:
//   node --import ./test/workers-stub.mjs test/<test>.mjs
import { register } from "node:module";

// The flags of wrangler.jsonc that the OAuth library reads (CIMD needs global_fetch_strictly_public).
globalThis.Cloudflare = { compatibilityFlags: { nodejs_compat: true, global_fetch_strictly_public: true } };

const stub = "data:text/javascript," + encodeURIComponent(
  "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "export const env = {};\n");
register("data:text/javascript," + encodeURIComponent(
  `export async function resolve(s, c, next) { return s === "cloudflare:workers" ? { url: ${JSON.stringify(stub)}, shortCircuit: true } : next(s, c); }`));
