import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { AccountProvider } from "../src/accounts.js";
import { DemoProvider, DEMO_ITEM, DEMO_PASSWORD } from "../src/providers.js";

const input = {
  item_id: DEMO_ITEM,
  label: "Demo login",
  reason: "Test a temporary credential file",
  ttl_seconds: 5,
};
async function setup(t, provider = new DemoProvider(), options = {}) {
  const runtime = await mkdtemp("/tmp/cb-unit-");
  const broker = new Broker({ runtime, provider, watchdog: false, ...options });
  await broker.initialize();
  t.after(async () => {
    await broker.close();
    await rm(runtime, { recursive: true, force: true });
  });
  return broker;
}
function noSecret(value) {
  assert.ok(!JSON.stringify(value).includes(DEMO_PASSWORD));
}

test("no provider fetch or file before approval; approved file is private and results are secret-free", async (t) => {
  let reads = 0;
  const provider = new DemoProvider();
  const get = provider.get.bind(provider);
  provider.get = async (...args) => {
    reads++;
    return get(...args);
  };
  const broker = await setup(t, provider);
  const pending = broker.request(input);
  assert.equal(pending.state, "pending");
  assert.equal(reads, 0);
  assert.deepEqual(await readdir(broker.leaseDir), []);
  const active = await broker.decide(pending.request_id, true);
  assert.equal(active.state, "active");
  assert.equal(reads, 1);
  assert.equal(await readFile(active.path, "utf8"), DEMO_PASSWORD);
  assert.equal((await stat(active.path)).mode & 0o777, 0o600);
  assert.equal((await stat(broker.leaseDir)).mode & 0o777, 0o700);
  noSecret(pending);
  noSecret(active);
  noSecret(await broker.list());
  await assert.rejects(broker.decide(pending.request_id, true), /no longer/);
  assert.equal(reads, 1);
});

test("denial and pending approval timeout never fetch a secret", async (t) => {
  let reads = 0;
  let now = 10_000;
  const provider = new DemoProvider();
  provider.get = async () => {
    reads++;
    return DEMO_PASSWORD;
  };
  const broker = await setup(t, provider, {
    now: () => now,
    approvalTimeout: 100,
  });
  const denied = broker.request(input);
  assert.equal((await broker.decide(denied.request_id, false)).state, "denied");
  const expired = broker.request(input);
  now += 101;
  assert.equal((await broker.status(expired.request_id)).state, "expired");
  await assert.rejects(broker.decide(expired.request_id, true), /no longer/);
  assert.equal(reads, 0);
  assert.deepEqual(await readdir(broker.leaseDir), []);
});

test("file expiry and explicit release remove paths and stop returning them", async (t) => {
  let now = 10_000;
  const broker = await setup(t, undefined, { now: () => now });
  const active = await broker.decide(broker.request(input).request_id, true);
  now += 5_000;
  const expired = await broker.status(active.request_id);
  assert.equal(expired.state, "expired");
  assert.equal(expired.path, undefined);
  await assert.rejects(stat(active.path), { code: "ENOENT" });
  const next = await broker.decide(broker.request(input).request_id, true);
  assert.equal((await broker.release(next.request_id)).state, "released");
  await assert.rejects(stat(next.path), { code: "ENOENT" });
  assert.equal((await broker.release(next.request_id)).state, "released");
});

test("release during credential retrieval cancels delivery", async (t) => {
  const retrieval = Promise.withResolvers();
  const started = Promise.withResolvers();
  const provider = new DemoProvider();
  provider.get = () => {
    started.resolve();
    return retrieval.promise;
  };
  const broker = await setup(t, provider);
  const request = broker.request(input);
  const approval = broker.decide(request.request_id, true);
  await started.promise;
  await broker.release(request.request_id);
  retrieval.resolve(DEMO_PASSWORD);
  assert.equal((await approval).state, "released");
  assert.deepEqual(await readdir(broker.leaseDir), []);
});

test("provider failures are sanitized and do not produce files", async (t) => {
  const provider = new DemoProvider();
  provider.get = async () => {
    throw new Error(DEMO_PASSWORD);
  };
  const failures = [];
  const broker = await setup(t, provider, { onVaultFailure: (failure) => failures.push(failure) });
  const failed = await broker.decide(
    broker.request(input, { threadId: "thread" }).request_id,
    true,
  );
  assert.deepEqual(failures, [
    { stage: "get_item", category: "retrieval_failed", threadId: "thread" },
  ]);
  assert.equal(failed.state, "failed");
  assert.equal(failed.failure_code, "credential_delivery_failed");
  assert.equal(failed.failureStage, "vault_retrieval");
  noSecret(failed);
  assert.deepEqual(await readdir(broker.leaseDir), []);
});

test("reject unsafe requests, symlink runtime, and an already-running broker", async (t) => {
  const broker = await setup(t);
  for (const bad of [
    { ...input, ttl_seconds: 0 },
    { ...input, ttl_seconds: 301 },
    { ...input, item_id: "../vault" },
    { ...input, path: "/tmp/leak" },
    { ...input, field: "notes" },
  ]) {
    assert.throws(() => broker.request(bad), /Invalid request/);
  }
  const second = new Broker({
    runtime: broker.runtime,
    provider: new DemoProvider(),
  });
  await assert.rejects(second.initialize(), /already owns/);
  const parent = await mkdtemp("/tmp/cb-symlink-");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const path = join(parent, "link");
  await symlink(broker.runtime, path);
  await assert.rejects(
    new Broker({ runtime: path, provider: new DemoProvider() }).initialize(),
    /non-symlink/,
  );
});

test("restart clears orphan leases but leaves unrelated files untouched", async (t) => {
  const broker = await setup(t);
  const file = join(broker.leaseDir, "lease-22222222-2222-4222-8222-222222222222.secret");
  const unrelated = join(broker.leaseDir, "leave-this-file");
  await broker.close();
  await writeFile(file, DEMO_PASSWORD, { mode: 0o600 });
  await writeFile(unrelated, "not-a-lease");
  await broker.initialize();
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await readFile(unrelated, "utf8"), "not-a-lease");
});

test("concurrent releases await credential deletion and supervisor exit", async (t) => {
  const broker = await setup(t);
  const pending = broker.request(input);
  await broker.decide(pending.request_id, true);
  const request = broker.find(pending.request_id);
  const finished = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  request.runnerExit = {
    // oxlint-disable-next-line unicorn/no-thenable -- Observe cleanup awaiting the simulated supervisor exit.
    then(resolve, reject) {
      waiting.resolve();
      return finished.promise.then(resolve, reject);
    },
  };
  const first = broker.release(request.request_id);
  let secondCompleted = false;
  const second = broker.release(request.request_id).then(() => {
    secondCompleted = true;
  });
  let completed = false;
  const joined = Promise.all([first, second]).then(() => {
    completed = true;
  });
  await waiting.promise;
  assert.equal(secondCompleted, false);
  assert.equal(completed, false);
  finished.resolve();
  await joined;
  assert.equal(broker.public(request, true).settled, true);
  await assert.rejects(stat(request.path), { code: "ENOENT" });
});

test("cleanup failure settles as failed", async (t) => {
  const broker = await setup(t);
  const pending = broker.request(input);
  await broker.decide(pending.request_id, true);
  const request = broker.find(pending.request_id);
  const remove = broker.remove;
  broker.remove = async () => {
    throw new Error("fake cleanup failure");
  };
  await assert.rejects(broker.release(request.request_id), /fake cleanup failure/);
  assert.equal(broker.public(request, true).settled, true);
  assert.equal(request.state, "failed");
  broker.remove = remove;
  request.cleanupPromise = undefined;
  await broker.remove(request);
});

test("generated logins are created only after explicit approval and secrets stay private", async (t) => {
  let saved;
  const provider = new DemoProvider();
  provider.create = async (site, login) => {
    saved = { site, ...login };
    return { item_id: DEMO_ITEM, name: "New login", username: login.username, hosts: [site] };
  };
  provider.get = async () => JSON.stringify({ username: saved.username, password: saved.password });
  const accounts = new AccountProvider();
  const personal = new DemoProvider();
  personal.create = async () => assert.fail("Must not save into the personal vault");
  await accounts.add("personal", personal);
  await accounts.add("LSE", provider);
  const broker = await setup(t, accounts);
  for (const generateAccount of ["locked-account"]) {
    assert.throws(
      () =>
        broker.request(
          { ...input, item_id: undefined, site: "example.com", field: "login" },
          undefined,
          { allowSave: true, generateUsername: "agent@example.com", generateAccount },
        ),
      /unlocked destination account/,
    );
  }
  assert.equal(saved, undefined);
  const request = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "agent@example.com", generateAccount: "LSE" },
  );
  assert.equal(request.state, "pending");
  assert.equal(saved, undefined);
  await assert.rejects(broker.decide(request.request_id, true, undefined, true), /once/);
  assert.equal(saved, undefined);
  const active = await broker.decide(request.request_id, true);
  assert.equal(saved.account, "LSE");
  assert.equal(saved.site, "example.com");
  assert.equal(saved.username, "agent@example.com");
  assert.match(saved.password, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(JSON.parse(await readFile(active.path, "utf8")).password, saved.password);
  assert.ok(!JSON.stringify(await broker.list()).includes(saved.password));
  const denied = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "other@example.com", generateAccount: "LSE" },
  );
  await broker.decide(denied.request_id, false);
  assert.equal(saved.username, "agent@example.com");
});

test("generated destination stays bound when another vault is unlocked before approval", async (t) => {
  const accounts = new AccountProvider();
  let saved;
  const first = new DemoProvider();
  first.create = async (_site, login) => {
    saved = login;
    return { item_id: DEMO_ITEM, name: "New login", hosts: ["example.com"] };
  };
  first.get = async () => JSON.stringify({ username: saved.username, password: saved.password });
  await accounts.add("first", first);
  const broker = await setup(t, accounts);
  const pending = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "new@example.com" },
  );
  const second = new DemoProvider();
  second.create = async () => assert.fail("Must preserve the original destination");
  await accounts.add("second", second);
  assert.equal(broker.snapshot().requests[0].generateAccount, "first");
  const active = await broker.decide(pending.request_id, true);
  assert.equal(active.state, "active");
  assert.equal(saved.account, "first");
});

test("multiple vaults require human destination selection before generating a password", async (t) => {
  const accounts = new AccountProvider();
  let saved;
  const first = new DemoProvider();
  first.create = async () => assert.fail("Must use the chosen destination");
  const second = new DemoProvider();
  second.create = async (_site, login) => {
    saved = login;
    return { item_id: DEMO_ITEM, name: "New login", hosts: ["example.com"] };
  };
  second.get = async () => JSON.stringify({ username: saved.username, password: saved.password });
  await accounts.add("first", first);
  await accounts.add("second", second);
  const broker = await setup(t, accounts);
  const pending = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "new@example.com" },
  );
  const blocked = await broker.decide(pending.request_id, true);
  assert.equal(blocked.state, "pending");
  assert.equal(blocked.failure_code, "vault_destination_required");
  assert.equal(blocked.writeOutcome, "not_attempted");
  assert.equal(saved, undefined);
  const active = await broker.decide(pending.request_id, true, undefined, false, undefined, {
    generateAccount: "second",
  });
  assert.equal(active.state, "active");
  assert.equal(saved.account, "second");
});

test("failed vault writes finish the request with safe diagnostics and cannot generate duplicates", async (t) => {
  let writes = 0;
  const provider = new DemoProvider();
  provider.create = async () => {
    writes++;
    throw new Error("private-provider-output");
  };
  const broker = await setup(t, provider);
  const pending = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "new@example.com" },
  );
  const failed = await broker.decide(pending.request_id, true);
  assert.equal(failed.state, "failed");
  assert.equal(failed.failure_code, "vault_write_unconfirmed");
  assert.equal(failed.writeOutcome, "unknown");
  assert.ok(!JSON.stringify(failed).includes("private-provider-output"));
  await assert.rejects(broker.decide(pending.request_id, true), /no longer/);
  assert.equal(writes, 1);
});

test("a saved login remains distinguishable from a failed write when credential delivery fails", async (t) => {
  const provider = new DemoProvider();
  provider.create = async () => ({ item_id: DEMO_ITEM, name: "New login", hosts: ["example.com"] });
  provider.get = async () => {
    throw new Error("private-provider-output");
  };
  const broker = await setup(t, provider);
  const request = broker.request(
    { ...input, item_id: undefined, site: "example.com", field: "login" },
    undefined,
    { allowSave: true, generateUsername: "new@example.com" },
  );
  const failed = await broker.decide(request.request_id, true);
  assert.equal(failed.state, "failed");
  assert.equal(failed.failure_code, "credential_prepare_failed");
  assert.equal(failed.writeOutcome, "saved");
  assert.match(failed.error, /Request the saved login/);
  assert.ok(!JSON.stringify(failed).includes("private-provider-output"));
});
