/**
 * Length limits on a capability request's title and description, checked before the planner
 * model (or anything else) receives them: on create, on update, and again on decompose for a
 * stored row.
 *
 * The description limit is the one the spec already sets for a composition request's
 * natural-language description (ComposeRequestSchema). The title limit matches the summary length
 * this server already cuts a request to when it publishes an intent.
 */
import { ComposeRequestSchema } from "@pcc/spec";

export const REQUEST_DESCRIPTION_MAX_CHARS: number = (() => {
  const max = ComposeRequestSchema.shape.description.unwrap().maxLength;
  if (typeof max !== "number") throw new Error("ComposeRequestSchema.description has no maximum length");
  return max;
})();
export const REQUEST_TITLE_MAX_CHARS = 200;

export type RequestTextRefusal = {
  error: "request_text_too_long" | "request_text_invalid";
  field: "title" | "description";
  max?: number;
};

/** Null when both texts are acceptable; otherwise the named refusal. Absent fields pass (updates). */
export function requestTextRefusal(texts: { title?: unknown; description?: unknown }): RequestTextRefusal | null {
  for (const [field, max] of [["title", REQUEST_TITLE_MAX_CHARS], ["description", REQUEST_DESCRIPTION_MAX_CHARS]] as const) {
    const value = texts[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return { error: "request_text_invalid", field };
    if (value.length > max) return { error: "request_text_too_long", field, max };
  }
  return null;
}
