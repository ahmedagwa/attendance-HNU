import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { auditStrict } from "@/lib/audit";
import { reason, universityId } from "@/lib/validation";

const schema = z.strictObject({
  universityId, revokePasskeys: z.boolean().default(true), revokeDevices: z.boolean().default(true), reason: reason(5, 300),
}).refine((v) => v.revokePasskeys || v.revokeDevices, { message: "Choose at least one recovery action." });

/** Lost-phone recovery: credential and device revocations commit together with their audit row. */
export const POST = route(async (req) => {
  const actor = await requireActor("admin");
  const body = await readBody(req, schema);
  const db = adminClient();
  const { data: user, error: userError } = await db.from("profiles")
    .select("id, role").eq("university_id", body.universityId).maybeSingle();
  if (userError) throw new ApiError(503, "recovery_unavailable", "The student account could not be checked. Try again.");
  if (!user || user.role !== "student") throw new ApiError(404, "not_found", "No student with that university ID.");

  await auditStrict(actor.id, "account.recovery.requested", "user", user.id, {
    reason: body.reason,
    revokePasskeys: body.revokePasskeys,
    revokeDevices: body.revokeDevices,
  });

  const { data, error } = await db.rpc("apply_account_recovery", {
    p_actor_id: actor.id,
    p_user_id: user.id,
    p_revoke_passkeys: body.revokePasskeys,
    p_revoke_devices: body.revokeDevices,
    p_reason: body.reason,
  });
  if (error) throw new ApiError(503, "recovery_failed", "The recovery changes could not be completed. No partial recovery was applied.");
  const result = Array.isArray(data) ? data[0] : data;
  if (!result) throw new ApiError(503, "recovery_failed", "The recovery changes could not be confirmed. Try again.");
  return json({ passkeysRevoked: result.passkeys_revoked, devicesRevoked: result.devices_revoked });
});
