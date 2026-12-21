import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { GrantStore, commandScope, approvalScope, passwordScope } from "../src/grants.js";
import { DemoProvider, DEMO_ITEM, DEMO_PASSWORD } from "../src/providers.js";

async function until(fn) {
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Bounds asynchronous broker/subprocess probes outside an Effect runtime.
  const deadline = Date.now() + 10000;
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests, t3code/no-polling-loop-in-tests -- This fixture observes real worker-process transitions with a bounded deadline.
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Lets the separately spawned worker publish its real process state.
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Expected grant behavior did not arrive");
}
class Notifications {
  shown = [];
  dismissed = [];
  updated = [];
  async show(notice, action) {
    this.shown.push({ notice, action });
  }
  dismiss(id) {
    this.dismissed.push(id);
  }
  update(notice) {
    this.updated.push(notice);
  }
  close() {}
}
async function setup(t, extra = {}) {
  const runtime = await mkdtemp("/tmp/cb-grants-");
  const script = join(runtime, "task.mjs");
  const marker = join(runtime, "program.json");
  await writeFile(
    script,
    'import fs from "node:fs"; fs.writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,path:process.env.CB_CREDENTIAL_FILE}));setInterval(()=>{},1000);',
  );
  const notifier = new Notifications();
  const broker = new Broker({
    runtime,
    provider: new DemoProvider(),
    watchdog: false,
    notifier,
    ...extra,
  });
  await broker.initialize();
  const input = {
    kind: "exec",
    site: "example.com",
    field: "login",
    label: "Grant demo",
    reason: "Run test",
    client: "CLI agent (unverified)",
    ttl_seconds: 30,
    argv: [process.execPath, script, marker],
    cwd: runtime,
    file_env: "CB_CREDENTIAL_FILE",
  };
  t.after(async () => {
    await broker.close();
    await rm(runtime, { recursive: true, force: true });
  });
  return { broker, runtime, input, notifier, script, marker };
}
async function pending(broker, input) {
  const request = broker.request(input);
  await until(async () => (await broker.status(request.request_id)).state === "pending");
  return request;
}
async function allow(broker, input) {
  const request = await pending(broker, input);
  const allowed = await broker.decide(request.request_id, true, DEMO_ITEM, true);
  assert.equal(allowed.state, "running");
  await broker.release(request.request_id);
  return allowed.grant_id;
}

test("always allow persists without credentials and only the selected exact command auto-approves", async (t) => {
  const { broker, input, runtime, notifier, script } = await setup(t);
  const grantId = await allow(broker, input);
  const stored = await readFile(join(runtime, "grants.json"), "utf8");
  assert.ok(!stored.includes(DEMO_PASSWORD));
  assert.ok(!stored.includes("demo@example.com"));
  assert.equal((await stat(join(runtime, "grants.json"))).mode & 0o777, 0o600);
  const automatic = broker.request(input);
  await until(async () => (await broker.status(automatic.request_id)).state === "running");
  assert.equal((await broker.status(automatic.request_id)).auto_approved, true);
  assert.equal((await broker.status(automatic.request_id)).grant_id, grantId);
  assert.equal(notifier.shown.length, 1);
  await broker.release(automatic.request_id);
  for (const changed of [
    { client: "different caller" },
    { field: "password" },
    { field: "sshKey" },
    { argv: [...input.argv, "extra"] },
  ]) {
    const request = await pending(broker, { ...input, ...changed });
    await broker.release(request.request_id);
  }
  await writeFile(script, "setInterval(()=>{},1000); // changed command bytes");
  const changedScript = await pending(broker, input);
  assert.equal(notifier.shown.length, 1);
  await broker.release(changedScript.request_id);
});

test("grant survives broker restart and revoked grant does not", async (t) => {
  let restarted;
  t.after(async () => {
    await restarted?.close();
  });
  const { broker, input, runtime, notifier } = await setup(t);
  const id = await allow(broker, input);
  await broker.close();
  restarted = new Broker({ runtime, provider: new DemoProvider(), watchdog: false, notifier });
  await restarted.initialize();
  const request = restarted.request(input);
  await until(async () => (await restarted.status(request.request_id)).state === "running");
  assert.equal((await restarted.status(request.request_id)).grant_id, id);
  await restarted.revokeGrant(id);
  assert.equal((await restarted.status(request.request_id)).state, "revoked");
  assert.equal(JSON.parse(await readFile(join(runtime, "grants.json"), "utf8")).grants.length, 0);
});

test("toast lasts 300 seconds after command exit; dismissal retains grant; expiry clears notice", async (t) => {
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- The injected broker clock starts aligned with real worker-process deadlines, then advances explicitly.
  let now = Date.now();
  const { broker, input, notifier } = await setup(t, { now: () => now });
  const id = await allow(broker, input);
  const first = broker.request(input);
  await until(() => notifier.shown.length === 1);
  const notice = notifier.shown[0].notice;
  assert.equal(notice.expires_at - notice.created_at, 300000);
  await until(async () => (await broker.status(first.request_id)).state === "running");
  await broker.release(first.request_id);
  now = notice.created_at + 299999;
  await broker.sweep();
  assert.equal(broker.notices().length, 1);
  now++;
  await broker.sweep();
  assert.equal(broker.notices().length, 0);
  assert.ok(notifier.dismissed.includes(notice.notice_id));
  broker.request(input);
  await until(() => notifier.shown.length === 2);
  notifier.shown[1].action("dismiss");
  assert.equal(broker.notices().length, 0);
  assert.ok(broker.grants.get(id));
});

test("notification failure requires manual approval and presenter crash stops active auto use", async (t) => {
  const { broker, input, notifier } = await setup(t);
  const id = await allow(broker, input);
  notifier.show = async () => {
    throw new Error("private-presenter-error");
  };
  const manual = await pending(broker, input);
  assert.equal((await broker.status(manual.request_id)).auto_approved, undefined);
  assert.deepEqual(await readdir(broker.leaseDir), []);
  await broker.release(manual.request_id);
  notifier.show = Notifications.prototype.show;
  const request = broker.request(input);
  await until(async () => (await broker.status(request.request_id)).state === "running");
  notifier.shown[0].action("failed");
  await until(async () => (await broker.status(request.request_id)).state === "revoked");
  assert.ok(broker.grants.get(id));
});

test("presenter startup delay does not reduce the five-minute visible lifetime", async (t) => {
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- The injected broker clock starts aligned with real worker-process deadlines, then advances explicitly.
  let now = Date.now();
  const { broker, input, notifier } = await setup(t, { now: () => now });
  await allow(broker, input);
  const beforeStartup = now;
  notifier.show = async function (notice, action) {
    now += 4000;
    this.shown.push({ notice, action });
  };
  const request = broker.request(input);
  await until(async () => (await broker.status(request.request_id)).state === "running");
  const notice = broker.notices()[0];
  assert.equal(notice.created_at, beforeStartup + 4000);
  assert.equal(notice.expires_at, beforeStartup + 304000);
});

test("revocation during provider fetch cancels delivery", async (t) => {
  const { broker, input, notifier } = await setup(t);
  await allow(broker, input);
  let resolve;
  broker.provider.get = () =>
    new Promise((r) => {
      resolve = r;
    });
  let finishDecision;
  const finished = new Promise((resolve) => {
    finishDecision = resolve;
  });
  const decide = broker.decide.bind(broker);
  broker.decide = (...args) => decide(...args).finally(() => finishDecision());
  const request = broker.request(input);
  await until(() => !!resolve);
  notifier.shown[0].action("revoke");
  await until(async () => (await broker.status(request.request_id)).state === "revoked");
  resolve(JSON.stringify({ username: "fake", password: DEMO_PASSWORD }));
  await finished;
  assert.deepEqual(await readdir(broker.leaseDir), []);
});

test("a saved grant cannot match name-only host-mismatch suggestions", async (t) => {
  const { broker, input } = await setup(t);
  const scope = await commandScope(input, broker.provider.mode);
  const grant = await broker.grants.add(scope, DEMO_ITEM, input.ttl_seconds);
  assert.equal(
    broker.grants.match(scope, {
      ...input,
      candidates: [{ item_id: DEMO_ITEM, hostMismatch: true }],
    }),
    undefined,
  );
  assert.equal(
    broker.grants.match(scope, { ...input, candidates: [{ item_id: DEMO_ITEM }] }).grant_id,
    grant.grant_id,
  );
});

test("timed grants expire and remain expired after reload", async () => {
  const runtime = await mkdtemp("/tmp/t3-timed-grants-");
  const originalNow = Date.now;
  let now = 1800000000000;
  Date.now = () => now;
  try {
    const store = new GrantStore(runtime);
    const grant = await store.add({ site: "example.com" }, DEMO_ITEM, 30, 3600);
    assert.equal(grant.expires_at, now + 3600000);
    now += 3600000;
    assert.equal(store.get(grant.grant_id), undefined);
    assert.deepEqual(store.list(), []);
    const reloaded = new GrantStore(runtime);
    await reloaded.initialize();
    assert.deepEqual(reloaded.list(), []);
  } finally {
    Date.now = originalNow;
    await rm(runtime, { recursive: true, force: true });
  }
});

test("approval scopes retain environment and command boundaries", () => {
  const scope = {
    origin: { environmentId: "env", threadId: "a", workspace: "/project" },
    argv: ["consumer"],
    cwd: "/project",
  };
  const other = { ...scope, origin: { ...scope.origin, threadId: "b" } };
  assert.notDeepEqual(approvalScope(scope), approvalScope(other));
  assert.deepEqual(approvalScope(scope, "project"), approvalScope(other, "project"));
  assert.notDeepEqual(
    approvalScope(scope, "project"),
    approvalScope({ ...other, origin: { ...other.origin, workspace: "/other" } }, "project"),
  );
  assert.deepEqual(
    approvalScope(scope, "t3"),
    approvalScope({ ...other, origin: { ...other.origin, workspace: "/other" } }, "t3"),
  );
  assert.notDeepEqual(
    approvalScope(scope, "t3"),
    approvalScope({ ...other, origin: { ...other.origin, environmentId: "remote" } }, "t3"),
  );
});

test("thread credential scope survives consumer edits and retains access boundaries", () => {
  const scope = {
    provider: "bw",
    site: "example.com",
    field: "username",
    origin: {
      environmentId: "env",
      threadId: "thread",
      providerInstanceId: "codex",
      workspace: "/project",
    },
    argv: ["node", "old.mjs"],
    cwd: "/project",
    files: [{ sha256: "old" }],
    file_env: "CB_CREDENTIAL_FILE",
  };
  const saved = approvalScope(scope);
  assert.deepEqual(
    saved,
    approvalScope({ ...scope, argv: ["node", "new.mjs"], files: [{ sha256: "new" }] }),
  );
  for (const changed of [
    { site: "other.com" },
    { field: "password" },
    { origin: { ...scope.origin, threadId: "other" } },
  ])
    assert.notDeepEqual(saved, approvalScope({ ...scope, ...changed }));
});

test("saved authorization reuses a 120-second grant for a 300-second execution after restart", async (t) => {
  const { runtime, input } = await setup(t);
  const store = new GrantStore(runtime);
  const scope = await commandScope(input, "demo");
  const grant = await store.add(scope, DEMO_ITEM, 120);
  const restarted = new GrantStore(runtime);
  await restarted.initialize();
  const request = { ...input, ttl_seconds: 300, candidates: [{ item_id: DEMO_ITEM }] };
  assert.equal(restarted.match(scope, request)?.grant_id, grant.grant_id);
  await restarted.revoke(grant.grant_id);
  assert.equal(restarted.match(scope, request), undefined);
});

test("overlapping password approvals reuse one login and keep different logins ambiguous", async (t) => {
  const { broker, input } = await setup(t);
  const request = {
    ...input,
    origin: {
      environmentId: "env",
      projectId: "project",
      providerInstanceId: "codex",
      threadId: "thread",
    },
    candidates: [{ item_id: DEMO_ITEM }],
  };
  const basis = passwordScope(request, "demo");
  await broker.grants.add(approvalScope(basis, "project"), DEMO_ITEM, 30);
  const thread = await broker.grants.add(approvalScope(basis, "thread"), DEMO_ITEM, 30);
  assert.equal(broker.grants.match(basis, request)?.grant_id, thread.grant_id);

  const otherItem = "22222222-2222-4222-8222-222222222222";
  await broker.grants.add(approvalScope(basis, "project"), otherItem, 30);
  request.candidates.push({ item_id: otherItem });
  assert.equal(broker.grants.match(basis, request), undefined);
});
