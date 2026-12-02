import "server-only";
import { adminClient } from "./supabase/admin";
import { ApiError } from "./http";
import { logError, redact } from "./log";

/** Append-only audit trail. Redaction is recursive so nested payloads cannot leak secrets. */
export async function audit(actorId: string | null, action: string, entityType: string, entityId: string | null, metadata: Record<string, unknown> = {}) {
  const clean = redact(metadata) as Record<string, unknown>;
  const { error } = await adminClient().from("audit_logs").insert({ actor_id: actorId, action, entity_type: entityType, entity_id: entityId, metadata: clean });
  if (error) logError("audit.write_failed", error, { action });
  return !error;
}

/**
 * FAIL-CLOSED audit for privileged or destructive actions: the action must not proceed if its intent cannot be
 * recorded. Use BEFORE performing the mutation. Where possible, the database transaction also writes its outcome row.
 */
export async function auditStrict(actorId: string | null, action: string, entityType: string, entityId: string | null, metadata: Record<string, unknown> = {}) {
  if (!(await audit(actorId, action, entityType, entityId, metadata))) {
    throw new ApiError(503, "audit_unavailable", "This action is temporarily unavailable. Try again shortly.");
  }
}
