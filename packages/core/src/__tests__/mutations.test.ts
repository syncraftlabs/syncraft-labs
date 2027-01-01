import { describe, it, expect, vi } from "vitest";
import {
  createSyncStore,
  generateEncryptionKey,
  isEncryptedPayload,
  SyncraftError,
  type StorageCodec,
} from "../index.js";
import {
  openSyncDB,
  OUTBOX_ARCHIVE_STORE,
  OUTBOX_STORE,
  STATE_KEY,
  STATE_STORE,
} from "../storage/db.js";

type CounterState = {
  count: number;
  label: string;
  items: string[];
};

const INITIAL_STATE: CounterState = {
  count: 0,
  label: "initial",
  items: [],
};

const counterMutations = {
  increment: (draft: CounterState, args: { by: number }) => {
    draft.count += args.by;
  },
  reset: (draft: CounterState) => {
    draft.count = 0;
    draft.label = "reset";
  },
  setLabel: (draft: CounterState, label?: string) => {
    draft.label = label ?? "none";
  },
  addItems: (draft: CounterState, payload: { items: string[] }) => {
    payload.items.push("handler-mutated");
    draft.items.push(...payload.items);
  },
  noop: (_draft: CounterState) => {},
  replace: (draft: CounterState) => ({
    count: draft.count + 100,
    label: "replaced",
    items: [...draft.items],
  }),
  throws: () => {
    throw new Error("handler failed");
  },
};

let testCounter = 0;
function uniqueKey(prefix = "mutations-test"): string {
  testCounter += 1;
  return `${prefix}-${testCounter}-${Date.now()}`;
}

function createDelayedCodec(delayMs = 4): StorageCodec {
  const prefix = "syncraft-mutation-codec:";
  return {
    id: "delayed-reverse-json",
    async encode(value: unknown): Promise<unknown> {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const json = JSON.stringify(value);
      return prefix + Array.from(json).reverse().join("");
    },
    async decode<T>(raw: unknown): Promise<T> {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (typeof raw !== "string" || !raw.startsWith(prefix)) {
        throw new Error("Invalid custom codec payload");
      }
      const json = Array.from(raw.slice(prefix.length)).reverse().join("");
      return JSON.parse(json) as T;
    },
  };
}

describe("Named mutations (store.mutate)", () => {
  it("runs a registered mutation, updates state optimistically, and stores mutation metadata in the outbox", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    const stateListener = vi.fn();
    const outboxListener = vi.fn();
    store.subscribe(stateListener);
    store.subscribeOutbox(outboxListener);

    await store.mutate("increment", { by: 2 });

    expect(store.getSnapshot()).toEqual({
      count: 2,
      label: "initial",
      items: [],
    });
    expect(await store.get()).toEqual({
      count: 2,
      label: "initial",
      items: [],
    });
    expect(stateListener).toHaveBeenCalled();
    expect(outboxListener).toHaveBeenCalled();
    expect(await store.getPendingCount()).toBe(1);

    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.mutation).toEqual({ name: "increment", args: { by: 2 } });
    expect(entry.patches.length).toBeGreaterThan(0);
    expect(entry.inversePatches.length).toBeGreaterThan(0);

    store.destroy();
  });

  it("type-checks required and optional mutation arguments strictly", () => {
    const store = createSyncStore<CounterState, typeof counterMutations>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    const check = async (): Promise<void> => {
      await store.mutate("reset");
      await store.mutate("setLabel");
      await store.mutate("setLabel", "explicit");
      await store.mutate("increment", { by: 1 });
      // @ts-expect-error required mutation arguments must not be omitted
      await store.mutate("increment");
      // @ts-expect-error required mutation argument types must be enforced
      await store.mutate("increment", { by: "wrong" });
    };
    expect(typeof check).toBe("function");
    store.destroy();
  });

  it("supports mutations with no arguments and with optional arguments", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: { ...INITIAL_STATE, count: 7, label: "before" },
      mutations: counterMutations,
    });
    await store.hydrate();

    await store.mutate("reset");
    expect(store.getSnapshot()).toEqual({
      count: 0,
      label: "reset",
      items: [],
    });

    await store.mutate("setLabel");
    expect(store.getSnapshot()?.label).toBe("none");

    await store.mutate("setLabel", "explicit");
    expect(store.getSnapshot()?.label).toBe("explicit");

    const entries = await store.getOutbox();
    expect(entries.map((entry) => entry.mutation)).toEqual([
      { name: "reset", args: undefined },
      { name: "setLabel", args: undefined },
      { name: "setLabel", args: "explicit" },
    ]);

    store.destroy();
  });

  it("rejects prototype keys such as toString and constructor without touching state or outbox", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    await expect(store.mutate("toString" as never)).rejects.toThrow(SyncraftError);
    await expect(store.mutate("toString" as never)).rejects.toThrow(/not registered/i);
    await expect(store.mutate("constructor" as never)).rejects.toThrow(
      /not registered/i,
    );
    await expect(store.mutate("__proto__" as never)).rejects.toThrow(
      /not registered/i,
    );

    expect(store.getSnapshot()).toEqual(INITIAL_STATE);
    expect(await store.getPendingCount()).toBe(0);
    expect(await store.getOutbox()).toHaveLength(0);

    store.destroy();
  });

  it("snapshots the mutations config so later external changes do not affect the store", async () => {
    const mutations = {
      bump: (draft: CounterState) => {
        draft.count += 1;
      },
    };
    const store = createSyncStore<CounterState, typeof mutations>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations,
    });
    await store.hydrate();

    mutations.bump = (draft: CounterState) => {
      draft.count += 1000;
    };
    (mutations as Record<string, unknown>).addedLater = () => {};

    await store.mutate("bump");
    expect(store.getSnapshot()?.count).toBe(1);
    await expect(store.mutate("addedLater" as never)).rejects.toThrow(
      /not registered/i,
    );

    store.destroy();
  });

  it("isolates stored mutation args from caller and handler in-place mutations", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    const callerArgs = { items: ["original"] };
    const pending = store.mutate("addItems", callerArgs);
    callerArgs.items.push("caller-during");
    await pending;
    callerArgs.items.push("caller-after");

    expect(store.getSnapshot()?.items).toEqual(["original", "handler-mutated"]);

    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mutation).toEqual({
      name: "addItems",
      args: { items: ["original"] },
    });

    store.destroy();
  });

  it("rejects non-cloneable mutation arguments without mutating state or outbox", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    const badArgs = { fn: () => "not cloneable" } as unknown as { by: number };
    await expect(store.mutate("increment", badArgs)).rejects.toThrow(SyncraftError);
    await expect(store.mutate("increment", badArgs)).rejects.toThrow(
      /cloneable|structured clone/i,
    );

    expect(store.getSnapshot()).toEqual(INITIAL_STATE);
    expect(await store.getPendingCount()).toBe(0);
    expect(await store.getOutbox()).toHaveLength(0);

    store.destroy();
  });

  it("rejects unknown mutation names and missing mutations config", async () => {
    const withoutMutations = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
    });
    await withoutMutations.hydrate();
    await expect(withoutMutations.mutate("increment" as never, { by: 1 } as never)).rejects.toThrow(
      /not registered/i,
    );
    expect(withoutMutations.getSnapshot()).toEqual(INITIAL_STATE);
    expect(await withoutMutations.getPendingCount()).toBe(0);
    withoutMutations.destroy();

    const withMutations = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await withMutations.hydrate();
    await expect(withMutations.mutate("missing" as never)).rejects.toThrow(
      /not registered/i,
    );
    expect(withMutations.getSnapshot()).toEqual(INITIAL_STATE);
    expect(await withMutations.getPendingCount()).toBe(0);
    withMutations.destroy();
  });

  it("does not change state or enqueue outbox work when the handler throws", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    const stateListener = vi.fn();
    store.subscribe(stateListener);

    await expect(store.mutate("throws")).rejects.toThrow("handler failed");
    expect(store.getSnapshot()).toEqual(INITIAL_STATE);
    expect(stateListener).not.toHaveBeenCalled();
    expect(await store.getPendingCount()).toBe(0);

    store.destroy();
  });

  it("skips outbox entries for no-op mutations and supports root replacements", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    await store.mutate("noop");
    expect(store.getSnapshot()).toEqual(INITIAL_STATE);
    expect(await store.getPendingCount()).toBe(0);

    await store.mutate("replace");
    expect(store.getSnapshot()).toEqual({
      count: 100,
      label: "replaced",
      items: [],
    });
    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mutation).toEqual({ name: "replace", args: undefined });

    store.destroy();
  });

  it("rejects when no state exists yet or the store is not hydrated", async () => {
    const noState = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      mutations: counterMutations,
    });
    await noState.hydrate();
    await expect(noState.mutate("reset")).rejects.toThrow(SyncraftError);
    await expect(noState.mutate("reset")).rejects.toThrow(/no state exists/i);
    expect(await noState.getPendingCount()).toBe(0);
    noState.destroy();

    const notHydrated = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await expect(notHydrated.mutate("reset")).rejects.toThrow(
      /database is not initialized/i,
    );
    expect(notHydrated.getSnapshot()).toBeUndefined();
    notHydrated.destroy();
  });

  it("keeps legacy set() working with or without a mutations config", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();

    await store.set((draft) => {
      draft.count = 4;
    });
    await store.mutate("increment", { by: 3 });

    expect(store.getSnapshot()?.count).toBe(7);
    const entries = await store.getOutbox();
    expect(entries).toHaveLength(2);
    expect(entries[0]!.mutation).toBeUndefined();
    expect(entries[1]!.mutation).toEqual({ name: "increment", args: { by: 3 } });

    store.destroy();
  });

  it("serializes concurrent mutations and preserves chronological ordering", async () => {
    const applied: number[] = [];
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: {
        apply: (draft: CounterState, value: number) => {
          applied.push(value);
          draft.count += value;
        },
      },
    });
    await store.hydrate();

    await Promise.all([store.mutate("apply", 1), store.mutate("apply", 2)]);
    expect(applied).toEqual([1, 2]);
    expect(store.getSnapshot()?.count).toBe(3);

    const entries = await store.getOutbox();
    expect(entries.map((entry) => entry.mutation?.args)).toEqual([1, 2]);
    const timestamps = entries.map((entry) => entry.timestamp);
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));

    store.destroy();
  });

  it("supports mutations in collection storage mode", async () => {
    type CollectionState = Record<string, { id: string; value: number }>;
    const storageKey = uniqueKey("mutations-collection");
    const store = createSyncStore<CollectionState>({
      storageKey,
      storageMode: "collection",
      idField: "id",
      initialState: { a: { id: "a", value: 1 } },
      mutations: {
        bump: (draft: CollectionState, id: string) => {
          const entity = draft[id];
          if (entity) entity.value += 1;
        },
      },
    });
    await store.hydrate();

    await store.mutate("bump", "a");
    expect(await store.get()).toEqual({ a: { id: "a", value: 2 } });
    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mutation).toEqual({ name: "bump", args: "a" });
    store.destroy();

    const reopened = createSyncStore<CollectionState>({
      storageKey,
      storageMode: "collection",
      idField: "id",
      mutations: {
        bump: (draft: CollectionState, id: string) => {
          const entity = draft[id];
          if (entity) entity.value += 1;
        },
      },
    });
    expect(await reopened.hydrate()).toEqual({ a: { id: "a", value: 2 } });
    expect(await reopened.getOutbox()).toHaveLength(1);
    expect((await reopened.getOutbox())[0]!.mutation).toEqual({
      name: "bump",
      args: "a",
    });
    reopened.destroy();
  });

  it("rolls back optimistic state and invokes onRollback when persistence fails", async () => {
    let failOutboxEncode = false;
    const codec: StorageCodec = {
      id: "fail-on-outbox",
      encode(value: unknown) {
        if (
          failOutboxEncode &&
          typeof value === "object" &&
          value !== null &&
          "mutation" in (value as Record<string, unknown>)
        ) {
          throw new Error("outbox encode failed");
        }
        return JSON.stringify(value);
      },
      decode<T>(raw: unknown): T {
        return JSON.parse(raw as string) as T;
      },
    };
    const onRollback = vi.fn();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey(),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
      codec,
      onRollback,
      logger,
    });
    await store.hydrate();

    failOutboxEncode = true;
    await expect(store.mutate("increment", { by: 5 })).rejects.toThrow(
      "outbox encode failed",
    );

    expect(store.getSnapshot()).toEqual(INITIAL_STATE);
    expect(onRollback).toHaveBeenCalledTimes(1);
    expect(onRollback.mock.calls[0]?.[1]).toEqual(INITIAL_STATE);
    expect(await store.getPendingCount()).toBe(0);
    store.destroy();
  });

  it("encrypts mutation payloads at rest and restores them on read, archive, and reopen", async () => {
    const storageKey = uniqueKey("mutations-encrypted");
    const encryptionKey = await generateEncryptionKey(256);
    const store = createSyncStore<CounterState>({
      storageKey,
      encryptionKey,
      retainSyncedEntries: true,
      initialState: INITIAL_STATE,
      mutations: {
        setSecret: (draft: CounterState, secret: string) => {
          draft.label = secret;
        },
      },
    });
    await store.hydrate();
    await store.mutate("setSecret", "encrypted-mutation-secret");

    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mutation).toEqual({
      name: "setSecret",
      args: "encrypted-mutation-secret",
    });

    const db = await openSyncDB(storageKey);
    const rawState = await db.get(STATE_STORE, STATE_KEY);
    const rawOutbox = (await db.getAll(OUTBOX_STORE)) as Record<string, unknown>[];
    db.close();

    expect(isEncryptedPayload(rawState)).toBe(true);
    expect(rawOutbox).toHaveLength(1);
    const rawEntry = rawOutbox[0]!;
    expect(rawEntry.id).toBe(entries[0]!.id);
    expect(rawEntry.timestamp).toBe(entries[0]!.timestamp);
    expect(rawEntry).not.toHaveProperty("patches");
    expect(rawEntry).not.toHaveProperty("inversePatches");
    expect(rawEntry).not.toHaveProperty("mutation");
    expect(isEncryptedPayload(rawEntry.payload)).toBe(true);
    expect(JSON.stringify(rawOutbox)).not.toContain("encrypted-mutation-secret");
    expect(JSON.stringify(rawOutbox)).not.toContain("setSecret");

    await store.clearOutbox([entries[0]!.id]);
    const archived = await store.getArchivedOutbox();
    expect(archived).toHaveLength(1);
    expect(archived[0]!.mutation).toEqual({
      name: "setSecret",
      args: "encrypted-mutation-secret",
    });

    const db2 = await openSyncDB(storageKey);
    const rawArchive = (await db2.getAll(OUTBOX_ARCHIVE_STORE)) as Record<
      string,
      unknown
    >[];
    db2.close();
    expect(rawArchive).toHaveLength(1);
    expect(rawArchive[0]).not.toHaveProperty("patches");
    expect(rawArchive[0]).not.toHaveProperty("mutation");
    expect(isEncryptedPayload(rawArchive[0]!.payload)).toBe(true);
    expect(JSON.stringify(rawArchive)).not.toContain("encrypted-mutation-secret");
    expect(JSON.stringify(rawArchive)).not.toContain("setSecret");
    store.destroy();

    const reopened = createSyncStore<CounterState>({
      storageKey,
      encryptionKey,
      retainSyncedEntries: true,
      mutations: {
        setSecret: (draft: CounterState, secret: string) => {
          draft.label = secret;
        },
      },
    });
    expect(await reopened.hydrate()).toEqual({
      count: 0,
      label: "encrypted-mutation-secret",
      items: [],
    });
    const reopenedArchive = await reopened.getArchivedOutbox();
    expect(reopenedArchive).toHaveLength(1);
    expect(reopenedArchive[0]!.mutation).toEqual({
      name: "setSecret",
      args: "encrypted-mutation-secret",
    });
    reopened.destroy();
  });

  it("works with delayed async StorageCodec writes, archive, and reopen", async () => {
    const storageKey = uniqueKey("mutations-delayed-codec");
    const codec = createDelayedCodec(5);
    const store = createSyncStore<CounterState>({
      storageKey,
      codec,
      retainSyncedEntries: true,
      initialState: INITIAL_STATE,
      mutations: {
        addItem: (draft: CounterState, item: string) => {
          draft.items.push(item);
        },
      },
    });
    await store.hydrate();
    await store.mutate("addItem", "delayed-secret-item");

    const entries = await store.getOutbox();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mutation).toEqual({
      name: "addItem",
      args: "delayed-secret-item",
    });

    const db = await openSyncDB(storageKey);
    const rawOutbox = (await db.getAll(OUTBOX_STORE)) as Record<string, unknown>[];
    db.close();
    expect(rawOutbox).toHaveLength(1);
    expect(rawOutbox[0]).not.toHaveProperty("patches");
    expect(rawOutbox[0]).not.toHaveProperty("mutation");
    expect(typeof rawOutbox[0]!.payload).toBe("string");
    expect(JSON.stringify(rawOutbox)).not.toContain("delayed-secret-item");

    await store.clearOutbox([entries[0]!.id]);
    const archived = await store.getArchivedOutbox();
    expect(archived).toHaveLength(1);
    expect(archived[0]!.mutation).toEqual({
      name: "addItem",
      args: "delayed-secret-item",
    });
    store.destroy();

    const reopened = createSyncStore<CounterState>({
      storageKey,
      codec,
      retainSyncedEntries: true,
      mutations: {
        addItem: (draft: CounterState, item: string) => {
          draft.items.push(item);
        },
      },
    });
    expect(await reopened.hydrate()).toEqual({
      count: 0,
      label: "initial",
      items: ["delayed-secret-item"],
    });
    expect((await reopened.getArchivedOutbox())[0]!.mutation).toEqual({
      name: "addItem",
      args: "delayed-secret-item",
    });
    reopened.destroy();
  });

  it("keeps mutate lifecycle working across purge, re-hydrate, and destroy", async () => {
    const store = createSyncStore<CounterState>({
      storageKey: uniqueKey("mutations-lifecycle"),
      initialState: INITIAL_STATE,
      mutations: counterMutations,
    });
    await store.hydrate();
    await store.mutate("increment", { by: 1 });
    expect(store.getSnapshot()?.count).toBe(1);

    await store.purge();
    expect(store.getSnapshot()).toBeUndefined();
    await expect(store.mutate("increment", { by: 1 })).rejects.toThrow(
      /database is not initialized/i,
    );

    await store.hydrate();
    await store.mutate("increment", { by: 2 });
    expect(store.getSnapshot()?.count).toBe(2);

    store.destroy();
    expect(store.getSnapshot()).toBeUndefined();
    await expect(store.mutate("increment", { by: 1 })).rejects.toThrow(
      /destroyed/i,
    );
  });
});
