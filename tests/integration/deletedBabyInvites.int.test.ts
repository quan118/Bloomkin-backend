// Checks that an invite can't add anyone to a baby that has been deleted.
// The functions run in this process, against the Auth, Firestore and Storage emulators.
// Run with: npm run test:integration
import { describe, expect, it } from 'vitest';
import { db } from '../../functions/src/admin.js';
import { deleteBaby } from '../../functions/src/babies.js';
import { generateInviteCode } from '../../functions/src/inviteCode.js';
import { acceptInvite, previewInvite } from '../../functions/src/invites.js';

for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
  // These tests use admin access, so they must never reach a real project.
  if (!process.env[name]) throw new Error(`${name} is not set. Run: npm run test:integration`);
}

let nextId = 0;
const unique = (name: string) => `${name}-${Date.now()}-${nextId++}`;

const asUser = (uid: string, data: unknown) => ({ auth: { uid, token: {} }, data }) as never;
const accept = (uid: string, code: string) => acceptInvite.run(asUser(uid, { code }));
const preview = (code: string) => previewInvite.run({ data: { code } } as never);
const removeBaby = (owner: string, babyId: string) => deleteBaby.run(asUser(owner, { babyId }));

const get = (path: string) => db().doc(path).get();
const memberPath = (babyId: string, uid: string) => `babies/${babyId}/members/${uid}`;
const membershipPath = (babyId: string, uid: string) => `users/${uid}/memberships/${babyId}`;

async function addMember(babyId: string, uid: string, role: string) {
  const batch = db().batch();
  batch.set(db().doc(memberPath(babyId, uid)), { role, relation: 'other', displayName: role });
  batch.set(db().doc(membershipPath(babyId, uid)), { role, relation: 'other' });
  await batch.commit();
}

async function createBaby(owner: string): Promise<string> {
  const babyId = unique('baby');
  await db().doc(`babies/${babyId}`).set({ name: babyId, stage: 'born', ownerId: owner, region: 'asia' });
  await addMember(babyId, owner, 'owner');
  return babyId;
}

/** The same document that createInvite writes. */
async function createInvite(owner: string, babyIds: string[]): Promise<string> {
  const code = generateInviteCode();
  const now = Date.now();
  await db().doc(`invites/${code}`).create({
    babyIds,
    role: 'editor',
    relation: 'father',
    createdBy: owner,
    createdAt: new Date(now),
    expiresAt: new Date(now + 60 * 60 * 1000),
    usedBy: null,
    usedAt: null,
  });
  return code;
}

async function expectJoined(babyId: string, uid: string, role = 'editor') {
  expect((await get(memberPath(babyId, uid))).get('role')).toBe(role);
  expect((await get(membershipPath(babyId, uid))).get('role')).toBe(role);
}

async function expectNotJoined(babyId: string, uid: string) {
  expect((await get(memberPath(babyId, uid))).exists).toBe(false);
  expect((await get(membershipPath(babyId, uid))).exists).toBe(false);
}

describe('an invite after a baby is deleted', () => {
  it('still works normally when no baby was deleted', async () => {
    const [owner, guest] = [unique('owner'), unique('guest')];
    const babyIds = [await createBaby(owner), await createBaby(owner)];
    const code = await createInvite(owner, babyIds);

    expect(await preview(code)).toMatchObject({ babies: babyIds.map((id) => ({ id })) });
    expect(await accept(guest, code)).toEqual({ babyIds });
    for (const babyId of babyIds) await expectJoined(babyId, guest);
    expect((await get(`invites/${code}`)).get('usedBy')).toBe(guest);
  });

  it('is not found when its only baby was deleted, and stays unused', async () => {
    const [owner, guest] = [unique('owner'), unique('guest')];
    const babyId = await createBaby(owner);
    const code = await createInvite(owner, [babyId]);
    await removeBaby(owner, babyId);

    const notFound = { code: 'not-found', message: 'invite-not-found' };
    // Twice, because the first try must not turn it into "already used".
    for (let i = 0; i < 2; i++) {
      await expect(accept(guest, code)).rejects.toMatchObject(notFound);
      await expectNotJoined(babyId, guest);
    }
    await expect(preview(code)).rejects.toMatchObject(notFound);

    const invite = await get(`invites/${code}`);
    expect(invite.data()).toMatchObject({ usedBy: null, usedAt: null });
  });

  it('adds people only to the babies that still exist', async () => {
    const [owner, guest] = [unique('owner'), unique('guest')];
    const [deleted, kept] = [await createBaby(owner), await createBaby(owner)];
    const code = await createInvite(owner, [deleted, kept]);
    await removeBaby(owner, deleted);

    expect(await preview(code)).toMatchObject({ babies: [{ id: kept }] });
    expect(await accept(guest, code)).toEqual({ babyIds: [kept] });
    await expectJoined(kept, guest);
    await expectNotJoined(deleted, guest);
    await expect(accept(unique('other'), code)).rejects.toMatchObject({ message: 'invite-used' });
  });

  it('keeps the role of someone who already follows the baby that is left', async () => {
    const [owner, guest] = [unique('owner'), unique('guest')];
    const [deleted, kept] = [await createBaby(owner), await createBaby(owner)];
    await addMember(kept, guest, 'viewer');
    const code = await createInvite(owner, [deleted, kept]);
    await removeBaby(owner, deleted);

    // The same as for any invite to babies they already follow: it's used, and adds nothing.
    expect(await accept(guest, code)).toEqual({ babyIds: [] });
    await expectJoined(kept, guest, 'viewer');
    await expectNotJoined(deleted, guest);
    expect((await get(`invites/${code}`)).get('usedBy')).toBe(guest);
  });

  it('still stops at the member limit of the baby that is left, and stays unused', async () => {
    const [owner, guest] = [unique('owner'), unique('guest')];
    const [deleted, full] = [await createBaby(owner), await createBaby(owner)];
    await addMember(full, unique('partner'), 'editor');
    const code = await createInvite(owner, [deleted, full]);
    await removeBaby(owner, deleted);

    await expect(accept(guest, code)).rejects.toMatchObject({ message: 'family-full' });
    await expectNotJoined(deleted, guest);
    await expectNotJoined(full, guest);
    expect((await get(`invites/${code}`)).get('usedAt')).toBe(null);
  });

  it('leaves nobody behind when it is accepted during the deletion', { timeout: 120_000 }, async () => {
    for (let round = 0; round < 10; round++) {
      const [owner, guest] = [unique('owner'), unique('guest')];
      const babyId = await createBaby(owner);
      const code = await createInvite(owner, [babyId]);

      // Start accepting a little later each round, to land on different steps.
      const accepting = new Promise((resolve) => setTimeout(resolve, round * 5)).then(() => accept(guest, code));
      const [deletion, accepted] = await Promise.allSettled([removeBaby(owner, babyId), accepting]);

      expect(deletion.status).toBe('fulfilled');
      if (accepted.status === 'rejected') expect(accepted.reason).toMatchObject({ message: 'invite-not-found' });
      expect((await get(`babies/${babyId}`)).exists).toBe(false);
      await expectNotJoined(babyId, guest);
    }
  });
});
