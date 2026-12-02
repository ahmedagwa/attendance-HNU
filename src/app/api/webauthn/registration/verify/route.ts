import { verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { z } from "zod";
import { requireActor } from "@/lib/auth";
import { adminClient } from "@/lib/supabase/admin";
import { ApiError, json, readBody, route } from "@/lib/http";
import { rateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { label } from "@/lib/validation";
import { toBytea } from "@/lib/bytea";
import { rp } from "@/lib/webauthn";

const schema = z.strictObject({
  response: z.looseObject({ id: z.string().max(1024), rawId: z.string().max(1024), type: z.literal("public-key"), response: z.looseObject({}) }),
  nickname: label(0, 60).optional(),
});

export const POST = route(async (req) => {
  const actor = await requireActor("student");
  await rateLimit(`webauthn-reg-verify:${actor.id}`, 300, 10);
  const { response, nickname } = await readBody(req, schema);
  const db = adminClient();

  // The database deletes and returns the challenge in one operation. Parallel
  // verification requests cannot both read and reuse the same challenge.
  const { data: consumed, error: consumeError } = await db.rpc("consume_webauthn_registration_challenge", {
    p_user_id: actor.id,
  });
  if (consumeError) throw new ApiError(503, "challenge_unavailable", "The registration challenge could not be checked. Start again.");
  const challenge = Array.isArray(consumed) ? consumed[0] : consumed;
  if (!challenge || new Date(challenge.expires_at).getTime() < Date.now()) {
    throw new ApiError(400, "challenge_expired", "Registration timed out. Start again.");
  }

  const { rpID, origin } = rp();
  let info;
  try {
    const verified = await verifyRegistrationResponse({
      response: response as unknown as RegistrationResponseJSON,
      expectedChallenge: challenge.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!verified.verified || !verified.registrationInfo) throw new Error("not verified");
    info = verified.registrationInfo;
  } catch (error) {
    await audit(actor.id, "webauthn.registration_failed", "user", actor.id, {
      reason: error instanceof Error ? error.message.slice(0, 160) : "error",
    });
    throw new ApiError(400, "registration_failed", "We couldn't verify that passkey. Try again.");
  }

  const { error: insertError } = await db.from("webauthn_credentials").insert({
    user_id: actor.id,
    credential_id: info.credential.id,
    public_key: toBytea(info.credential.publicKey),
    sign_count: info.credential.counter,
    transports: info.credential.transports ?? null,
    device_type: info.credentialDeviceType,
    backup_eligible: info.credentialDeviceType === "multiDevice",
    backed_up: info.credentialBackedUp,
    nickname: nickname || null,
  });
  if (insertError?.code === "23505") throw new ApiError(409, "credential_exists", "That passkey is already registered.");
  if (insertError) throw new ApiError(503, "passkey_save_failed", "The passkey was verified but could not be saved. Start registration again.");

  await audit(actor.id, "webauthn.registered", "user", actor.id, {
    device_type: info.credentialDeviceType,
    backed_up: info.credentialBackedUp,
  });
  return json({ ok: true, deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp });
});
