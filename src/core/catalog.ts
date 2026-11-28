// Loads src/catalog/endpoints.json (built from the firmware source by scripts/build-catalog.ts):
// for each endpoint, the menu path, the web pages and the methods the web interface uses.
// `npm run build` copies the file next to the compiled code (dist/catalog/endpoints.json).
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { UsageError } from "./errors.ts";
import { normalizeModule } from "../utils/er8411-backend.ts";

export interface CatalogEndpoint {
  module: string;
  form: string;
  menu: string[][];
  pages: string[];
  methods: string[];
  fields: string[];
}

export interface Catalog {
  source: unknown;
  methodMapping: unknown;
  endpoints: CatalogEndpoint[];
}

const CATALOG_URL = new URL("../catalog/endpoints.json", import.meta.url);

let cached: Catalog | undefined;

export function loadCatalog(): Catalog {
  if (cached) return cached;
  const file = fileURLToPath(CATALOG_URL);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new UsageError(`the endpoint catalog is missing (${file}); build it with \`npm run catalog\`. \`api get\` and \`api call\` work without it.`);
  }
  const parsed = JSON.parse(text) as Catalog;
  if (!parsed || !Array.isArray(parsed.endpoints)) throw new UsageError(`the endpoint catalog has no "endpoints" list: ${file}`);
  for (const e of parsed.endpoints) e.module = normalizeModule(e.module);
  cached = parsed;
  return parsed;
}

export function findEndpoint(module: string, form: string): CatalogEndpoint | undefined {
  const mod = normalizeModule(module);
  return loadCatalog().endpoints.find((e) => e.module === mod && e.form === form);
}

/** Looks an endpoint up without failing when the catalog is missing. */
export function tryFindEndpoint(module: string, form: string): CatalogEndpoint | undefined {
  try {
    return findEndpoint(module, form);
  } catch {
    return undefined;
  }
}

export function menuPath(e: CatalogEndpoint): string {
  return e.menu.map((m) => m.join(" > ")).join("; ");
}
