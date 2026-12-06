import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * OpenAPI contract — source of truth is api-docs/swagger.json (peer API layout).
 * Served at GET /v1/openapi.json (and /api-docs/swagger.json).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const swaggerPath = path.resolve(here, "../../api-docs/swagger.json");

function loadOpenApiSpec(): Record<string, unknown> {
  const raw = fs.readFileSync(swaggerPath, "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

export const openApiSpec = loadOpenApiSpec();

export function getSwaggerPath(): string {
  return swaggerPath;
}
