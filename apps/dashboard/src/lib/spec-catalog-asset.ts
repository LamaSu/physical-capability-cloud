import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { SPEC_CATALOG_PATH, SPEC_CATALOG_SCHEMA } from "./spec-catalog.js";

export const SPEC_CATALOG_ASSET = "spec-catalog/catalog.json";

export function specCatalogAsset(): Plugin {
  let root = "";
  return {
    name: "pcc-spec-catalog",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    generateBundle() {
      const source = readFileSync(resolve(root, "../..", SPEC_CATALOG_PATH));
      const catalog = JSON.parse(source.toString("utf8"));
      if (catalog?.schema !== SPEC_CATALOG_SCHEMA) {
        throw new Error("Invalid spec catalog schema");
      }
      this.emitFile({ type: "asset", fileName: SPEC_CATALOG_ASSET, source });
    },
  };
}
