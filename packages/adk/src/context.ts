import { ADK_CONTEXT } from "./generated/context.js";

export { ADK_CONTEXT };

/** A fresh copy of a pinned file, addressed by its exact path relative to starter/. */
export function contextFile(path: string): { path: string; sha256: string; text: string } {
  const entry = ADK_CONTEXT.files.find((file) => file.path === path);
  if (!entry) throw new Error(`Unknown ADK context path: ${path}`);
  return { ...entry };
}
