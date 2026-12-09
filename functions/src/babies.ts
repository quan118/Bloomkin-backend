import { onDocumentCreated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { z } from 'zod';
import { auth, bucket, db } from './admin.js';
import { paths, type PremiumState } from './model.js';
import { parseInput, requireAuth, requireOwner } from './util.js';

/** Deletes all of a baby's photos. Throws if any are left, after trying every one of them. */
async function deleteBabyPhotos(babyId: string): Promise<void> {
  try {
    await bucket().deleteFiles({ prefix: `babies/${babyId}/`, force: true });
  } catch (err) {
    // With `force`, files that could not be deleted come back as a list. "Not found" there
    // means something else, such as onLogPhotosChanged, deleted the file first.
    if (Array.isArray(err) && err.every((e: { code?: unknown }) => e.code === 404)) return;
    logger.error('Could not delete baby photos', { babyId, err });
    throw new HttpsError('internal', 'Could not delete all photos. Try again.');
  }
}

/**
 * Removes a baby, everything under it, its photos and everyone's membership entries.
 *
 * Throws if anything could not be deleted, and is safe to run again. The baby, its owner
 * member and the owner's membership go last, all at once. Until then the app still shows
 * the owner the baby, and deleteAccount can still find it.
 */
export async function deleteBabyCompletely(babyId: string): Promise<void> {
  const babyRef = db().doc(paths.baby(babyId));
  const ownerId = (await babyRef.get()).get('ownerId') as string | undefined;

  // Followers go first, so they can't add more while the rest is deleted. Each one's two
  // documents go together, because the member is how a retry finds the membership.
  const members = await db().collection(paths.members(babyId)).get();
  for (const m of members.docs.filter((d) => d.get('role') !== 'owner')) {
    const batch = db().batch();
    batch.delete(m.ref);
    batch.delete(db().doc(paths.membership(m.id, babyId)));
    await batch.commit();
  }

  // Not recursiveDelete(babyRef): that deletes the baby even if something under it fails.
  for (const collection of await babyRef.listCollections()) {
    if (collection.id !== 'members') await db().recursiveDelete(collection);
  }
  await deleteBabyPhotos(babyId);

  await db().runTransaction(async (tx) => {
    // Read again, in case someone accepted an invite in the meantime.
    const remaining = await tx.get(db().collection(paths.members(babyId)));
    const uids = new Set(remaining.docs.map((m) => m.id));
    if (ownerId) uids.add(ownerId); // Their member may be missing after an older failed deletion.
    for (const uid of uids) {
      tx.delete(db().doc(paths.member(babyId, uid)));
      tx.delete(db().doc(paths.membership(uid, babyId)));
    }
    tx.delete(babyRef);
  });

  // Nobody can upload any more. This catches a photo the owner's app uploaded during the
  // deletion. A failure is only logged (above), because a retry can't find the baby now.
  await deleteBabyPhotos(babyId).catch(() => undefined);
}

export const deleteBaby = onCall(async (req) => {
  const uid = requireAuth(req);
  const { babyId } = parseInput(z.object({ babyId: z.string().min(1) }), req.data);
  await requireOwner(babyId, uid);
  await deleteBabyCompletely(babyId);
  return { ok: true };
});

/** A new baby inherits the owner's active Premium, so followers get it too. */
export const onBabyCreated = onDocumentCreated('babies/{babyId}', async (event) => {
  const ownerId = event.data?.get('ownerId') as string | undefined;
  if (!ownerId) return;
  const premium = (await db().doc(paths.user(ownerId)).get()).get('premium') as PremiumState | undefined;
  if (premium?.active) {
    await event.data!.ref.update({ premium: { ...premium, ownerId } });
  }
});

/** Babies that count toward the free limit: everything except ended pregnancies. */
export function countsTowardLimit(stage: unknown): boolean {
  return stage === 'pregnancy' || stage === 'born';
}

/**
 * Keeps `users/{uid}.ownedBabies` up to date. The security rules read it to stop a free
 * account from creating more babies than the free plan allows. It is counted again from
 * scratch each time, so it can't drift.
 */
export const onBabyWritten = onDocumentWritten('babies/{babyId}', async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  const ownerId = (after?.ownerId ?? before?.ownerId) as string | undefined;
  if (!ownerId) return;
  if (before && after && countsTowardLimit(before.stage) === countsTowardLimit(after.stage)) return;

  // Skip owners whose account is being deleted, so their user doc isn't brought back.
  try {
    await auth().getUser(ownerId);
  } catch {
    return;
  }

  const owned = await db().collection('babies').where('ownerId', '==', ownerId).select('stage').get();
  const ownedBabies = owned.docs.filter((d) => countsTowardLimit(d.get('stage'))).length;
  const userRef = db().doc(paths.user(ownerId));
  if (after) {
    await userRef.set({ ownedBabies }, { merge: true });
    return;
  }
  // deleteAccount may have removed the user doc since the check above, so don't create it.
  await userRef.update({ ownedBabies }).catch((err: unknown) => {
    if ((err as { code?: number }).code !== 5) throw err; // 5 = NOT_FOUND
  });
});
