import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  deleteDoc,
  doc,
  getDoc,
  increment,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from "firebase/firestore";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getFirebaseDb } from "../lib/firebase";
import { togglePoemLike } from "../lib/likes";
import { migrateLikes } from "./firebaseUtils";

vi.mock("../lib/firebase", () => ({
  getFirebaseDb: vi.fn(),
  getFirebaseAuth: vi.fn(),
}));

const NEW_UID = "new-user";
const OLD_UID = "anon-user";
const POEM_IDS = ["poem-a", "poem-b"];

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-auth-overhaul",
    firestore: {
      rules: readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8"),
      host: "127.0.0.1",
      port: 8080,
    },
  });
});

afterEach(async () => {
  await testEnv.clearFirestore();
});

afterAll(async () => {
  await testEnv.cleanup();
});

describe("like migration", () => {
  it("counts each migrated like once, and skips poems with no document", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "poems", "poem-a"), { likes: 1 });
      await setDoc(doc(adminDb, "poems", "poem-b"), { likes: 1 });
    });

    const userDb = testEnv.authenticatedContext(NEW_UID).firestore();
    const written = await migrateLikes(
      { uid: OLD_UID, poemIds: [...POEM_IDS, "poem-gone"] },
      NEW_UID,
      // rules-unit-testing carries its own copy of the Firestore type, but the
      // instance is the same client SDK at runtime.
      userDb as unknown as Firestore
    );

    expect(written).toBe(2);

    for (const poemId of POEM_IDS) {
      const like = await getDoc(doc(userDb, "likes", `${poemId}_${NEW_UID}`));
      expect(like.exists()).toBe(true);
      expect(like.data()).toMatchObject({
        poemId,
        userId: NEW_UID,
      });
      expect(typeof like.data()?.timestamp.toDate).toBe("function");

      // The anonymous like doc stays, so the account's like is counted too.
      const poem = await getDoc(doc(userDb, "poems", poemId));
      expect(poem.data()?.likes).toBe(2);
    }
  });

  it("writes only the likes the account does not already have", async () => {
    const existingTimestamp = new Date("2020-01-01T00:00:00.000Z");

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "poems", "poem-a"), { likes: 1 });
      await setDoc(doc(adminDb, "poems", "poem-b"), { likes: 1 });
      await setDoc(doc(adminDb, "likes", `poem-a_${NEW_UID}`), {
        poemId: "poem-a",
        userId: NEW_UID,
        timestamp: existingTimestamp,
      });
    });

    const userDb = testEnv.authenticatedContext(NEW_UID).firestore();

    const written = await migrateLikes(
      { uid: OLD_UID, poemIds: POEM_IDS },
      NEW_UID,
      userDb as unknown as Firestore
    );

    expect(written).toBe(1);

    const alreadyThere = await getDoc(
      doc(userDb, "likes", `poem-a_${NEW_UID}`)
    );
    expect(alreadyThere.data()?.timestamp.toDate().toISOString()).toBe(
      existingTimestamp.toISOString()
    );

    const migrated = await getDoc(doc(userDb, "likes", `poem-b_${NEW_UID}`));
    expect(migrated.exists()).toBe(true);

    // A second run finds everything present and commits no batch at all.
    await expect(
      migrateLikes(
        { uid: OLD_UID, poemIds: POEM_IDS },
        NEW_UID,
        userDb as unknown as Firestore
      )
    ).resolves.toBe(0);
  });

  it("cannot write a like doc for another user", async () => {
    const intruderDb = testEnv.authenticatedContext("someone-else").firestore();

    await assertFails(
      setDoc(doc(intruderDb, "likes", `poem-a_${NEW_UID}`), {
        poemId: "poem-a",
        userId: NEW_UID,
        timestamp: new Date(),
      })
    );
  });

  it("cannot read the old anonymous likes after the uid changes", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "likes", `poem-a_${OLD_UID}`), {
        poemId: "poem-a",
        userId: OLD_UID,
        timestamp: new Date(),
      });
    });

    const userDb = testEnv.authenticatedContext(NEW_UID).firestore();

    await assertFails(getDoc(doc(userDb, "likes", `poem-a_${OLD_UID}`)));
  });
});

describe("like counter", () => {
  const LIKE_ID = `poem-a_${NEW_UID}`;
  const record = { poemId: "poem-a", userId: NEW_UID, timestamp: new Date() };

  async function seed(poem: object, liked = false) {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "poems", "poem-a"), poem);
      if (liked) await setDoc(doc(adminDb, "likes", LIKE_ID), record);
    });
  }

  function user() {
    return testEnv
      .authenticatedContext(NEW_UID)
      .firestore() as unknown as Firestore;
  }

  /** One batch: optionally add or remove the like doc, then write the counter. */
  function batched(
    like: "add" | "remove" | "none",
    ...counts: Array<number | ReturnType<typeof increment>>
  ) {
    const db = user();
    const batch = writeBatch(db);
    if (like === "add") batch.set(doc(db, "likes", LIKE_ID), record);
    if (like === "remove") batch.delete(doc(db, "likes", LIKE_ID));
    for (const likes of counts) {
      batch.update(doc(db, "poems", "poem-a"), { likes });
    }
    return batch.commit();
  }

  it("lets the app like and unlike", async () => {
    await seed({ likes: 5 });
    const db = user();
    vi.mocked(getFirebaseDb).mockReturnValue(db);

    for (const expected of [
      { liked: true, likes: 6 },
      { liked: false, likes: 5 },
    ]) {
      await expect(togglePoemLike("poem-a", NEW_UID)).resolves.toEqual(expected);
      const poem = await getDoc(doc(db, "poems", "poem-a"));
      expect(poem.data()?.likes).toBe(expected.likes);
    }
  });

  it("lets the app like and unlike a poem with no counter yet", async () => {
    await seed({ title: "t" });
    vi.mocked(getFirebaseDb).mockReturnValue(user());

    await expect(togglePoemLike("poem-a", NEW_UID)).resolves.toEqual({
      liked: true,
      likes: 1,
    });
    await expect(togglePoemLike("poem-a", NEW_UID)).resolves.toEqual({
      liked: false,
      likes: 0,
    });
  });

  it("lets the app unlike when there is no counter", async () => {
    await seed({ title: "t" }, true);
    vi.mocked(getFirebaseDb).mockReturnValue(user());

    await expect(togglePoemLike("poem-a", NEW_UID)).resolves.toEqual({
      liked: false,
      likes: 0,
    });
  });

  it("rejects creating or deleting a like doc without the counter", async () => {
    await seed({ likes: 5 });
    await assertFails(setDoc(doc(user(), "likes", LIKE_ID), record));
    await assertFails(batched("add"));

    await seed({ likes: 5 }, true);
    await assertFails(deleteDoc(doc(user(), "likes", LIKE_ID)));
    await assertFails(batched("remove"));
  });

  it("rejects a like doc for a poem with no document", async () => {
    await assertFails(setDoc(doc(user(), "likes", LIKE_ID), record));
  });

  it("lets the app unlike when the counter is already zero", async () => {
    await seed({ likes: 0 }, true);
    vi.mocked(getFirebaseDb).mockReturnValue(user());

    await expect(togglePoemLike("poem-a", NEW_UID)).resolves.toEqual({
      liked: false,
      likes: 0,
    });
  });

  it("rejects a counter change without a like doc change", async () => {
    await seed({ likes: 5 });
    const poem = doc(user(), "poems", "poem-a");
    for (const likes of [6, 4, 500]) {
      await assertFails(updateDoc(poem, { likes }));
    }

    await seed({ likes: 5 }, true);
    await assertFails(updateDoc(poem, { likes: 6 }));
    await assertFails(updateDoc(poem, { likes: 4 }));
  });

  it("rejects the wrong amount or direction", async () => {
    await seed({ likes: 5 });
    await assertFails(batched("add", 7));
    await assertFails(batched("add", 4));

    await seed({ likes: 5 }, true);
    await assertFails(batched("remove", 3));
    await assertFails(batched("remove", 6));
  });

  it("rejects writing the counter twice in one batch", async () => {
    await seed({ likes: 5 });
    await assertFails(batched("add", increment(1), increment(1)));
    await assertFails(batched("add", 6, 7));

    await seed({ likes: 5 }, true);
    await assertFails(batched("remove", increment(-1), increment(-1)));
  });

  it("rejects using someone else's like doc", async () => {
    await seed({ likes: 5 });
    const db = testEnv
      .authenticatedContext("someone-else")
      .firestore() as unknown as Firestore;
    const batch = writeBatch(db);
    batch.set(doc(db, "likes", LIKE_ID), record);
    batch.update(doc(db, "poems", "poem-a"), { likes: increment(1) });
    await assertFails(batch.commit());
  });
});
