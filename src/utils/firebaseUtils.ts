import {
  doc,
  getDoc,
  increment,
  writeBatch,
  type Firestore,
} from "firebase/firestore";

const LIKES_COLLECTION = "likes";
const POEMS_COLLECTION = "poems";

/**
 * The anonymous session whose likes should follow the visitor into a real
 * account. Capture this before signing in: the rules only let you read your own
 * likes, so after the uid changes the old rows are no longer readable.
 */
export type AnonymousLikesSnapshot = {
  uid: string;
  poemIds: string[];
};

/**
 * Copy an anonymous visitor's likes onto their new account.
 *
 * Reads `${poemId}_${toUID}` first because the rules deny updates: `set` on an
 * existing like would count as an update and reject the whole batch. Only
 * missing likes are written, so a rerun after a partial success is safe.
 *
 * The old anonymous docs are left in place, since only their owner can delete
 * them. Each new like doc adds one to its poem's counter, as the rules require.
 *
 * Returns the number of likes written.
 */
export async function migrateLikes(
  snapshot: AnonymousLikesSnapshot,
  toUID: string,
  store: Firestore
): Promise<number> {
  const { uid: fromUID, poemIds } = snapshot;

  if (fromUID === toUID || poemIds.length === 0) return 0;

  const uniquePoemIds = Array.from(new Set(poemIds));

  const existing = await Promise.all(
    uniquePoemIds.map((poemId) =>
      getDoc(doc(store, LIKES_COLLECTION, `${poemId}_${toUID}`))
    )
  );

  const missingPoemIds = uniquePoemIds.filter(
    (_poemId, index) => !existing[index].exists()
  );

  // One batch per poem keeps each write within the rules' access-call limit.
  const written = await Promise.all(
    missingPoemIds.map(async (poemId) => {
      const poemRef = doc(store, POEMS_COLLECTION, poemId);
      // A like can only be written alongside its poem's counter.
      if (!(await getDoc(poemRef)).exists()) return false;

      const batch = writeBatch(store);
      // These like docs are known to be absent, so this is a create.
      batch.set(doc(store, LIKES_COLLECTION, `${poemId}_${toUID}`), {
        poemId,
        userId: toUID,
        timestamp: new Date(),
      });
      batch.update(poemRef, { likes: increment(1) });
      await batch.commit();
      return true;
    })
  );

  const count = written.filter(Boolean).length;
  console.log(`✅ Migrated ${count} likes from ${fromUID} → ${toUID}`);

  return count;
}
