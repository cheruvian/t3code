import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CredentialBrokerError } from "@t3tools/contracts";
import { T3CredentialBroker } from "@t3tools/credential-broker";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import { runBrokerAction, traceVaultFailure } from "./CredentialBroker.ts";

it.effect("traces only safe refresh failure diagnostics from the Bitwarden CLI", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "broker-refresh-" });
    const diagnostics: unknown[] = [];
    const broker = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new T3CredentialBroker({
            runtime: path.join(directory, "broker"),
            onVaultFailure: (failure) => diagnostics.push(failure),
          }),
      ),
      (broker) => Effect.promise(() => broker.close()),
    );
    const marker = "synthetic-private-vault-data";
    const executable = path.join(directory, "fake-bw");
    const fixture = path.join(directory, "refresh-fixture.json");
    yield* fs.writeFileString(
      executable,
      `#!${process.execPath}
const { readFileSync } = require("node:fs");
const { fail, output, stderr } = JSON.parse(readFileSync(${JSON.stringify(fixture)}, "utf8"));
const command = process.argv[2];
if (command === "unlock") {
  process.stdout.write("${marker}-session");
} else if (command === fail) {
  process.stdout.write("${marker}-stdout");
  process.stderr.write((stderr ?? "") + "${marker}-stderr");
  process.exitCode = 1;
} else if (command === "list") {
  process.stdout.write(output);
  if (stderr) process.stderr.write(stderr);
}
`,
    );
    yield* fs.chmod(executable, 0o700);

    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const record = { id: "11111111-1111-4111-8111-111111111111", type: 1, name: marker };
    const cases = [
      { fail: "sync", stage: "sync", category: "cli_failed" },
      { fail: "list", stage: "list_items", category: "cli_failed" },
      {
        fail: "list",
        stderr: "invalid_grant: ",
        stage: "list_items",
        category: "login_expired",
      },
      {
        output: marker,
        stage: "parse_json",
        category: "invalid_json",
        listing: { bytes: marker.length, shape: "unexpected_prefix" },
      },
      {
        output: `["🔒${marker}",`,
        stage: "parse_json",
        category: "invalid_json",
        listing: {
          bytes: marker.length + 8,
          shape: "missing_array_end",
          offset: marker.length + 6,
        },
      },
      {
        output: marker + "\n[]",
        stderr: marker,
        stage: "parse_json",
        category: "invalid_json",
        listing: {
          bytes: marker.length + 3,
          shape: "unexpected_prefix",
          envelope: "prefix",
          stderrBytes: marker.length,
        },
      },
      { output: JSON.stringify(record), stage: "validate_response", category: "invalid_response" },
      {
        output: JSON.stringify([{ ...record, login: { uris: marker } }]),
        stage: "process_items",
        category: "invalid_item",
      },
    ];
    for (const [index, fixtureCase] of cases.entries()) {
      yield* fs.writeFileString(fixture, JSON.stringify(fixtureCase));
      if (index === 0) {
        yield* runBrokerAction(broker, "human", {
          type: "unlock",
          executable,
          password: `${marker}-password`,
          account: `${marker}-account`,
          profileDirectory: directory,
        });
      }
      const failure = yield* runBrokerAction(broker, "human", { type: "refresh" }).pipe(
        Effect.flip,
        Effect.withTracer(tracer),
      );
      expect(diagnostics.at(-1)).toEqual({
        stage: fixtureCase.stage,
        category: fixtureCase.category,
        ...(fixtureCase.listing
          ? { listing: { stderrBytes: 0, envelope: "none", ...fixtureCase.listing } }
          : {}),
      });
      expect(failure.code).toBeUndefined();
      expect(failure.message).toBe(new CredentialBrokerError({}).message);
      const span = spans.at(-1);
      expect(span?.name).toBe("CredentialBroker.action");
      expect(Object.fromEntries(span?.attributes ?? [])).toEqual({
        "credential.action": "refresh",
        "credential.failure_code": "broker_unavailable",
        "credential.refresh_stage": fixtureCase.stage,
        "credential.refresh_failure_category": fixtureCase.category,
      });
      expect(
        JSON.stringify([failure, failure.message, span?.status], (_key, value) =>
          typeof value === "bigint" ? String(value) : value,
        ),
      ).not.toContain(marker);
    }

    for (const diagnostic of diagnostics) {
      yield* traceVaultFailure(diagnostic).pipe(Effect.withTracer(tracer));
      expect(spans.at(-1)?.name).toBe("CredentialBroker.vaultFailure");
      expect(JSON.stringify(Object.fromEntries(spans.at(-1)?.attributes ?? []))).not.toContain(
        marker,
      );
    }
    expect(spans.map((span) => Object.fromEntries(span.attributes))).toContainEqual({
      "credential.stage": "parse_json",
      "credential.failure_category": "invalid_json",
      "credential.list_bytes": marker.length + 8,
      "credential.list_stderr_bytes": 0,
      "credential.list_envelope": "none",
      "credential.list_shape": "missing_array_end",
      "credential.parse_offset_utf16": marker.length + 6,
    });
    yield* traceVaultFailure({
      stage: "get_item",
      category: "login_expired",
      threadId: "thread",
      stderr: marker,
    }).pipe(Effect.withTracer(tracer));
    expect(Object.fromEntries(spans.at(-1)?.attributes ?? [])).toEqual({
      "credential.stage": "get_item",
      "credential.failure_category": "login_expired",
      "orchestration_v2.thread_id": "thread",
    });
    const count = spans.length;
    yield* traceVaultFailure({ stage: "get_item", category: marker }).pipe(
      Effect.withTracer(tracer),
    );
    expect(spans).toHaveLength(count);

    yield* fs.writeFileString(fixture, JSON.stringify({ output: "[]" }));
    yield* runBrokerAction(broker, "human", { type: "refresh" }).pipe(Effect.withTracer(tracer));
    expect(Object.fromEntries(spans.at(-1)?.attributes ?? [])).toEqual({
      "credential.action": "refresh",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
