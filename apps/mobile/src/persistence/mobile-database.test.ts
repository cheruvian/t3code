import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
const openDatabaseAsync = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));
vi.mock("react-native", () => ({ Platform: platform }));
import * as MobileDatabase from "./mobile-database";
describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;
  async function sqliteDatabase(web = false) {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    if (!web) sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        if (web) throw new Error("withExclusiveTransactionAsync is not supported on web");
        await run(database);
      },
      withTransactionAsync: async (run: () => Promise<void>) => {
        sqlite.exec("BEGIN");
        try {
          await run();
          sqlite.exec("COMMIT");
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }
  it.effect("initializes a fresh browser database and persists cached records", () =>
    Effect.scoped(
      Effect.gen(function* () {
        platform.OS = "web";
        const sqlite = yield* Effect.promise(() => sqliteDatabase(true));
        const database = yield* MobileDatabase.make;
        yield* database.saveCache(environmentId, "thread", "browser-thread", 1, "browser cache");
        expect(yield* database.loadCache(environmentId, "thread", "browser-thread")).toEqual(
          Option.some("browser cache"),
        );
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          platform.OS = "ios";
        }),
      ),
    ),
  );
  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => sqliteDatabase());
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );
  it.effect(
    "expires old records and bounds count and payload size without evicting other cache kinds",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1800000000000);
        const sqlite = yield* Effect.promise(() => sqliteDatabase());
        const database = yield* MobileDatabase.make;
        yield* database.saveCache(environmentId, "thread", "thread", 1, "thread");
        yield* database.saveCache(environmentId, "pull-request", "old", 1, "old");
        sqlite.prepare("UPDATE client_cache SET updated_at = 0 WHERE cache_key = 'old'").run();
        expect((yield* database.loadCache(environmentId, "pull-request", "old"))._tag).toBe("None");
        for (let i = 0; i < 260; i++)
          yield* database.saveCache(environmentId, "pull-request", `page-${i}`, 1, "page");
        expect((yield* database.listCache("pull-request")).length).toBe(256);
        const large = "x".repeat(4 * 1024 * 1024);
        for (let i = 0; i < 10; i++)
          yield* database.saveCache(environmentId, "pull-request", `diff-${i}`, 1, large);
        const summary = yield* database.inspectCaches;
        const prs = summary.find((row) => row.kind === "pull-request");
        expect(prs?.payloadBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
        expect(prs?.recordCount).toBeLessThanOrEqual(256);
        expect((yield* database.loadCache(environmentId, "thread", "thread"))._tag).toBe("Some");
        yield* database.saveCache(environmentId, "pull-request", "oversized", 1, large + "x");
        expect((yield* database.loadCache(environmentId, "pull-request", "oversized"))._tag).toBe(
          "None",
        );
      }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        using _now = vi.spyOn(Date, "now").mockReturnValue(now);

        const insert = sqlite.prepare(
          `INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );

  it.effect("skips schema migration on reopen once user_version is current", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec("PRAGMA user_version = 1");
      const withExclusiveTransactionAsync = vi.fn(
        async (run: (transaction: unknown) => Promise<void>) => {
          await run(database);
        },
      );
      const database = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync,
        closeAsync: async () => undefined,
      };
      openDatabaseAsync.mockResolvedValueOnce(database).mockResolvedValueOnce(database);

      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make;
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      sqlite.close();
    }),
  );
});
