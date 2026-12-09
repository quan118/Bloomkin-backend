// Checks that deleting a baby or an account can be retried after it fails partway.
// The functions run in this process, so a test can make one step fail, against the
// Auth, Firestore and Storage emulators. Triggers run in the Functions emulator.
// Run with: npm run test:integration
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteAccount } from '../../functions/src/account.js';
import { auth, bucket, db } from '../../functions/src/admin.js';
import { deleteBaby, onBabyWritten } from '../../functions/src/babies.js';

for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST']) {
  // These tests use admin access, so they must never reach a real project.
  if (!process.env[name]) throw new Error(`${name} is not set. Run: npm run test:integration`);
}

let nextId = 0;
const unique = (name: string) => `${name}-${Date.now()}-${nextId++}`;

const asUser = (uid: string, data: unknown = {}) => ({ auth: { uid, token: {} }, data }) as never;
const runDeleteBaby = (uid: string, babyId: string) => deleteBaby.run(asUser(uid, { babyId }));
const runDeleteAccount = (uid: string) => deleteAccount.run(asUser(uid));

async function createUser(name: string): Promise<string> {
  const uid = unique(name);
  await auth().createUser({ uid });
  await db().doc(`users/${uid}`).set({ displayName: name });
  return uid;
}

/** A baby with two followers, some data, and two photos that no log points at. */
async function createFamily() {
  const [owner, editor, viewer] = await Promise.all([createUser('owner'), createUser('editor'), createUser('viewer')]);
  const babyId = unique('baby');
  const baby = db().doc(`babies/${babyId}`);

  const batch = db().batch();
  batch.set(baby, { name: 'Na', stage: 'born', ownerId: owner, region: 'asia' });
  for (const [uid, role] of [[owner, 'owner'], [editor, 'editor'], [viewer, 'viewer']] as const) {
    batch.set(baby.collection('members').doc(uid), { role, relation: 'other', displayName: role });
    batch.set(db().doc(`users/${uid}/memberships/${babyId}`), { role, relation: 'other' });
  }
  batch.set(baby.collection('logs').doc('l1'), { type: 'note', createdBy: owner });
  batch.set(baby.collection('appointments').doc('a1'), { title: 'Checkup', createdBy: owner });
  batch.set(baby.collection('tasks').doc('t1'), { title: 'Buy diapers', createdBy: editor });
  const invite = db().collection('invites').doc(unique('invite'));
  batch.set(invite, { babyIds: [babyId], createdBy: owner, usedAt: null });
  await batch.commit();

  // The log trigger can't clean these up, so only deleting the baby can.
  for (const photo of ['p1', 'p2']) {
    await bucket().file(`babies/${babyId}/logs/l1/${photo}.jpg`).save('photo', { resumable: false });
  }
  return { babyId, owner, editor, viewer, invite: invite.path };
}

type Family = Awaited<ReturnType<typeof createFamily>>;

/** Everything that is still stored for a baby. */
async function leftovers({ babyId, owner, editor, viewer }: Family): Promise<string[]> {
  const baby = db().doc(`babies/${babyId}`);
  const collections = await baby.listCollections();
  const docs = (await Promise.all(collections.map((c) => c.listDocuments()))).flat();
  const memberships = [owner, editor, viewer].map((uid) => db().doc(`users/${uid}/memberships/${babyId}`));
  const snaps = await db().getAll(baby, ...memberships);
  const [files] = await bucket().getFiles({ prefix: `babies/${babyId}/` });
  return [
    ...snaps.filter((s) => s.exists).map((s) => s.ref.path),
    ...docs.map((d) => d.path),
    ...files.map((f) => f.name),
  ];
}

const exists = async (path: string) => (await db().doc(path).get()).exists;

/**
 * Makes the nth write to Firestore or Storage fail. With `thenStop`, every later write
 * fails too, as if the function had timed out there.
 */
function failWrite(n: number, thenStop: boolean) {
  let writes = 0;
  const shouldFail = () => {
    writes += 1;
    return writes === n || (thenStop && writes > n);
  };
  // 7 = PERMISSION_DENIED, which the SDK doesn't retry by itself.
  const error = () => Object.assign(new Error('injected failure'), { code: 7 });

  const firestore = db() as unknown as { request: (method: string, ...rest: unknown[]) => Promise<unknown> };
  const request = firestore.request.bind(firestore);
  vi.spyOn(firestore, 'request').mockImplementation((method, ...rest) =>
    (method === 'commit' || method === 'batchWrite') && shouldFail()
      ? Promise.reject(error())
      : request(method, ...rest),
  );

  const bucketPrototype = Object.getPrototypeOf(bucket()) as ReturnType<typeof bucket>;
  const deleteFiles = bucketPrototype.deleteFiles as (this: unknown, query: unknown) => Promise<void>;
  vi.spyOn(bucketPrototype, 'deleteFiles').mockImplementation(function (this: unknown, query: unknown) {
    return shouldFail() ? Promise.reject(error()) : deleteFiles.call(this, query);
  } as never);

  return { happened: () => writes >= n };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs a deletion with each write failing in turn, until it gets through without reaching one. */
async function failEachWrite(
  thenStop: boolean,
  run: (family: Family) => Promise<unknown>,
  check: (family: Family, failed: boolean) => Promise<void>,
): Promise<number> {
  for (let n = 1; ; n++) {
    const family = await createFamily();
    const failure = failWrite(n, thenStop);
    const failed = await run(family).then(
      () => false,
      () => true,
    );
    vi.restoreAllMocks();
    if (!failure.happened()) {
      expect(failed).toBe(false);
      return n - 1;
    }
    await check(family, failed);
  }
}

describe.each([
  { name: 'when one write fails', thenStop: false },
  { name: 'when the function stops partway', thenStop: true },
])('retrying a deletion $name', ({ thenStop }) => {
  it('finishes deleting a baby', { timeout: 120_000 }, async () => {
    const steps = await failEachWrite(
      thenStop,
      (f) => runDeleteBaby(f.owner, f.babyId),
      async (f, failed) => {
        if (failed) {
          // The app needs all three to show the baby, so the owner can delete it again.
          expect(await exists(`babies/${f.babyId}`)).toBe(true);
          expect(await exists(`babies/${f.babyId}/members/${f.owner}`)).toBe(true);
          expect(await exists(`users/${f.owner}/memberships/${f.babyId}`)).toBe(true);
          await runDeleteBaby(f.owner, f.babyId);
        }
        expect(await leftovers(f)).toEqual([]);
      },
    );
    expect(steps).toBeGreaterThan(3);
  });

  it('finishes deleting an account', { timeout: 120_000 }, async () => {
    const steps = await failEachWrite(
      thenStop,
      (f) => runDeleteAccount(f.owner),
      async (f, failed) => {
        if (failed) {
          await auth().getUser(f.owner); // Still able to sign in and try again.
          await runDeleteAccount(f.owner);
        }
        expect(await leftovers(f)).toEqual([]);
        expect(await exists(f.invite)).toBe(false);
        expect(await exists(`users/${f.owner}`)).toBe(false);
        await expect(auth().getUser(f.owner)).rejects.toThrow();
        // Followers keep their own accounts.
        expect(await exists(`users/${f.editor}`)).toBe(true);
        await auth().getUser(f.editor);
      },
    );
    expect(steps).toBeGreaterThan(3);
  });
});

describe('deleting an account', () => {
  it('finds an owned baby whose owner member and membership are already gone', async () => {
    const family = await createFamily();
    await db().doc(`babies/${family.babyId}/members/${family.owner}`).delete();
    await db().doc(`users/${family.owner}/memberships/${family.babyId}`).delete();

    await runDeleteAccount(family.owner);
    expect(await leftovers(family)).toEqual([]);
  });

  it('only leaves the babies the user follows, also after a retry', async () => {
    const family = await createFamily();
    const { babyId, owner, editor, viewer } = family;
    const before = await leftovers(family);

    failWrite(2, true);
    await expect(runDeleteAccount(editor)).rejects.toThrow();
    vi.restoreAllMocks();
    await runDeleteAccount(editor);

    const gone = [`users/${editor}/memberships/${babyId}`, `babies/${babyId}/members/${editor}`];
    expect(await leftovers(family)).toEqual(before.filter((path) => !gone.includes(path)));
    await expect(auth().getUser(editor)).rejects.toThrow();
    await Promise.all([auth().getUser(owner), auth().getUser(viewer)]);
  });
});

describe('deleting a baby', () => {
  it('is still only for the owner', async () => {
    const family = await createFamily();
    const before = await leftovers(family);
    for (const uid of [family.editor, family.viewer, await createUser('stranger')]) {
      await expect(runDeleteBaby(uid, family.babyId)).rejects.toMatchObject({ code: 'permission-denied' });
    }
    expect(await leftovers(family)).toEqual(before);
  });

  it('deletes the other photos when one fails, and the last one on a retry', async () => {
    const family = await createFamily();
    const filePrototype = Object.getPrototypeOf(bucket().file('any')) as { delete: () => Promise<unknown> };
    vi.spyOn(filePrototype, 'delete').mockRejectedValueOnce(new Error('injected failure'));
    await expect(runDeleteBaby(family.owner, family.babyId)).rejects.toMatchObject({ code: 'internal' });
    vi.restoreAllMocks();

    const photos = (await leftovers(family)).filter((path) => path.endsWith('.jpg'));
    expect(photos).toHaveLength(1);
    expect(await exists(`babies/${family.babyId}/members/${family.owner}`)).toBe(true);

    await runDeleteBaby(family.owner, family.babyId);
    expect(await leftovers(family)).toEqual([]);
  });

  it('treats a photo that something else just deleted as done', async () => {
    const family = await createFamily();
    const filePrototype = Object.getPrototypeOf(bucket().file('any')) as { delete: () => Promise<unknown> };
    const remove = filePrototype.delete;
    vi.spyOn(filePrototype, 'delete').mockImplementationOnce(async function (this: unknown) {
      await remove.call(this);
      throw Object.assign(new Error('No such object'), { code: 404 });
    });

    await runDeleteBaby(family.owner, family.babyId);
    expect(await leftovers(family)).toEqual([]);
  });

  it('also deletes a photo uploaded while the rest is being deleted', async () => {
    const family = await createFamily();
    const bucketPrototype = Object.getPrototypeOf(bucket()) as ReturnType<typeof bucket>;
    const deleteFiles = bucketPrototype.deleteFiles as (this: unknown, query: unknown) => Promise<void>;
    vi.spyOn(bucketPrototype, 'deleteFiles').mockImplementationOnce(async function (this: unknown, query: unknown) {
      await deleteFiles.call(this, query);
      await bucket().file(`babies/${family.babyId}/logs/l1/late.jpg`).save('photo', { resumable: false });
    } as never);

    await runDeleteBaby(family.owner, family.babyId);
    expect(await leftovers(family)).toEqual([]);
  });
});

describe('onBabyWritten, when a baby is deleted', () => {
  const babyDeleted = (ownerId: string) =>
    onBabyWritten.run({
      data: { before: { data: () => ({ ownerId, stage: 'born' }) }, after: { data: () => undefined } },
    } as never);

  it('updates how many babies the owner has', async () => {
    const owner = await createUser('owner');
    await db().doc(`users/${owner}`).update({ ownedBabies: 1 });
    await babyDeleted(owner);
    expect((await db().doc(`users/${owner}`).get()).get('ownedBabies')).toBe(0);
  });

  it('does not bring back a user doc that deleteAccount has just removed', async () => {
    const owner = await createUser('owner');
    await db().doc(`users/${owner}`).delete(); // The Auth account is removed after this.
    await babyDeleted(owner);
    expect(await exists(`users/${owner}`)).toBe(false);
  });
});
