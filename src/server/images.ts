import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "./db";
import { ensure } from "./errors";
import { images, members } from "./schema";
import { resolveAccess, type Actor } from "./team";
import { EVIDENCE_PHOTO_HOURS, MAX_EVIDENCE_PHOTO_BYTES, MAX_PUBLIC_PHOTO_BYTES } from "../lib/photo-limits";

const types = ["image/jpeg", "image/webp", "image/png"];
export const maxImageBytes = MAX_PUBLIC_PHOTO_BYTES;
export function imageByteLimit(proof: boolean) { return proof ? MAX_EVIDENCE_PHOTO_BYTES : maxImageBytes; }

/**
 * Store a photo. Menu, checklist and logo photos are the owner's and are public by
 * address. Proof photos taken at checkout can come from anyone on the team, and are
 * served only to people on the business.
 */
export async function saveImage(actor: Actor, type: string, data: Buffer, proof = false, face = false, requestedId?: string, document = false) {
  ensure(types.includes(type), "Use a JPEG, PNG or WebP photo.", 415);
  ensure(data.byteLength > 0 && data.byteLength <= imageByteLimit(proof), "That photo is too large. Try again.", 413);
  return getDb().transaction(async (tx) => {
    const access = await resolveAccess(tx, actor);
    ensure(access, "Create your business first.", 404);
    // Anyone on the team can add their own profile photo.
    ensure(proof || face || access.member.owner, "Only the owner can add photos.", 400);
    const id = requestedId ?? crypto.randomUUID();
    ensure(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id), "Invalid photo identifier.");
    if (requestedId) {
      // A retry sends the same photo again. Compare fingerprints, so the stored one stays in the database.
      // The lock keeps the clean-up below from taking it meanwhile.
      const [prior] = await tx.select({ businessId: images.businessId, userId: images.userId, type: images.type, private: images.private,
        hash: sql<string>`encode(sha256(${images.data}), 'hex')` }).from(images).where(eq(images.id, id)).for("update");
      if (prior) {
        ensure((prior.businessId === access.business.id || prior.userId === actor.id) && prior.type === type && prior.private === proof && prior.hash === createHash("sha256").update(data).digest("hex"), "Photo identifier already in use.", 409);
        // The till change that uses this photo hasn't arrived yet, so its 24 hours start again.
        if (proof) await tx.update(images).set({ createdAt: new Date().toISOString() }).where(eq(images.id, id));
        return (proof ? "/api/proofs/" : "/api/images/") + id;
      }
    }
    await tx.insert(images).values({
      id,
      businessId: access.business.id,
      type,
      data,
      private: proof,
      // An ID photo starts out as the uploader's. Saving the details hands it to their owner.
      ...(proof && document ? { memberId: access.member.id } : {}),
      // Profile photos and IDs belong to the account, so they show on every business it's on.
      ...((proof && document) || (!proof && face) ? { userId: actor.id } : {}),
      createdAt: new Date().toISOString(),
    });
    return (proof ? "/api/proofs/" : "/api/images/") + id;
  });
}

/**
 * Delete receipt, proof and booth photos a day after they upload, so the free database doesn't fill
 * up. This can't be undone. Photos that belong to a person (IDs, faces) and public ones always stay.
 */
export async function purgeOldProofs(limit = 50) {
  const db = getDb();
  const old = db.select({ id: images.id }).from(images)
    .where(and(eq(images.private, true), isNull(images.userId), isNull(images.memberId),
      lt(images.createdAt, sql`now() - make_interval(hours => ${EVIDENCE_PHOTO_HOURS})`)))
    .orderBy(images.createdAt).limit(limit).for("update", { skipLocked: true });
  await db.delete(images).where(inArray(images.id, old));
}

/** Postgres sends raw bytes as hex, twice their size. Base64 adds a third instead. */
const photoColumns = {
  type: images.type,
  data: sql<Buffer>`encode(${images.data}, 'base64')`.mapWith((text: string) => Buffer.from(text, "base64")),
};

export async function readImage(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const [row] = await getDb()
    .select(photoColumns)
    .from(images)
    .where(and(eq(images.id, id), eq(images.private, false)));
  return row ?? null;
}

/**
 * A proof photo, only for someone on the business it was taken for. An ID photo, only for the
 * person it belongs to and the owners of any business that person is on.
 */
export async function readProof(actor: Actor, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const [row] = await getDb()
    .select(photoColumns)
    .from(images)
    .where(and(
      eq(images.id, id),
      eq(images.private, true),
      sql`case
        when ${images.userId} is not null then ${images.userId} = ${actor.id} or exists (
          select 1 from ${members} viewer
          join ${members} person on person.business_id = viewer.business_id
          where viewer.user_id = ${actor.id} and viewer.owner and person.user_id = ${images.userId})
        else exists (
          select 1 from ${members} viewer
          where viewer.business_id = ${images.businessId} and viewer.user_id = ${actor.id}
            and (${images.memberId} is null or viewer.id = ${images.memberId} or viewer.owner))
      end`,
    ))
    .limit(1);
  return row ?? null;
}
