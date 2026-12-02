import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";
import { audit, auditStrict } from "@/lib/audit";
import { email, passwordIssues, personName, universityId } from "@/lib/validation";
import { guid } from "@/lib/ids";
import { logError } from "@/lib/log";

const userSchema = z.strictObject({
  email, fullName: personName, universityId, role: z.enum(["student", "lecturer", "admin"]), password: z.string().max(200),
}).superRefine((u, ctx) => {
  // Student accounts may use a predictable initial password during testing.
  // Keep identifier-based password rejection for staff accounts.
  const issues = passwordIssues(
    u.password,
    u.role === "student" ? {} : { email: u.email, universityId: u.universityId },
  );
  if (issues.length) ctx.addIssue({ code: "custom", path: ["password"], message: `Password ${issues.join("; ")}` });
});

/** Admin-provisioned accounts only. Public sign-up must be disabled in Supabase Auth settings. */
export const POST = route(async (req) => {
  const actor = await requireActor("admin");
  await rateLimit(`admin-users:${actor.id}`, 60, 10);
  const { users } = await readBody(req, z.strictObject({ users: z.array(userSchema).min(1).max(300) }), { maxBytes: 256 * 1024 });
  await auditStrict(actor.id, "user.bulk_create.requested", "user", null, { count: users.length, roles: [...new Set(users.map((u) => u.role))] });
  const db = adminClient();

  const results: Array<{ email: string; ok: boolean; error?: string }> = [];
  for (const u of users) {
    const { data: created, error } = await db.auth.admin.createUser({ email: u.email, password: u.password, email_confirm: true });
    if (error || !created.user) { results.push({ email: u.email, ok: false, error: error?.message ?? "could not create" }); continue; }
    const { error: pErr } = await db.from("profiles").insert({ id: created.user.id, university_id: u.universityId, full_name: u.fullName, role: u.role });
    if (pErr) {
      const { error: cleanupError } = await db.auth.admin.deleteUser(created.user.id);
      if (cleanupError) logError("admin.user_profile_rollback_failed", cleanupError, { code: cleanupError.code });
      results.push({ email: u.email, ok: false, error: pErr.code === "23505" ? "university ID already in use" : "could not save profile" });
      continue;
    }
    await audit(actor.id, "user.created", "user", created.user.id, { role: u.role, university_id: u.universityId });
    results.push({ email: u.email, ok: true });
  }
  return json({ created: results.filter((r) => r.ok).length, results }, 201);
});

const patchSchema = z.strictObject({ id: guid, accountStatus: z.enum(["active", "suspended"]).optional(), role: z.enum(["student", "lecturer", "admin"]).optional() });

export const PATCH = route(async (req) => {
  const actor = await requireActor("admin");
  const body = await readBody(req, patchSchema);
  if (body.id === actor.id) throw new ApiError(409, "self_change", "You can't change your own role or status.");
  if (!body.accountStatus && !body.role) throw new ApiError(400, "invalid_request", "Nothing to update");

  const patch = {
    role: body.role ?? null,
    account_status: body.accountStatus ?? null,
  };
  await auditStrict(actor.id, "user.update.requested", "user", body.id, patch);
  const { data, error } = await adminClient().rpc("guarded_update_profile_admin", {
    p_actor_id: actor.id,
    p_user_id: body.id,
    p_new_role: patch.role,
    p_new_status: patch.account_status,
  });
  if (error) throw new ApiError(503, "update_failed", "Could not safely update that account. Try again.");
  if (data === "not_found") throw new ApiError(404, "account_not_found", "That account no longer exists.");
  if (data === "last_admin") throw new ApiError(409, "last_admin", "The last active administrator cannot be demoted or suspended.");
  if (data === "forbidden") throw new ApiError(403, "forbidden", "You do not have permission to update accounts.");
  if (data === "deletion_in_progress") throw new ApiError(409, "deletion_in_progress", "This account is currently being deleted. Try again shortly.");
  if (data === "self_change") throw new ApiError(409, "self_change", "You can't change your own role or status.");
  if (data !== "updated") throw new ApiError(422, "update_failed", "The account changes were not applied.");
  return json({ ok: true });
});

const deleteSchema = z.strictObject({ id: guid });

/** Permanently remove an account from Supabase Auth and its cascading profile data. */
export const DELETE = route(async (req) => {
  const actor = await requireActor("admin");
  await rateLimit(`admin-users-delete:${actor.id}`, 60, 5);
  const { id } = await readBody(req, deleteSchema);
  if (id === actor.id) throw new ApiError(409, "self_delete", "You can't delete the account you're currently using.");

  const db = adminClient();
  const { data: target, error: targetError } = await db.from("profiles")
    .select("id, role, account_status").eq("id", id).maybeSingle();
  if (targetError) throw new ApiError(503, "lookup_failed", "Could not verify that account.");
  if (!target) throw new ApiError(404, "account_not_found", "That account no longer exists.");

  await auditStrict(actor.id, "user.delete.requested", "user", id, { role: target.role });
  const { data, error } = await db.rpc("prepare_profile_for_deletion", {
    p_actor_id: actor.id,
    p_user_id: id,
  });
  if (error) throw new ApiError(503, "delete_unavailable", "The account could not be prepared for safe deletion. Try again.");
  const prepared = Array.isArray(data) ? data[0] : data;
  if (!prepared) throw new ApiError(503, "delete_unavailable", "The account deletion check could not be confirmed.");
  if (prepared.outcome === "last_admin") throw new ApiError(409, "last_admin", "The last active administrator account cannot be deleted.");
  if (prepared.outcome === "not_found") throw new ApiError(404, "account_not_found", "That account no longer exists.");
  if (prepared.outcome === "forbidden") throw new ApiError(403, "forbidden", "You do not have permission to delete accounts.");
  if (prepared.outcome === "self_change") throw new ApiError(409, "self_delete", "You can't delete the account you're currently using.");
  if (prepared.outcome === "deletion_in_progress") throw new ApiError(409, "deletion_in_progress", "Another deletion request for this account is already running. Try again shortly.");
  if (prepared.outcome !== "prepared" || !prepared.guard_token) throw new ApiError(503, "delete_unavailable", "The account deletion check could not be confirmed.");

  const { error: deleteError } = await db.auth.admin.deleteUser(id);
  if (deleteError) {
    const { data: restored, error: restoreError } = await db.rpc("restore_profile_after_failed_deletion", {
      p_actor_id: actor.id,
      p_user_id: id,
      p_guard_token: prepared.guard_token,
    });
    if (restoreError || restored !== true) {
      logError("admin.user_delete_restore_failed", restoreError ?? new Error("restore returned false"), {
        deleteCode: deleteError.code,
      });
    }
    logError("admin.user_delete_failed", deleteError, { code: deleteError.code, status: deleteError.status });
    throw new ApiError(422, "delete_failed", "The account could not be deleted. Check the server logs for the underlying error.");
  }

  // Do not copy the deleted person's name or university ID into immutable logs.
  await audit(actor.id, "user.deleted", "user", id, { role: target.role });
  return json({ ok: true });
});
