/**
 * Confirmation checks shared by intake validation and private drafts. The
 * package root re-exports its two schemas (IntakeConfirmationEventSchema,
 * IntakeSubjectSchema) through intake/index.ts. Its check functions
 * (authenticatedSubject, confirmationHolds) are exported from this module for
 * intake/index.ts and the private draft, and are not re-exported from the
 * package root.
 */
import { z } from "zod";
import { intakeValueHash } from "./confirmation.js";
import type { IntakeAnswer, IntakeAuthority, IntakeConfirmationEvent, IntakeSubject } from "./index.js";

/** What `validateIntake` requires of an event the authority returns. Parsed
 *  before use, so a malformed event never confirms anything. */
export const IntakeConfirmationEventSchema = z.object({
  schema: z.literal("pcc.intake-confirmation.v1"),
  eventId: z.string().min(1),
  fieldId: z.string().min(1),
  valueHash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  sourceHash: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
  confirmedBy: z.object({
    principal: z.string().min(1),
    authMethod: z.enum(["siwe", "api-key", "session"]),
  }),
  subject: z.object({ deviceRef: z.string().min(1), projectRef: z.string().min(1).optional() }),
  sequence: z.number().int().nonnegative(),
  confirmedAt: z.string().datetime({ offset: true }),
  challenge: z.string().min(1),
  supersededBy: z.string().min(1).nullable(),
  revoked: z.boolean(),
}) satisfies z.ZodType<IntakeConfirmationEvent>;

export const IntakeSubjectSchema = z
  .object({
    operatorRef: z.string().min(1),
    deviceRef: z.string().min(1),
    projectRef: z.string().min(1).optional(),
  })
  .strict() satisfies z.ZodType<IntakeSubject>;

/** The authority's subject, parsed; undefined when it is missing or malformed (then nothing confirms).
 *  @internal */
export function authenticatedSubject(authority: IntakeAuthority | undefined): IntakeSubject | undefined {
  if (!authority) return undefined;
  try {
    const parsed = IntakeSubjectSchema.safeParse(authority.subject);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Is `answer` (for `fieldId`) backed by a confirmation event that `authority`
 *  resolves and that matches it? A missing or malformed subject, a resolver that
 *  throws, a malformed event and any mismatch are "no". An event that throws
 *  while it is read (for example a throwing property getter, met when the event
 *  is parsed) is not caught here: the error escapes to the caller.
 *  validateIntake reports it as unreadable input; the private contract draft
 *  catches it and treats the answer as not confirmed.
 *  @internal */
export function confirmationHolds(fieldId: string, answer: IntakeAnswer, authority: IntakeAuthority | undefined): boolean {
  if (answer.provenance !== "human" && answer.provenance !== "confirmed") return false;
  const subject = authenticatedSubject(authority);
  if (!answer.confirmation || !authority || !subject) return false;

  let resolved: unknown;
  try {
    resolved = authority.resolveConfirmation(answer.confirmation.eventId, { ...subject });
  } catch {
    return false;
  }
  const parsed = IntakeConfirmationEventSchema.safeParse(resolved);
  if (!parsed.success) return false;

  const event = parsed.data;
  if (event.eventId !== answer.confirmation.eventId) return false;
  if (event.fieldId !== fieldId) return false;
  // A value with no exact JSON form hashes to null, and a null hash confirms nothing.
  const valueHash = intakeValueHash(answer.value);
  if (valueHash === null || event.valueHash !== valueHash) return false;
  // The source is bound too: an event that carries a source hash confirms THAT
  // source, so an answer that dropped or changed it is not the confirmed one.
  let expectedSourceHash: string | undefined;
  if (answer.source !== undefined) {
    const sourceHash = intakeValueHash(answer.source);
    if (sourceHash === null) return false;
    expectedSourceHash = sourceHash;
  }
  if (event.sourceHash !== expectedSourceHash) return false;
  // Subject binding: the event must be about THIS device (and project, both ways) and confirmed by THIS operator.
  if (event.subject.deviceRef !== subject.deviceRef) return false;
  if (event.subject.projectRef !== subject.projectRef) return false;
  if (event.confirmedBy.principal !== subject.operatorRef) return false;
  return event.revoked === false && event.supersededBy === null;
}
