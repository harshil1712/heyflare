import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// Vitest loads wrangler.jsonc assets from ./dist; a stub is enough. It needs <head>, where /authorize puts the consent data.
const dir = join(process.cwd(), "dist");
if (!existsSync(join(dir, "index.html"))) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><head></head><body></body></html>\n");
}
