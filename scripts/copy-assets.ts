// Run by `npm run build` after tsc: copies the non-TypeScript files the CLI reads at run time into
// dist/, next to the compiled code that loads them.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const assets = ["catalog/endpoints.json"];

for (const rel of assets) {
  const from = path.join(root, "src", rel);
  const to = path.join(root, "dist", rel);
  if (!fs.existsSync(from)) {
    console.error(`copy-assets: ${path.relative(root, from)} is missing; run \`npm run catalog\` first`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
