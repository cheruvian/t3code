import { constants, closeSync, openSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { fork, spawn } from "node:child_process";
import { BrokerError, GUIDANCE, parseRequest, vaultFailure, vaultFailures } from "./common.js";
import { GrantStore, commandScope, passwordScope, scopeKey, approvalScope } from "./grants.js";

const leaseName = /^lease-[a-f0-9-]{36}\.secret$/;
const terminal = new Set(["denied", "expired", "released", "failed", "completed", "revoked"]);

async function privateDirectory(path) {
  await mkdir(path, { mode: 0o700 });
}
async function ensurePrivateDirectory(path) {
  try {
    await privateDirectory(path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077
  ) {
    throw new BrokerError(
      "Runtime directories must be owned by this user, non-symlink directories with mode 0700.",
    );
  }
}

export class Broker {
  #requests = new Map();
  #lockOwned = false;
  #timer;
  #closing = false;
  #notices = new Map();
  constructor({
    runtime,
    provider,
    approvalTimeout = 120_000,
    now = Date.now,
    watchdog = true,
    notifier,
    onChange = () => {},
    onVaultFailure,
    runnerProgram,
    watchdogProgram,
    workerEntrypoint,
  }) {
    this.onChange = onChange;
    this.onVaultFailure = onVaultFailure;
    this.runnerProgram = runnerProgram;
    this.watchdogProgram = watchdogProgram;
    this.workerEntrypoint = workerEntrypoint;
    this.runtime = resolve(runtime);
    this.provider = provider;
    this.approvalTimeout = approvalTimeout;
    this.now = now;
    this.watchdog = watchdog;
    this.notifier = notifier;
    this.grants = new GrantStore(this.runtime);
    this.leaseDir = join(this.runtime, "leases");
    this.lockPath = join(this.runtime, "broker.lock");
  }
  async initialize() {
    await ensurePrivateDirectory(this.runtime);
    try {
      const stat = await lstat(this.lockPath);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077)
        throw new BrokerError("Unsafe broker lock.");
      const { pid } = JSON.parse(await readFile(this.lockPath, "utf8"));
      if (!Number.isInteger(pid) || pid <= 0) throw new BrokerError("Invalid broker lock.");
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") alive = false;
      }
      if (alive) throw new BrokerError("A broker already owns this runtime directory.", 409);
      await unlink(this.lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const fd = openSync(
      this.lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    this.#lockOwned = true;
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      await ensurePrivateDirectory(this.leaseDir);
      await this.grants.initialize();
      // Approvals are memory-only. No lease survives a broker restart.
      for (const name of await readdir(this.leaseDir))
        if (leaseName.test(name)) await unlink(join(this.leaseDir, name));
      await this.provider.initialize();
      this.#timer = setInterval(() => this.sweep().catch(() => {}), 250);
      this.#timer.unref();
    } catch (error) {
      await unlink(this.lockPath).catch(() => {});
      this.#lockOwned = false;
      throw error;
    } finally {
      closeSync(fd);
    }
  }
  changed() {
    if (this.changeQueued) return;
    this.changeQueued = true;
    queueMicrotask(() => {
      this.changeQueued = false;
      this.onChange();
    });
  }
  snapshot() {
    return {
      requests: [...this.#requests.values()].map((r) => this.public(r, true)).reverse(),
      grants: this.grants.list(),
      notices: this.notices(),
    };
  }
  request(
    input,
    origin,
    {
      allowSave = false,
      allowSearch = false,
      argv0,
      consumerEnvironment,
      generateUsername,
      generateAccount,
      browserSignIn,
    } = {},
  ) {
    if (this.#closing) throw new BrokerError("Broker is shutting down.", 503);
    const data = parseRequest(input);
    if ([...this.#requests.values()].filter((r) => !terminal.has(r.state)).length >= 100)
      throw new BrokerError("Too many open requests.", 429);
    if (
      generateUsername !== undefined &&
      (!allowSave ||
        typeof this.provider.create !== "function" ||
        !data.site ||
        data.field !== "login" ||
        typeof generateUsername !== "string" ||
        !generateUsername ||
        generateUsername.length > 4096 ||
        !this.matchesAccount(data, { username: generateUsername }))
    )
      throw new BrokerError("Generated logins require a site and matching username.", 400);
    if (
      generateAccount !== undefined &&
      (generateUsername === undefined ||
        typeof generateAccount !== "string" ||
        !generateAccount ||
        generateAccount.length > 4096)
    )
      throw new BrokerError("A destination account requires a generated login.", 400);
    if (
      generateUsername !== undefined &&
      this.provider.accounts &&
      generateAccount !== undefined &&
      !this.provider.accounts.includes(generateAccount)
    )
      throw new BrokerError(
        "Choose an unlocked destination account before generating a login.",
        400,
        "vault_destination_unavailable",
      );
    const request = {
      ...data,
      ...(argv0 ? { argv0 } : {}),
      allow_search: allowSearch && typeof this.provider.searchVault === "function",
      allow_save_host: allowSearch && typeof this.provider.addHost === "function",
      allow_save:
        !["sshKey", "ssh"].includes(data.field) &&
        allowSave &&
        typeof this.provider.create === "function",
      request_id: randomUUID(),
      state: data.site ? "searching" : "pending",
      created_at: this.now(),
      approval_deadline: this.approvalTimeout === null ? null : this.now() + this.approvalTimeout,
    };
    if (browserSignIn) {
      request.kind = "browser";
      request.browserSignIn = browserSignIn;
      request.browserAbort = new AbortController();
    }
    // Only the embedding host can supply origin; parseRequest rejects it on the CLI wire.
    if (consumerEnvironment)
      request.consumerEnvironment = Object.freeze({ ...consumerEnvironment });
    if (origin) request.origin = Object.freeze({ ...origin });
    let state = request.state;
    Object.defineProperty(request, "state", {
      enumerable: true,
      get: () => state,
      set: (value) => {
        state = value;
        if (terminal.has(value) && !request.browserFlight) delete request.browserSignIn;
        this.changed();
      },
    });
    this.#requests.set(request.request_id, request);
    this.changed();
    if (generateUsername !== undefined) {
      request.generatedLogin = true;
      request.generateUsername = generateUsername;
      request.generateAccount =
        generateAccount ??
        (this.provider.accounts?.length === 1 ? this.provider.accounts[0] : undefined);
      request.allow_save = false;
      request.allow_search = false;
      request.allow_save_host = false;
      request.candidates = [
        {
          item_id: "generate-new-login",
          name: `Create new Bitwarden login with generated password${generateAccount ? ` (${generateAccount})` : ""}`,
          username: generateUsername,
          hosts: [data.site],
        },
      ];
      request.state = "pending";
    } else if (data.site) void this.search(request);
    else this.offerApproval(request);
    return this.public(request);
  }
  matchesAccount(request, candidate) {
    if (request.account_filters_cleared) return true;
    const matches = (account) => account === candidate.item_id || account === candidate.username;
    return (
      (request.account === undefined || matches(request.account)) &&
      !(request.excludeAccounts ?? []).some(matches)
    );
  }
  async search(request) {
    const version = (request.search_version = (request.search_version ?? 0) + 1);
    const query = request.search_query;
    try {
      const search =
        query === undefined
          ? (progress) => this.provider.search(request.site, progress, request.field)
          : (progress) => this.provider.searchVault(request.site, query, request.field, progress);
      const found = await search((phase) => {
        if (
          request.state !== "searching" ||
          request.search_version !== version ||
          !["syncing", "matching"].includes(phase)
        )
          return;
        request.search_phase = phase;
        this.changed();
      });
      const candidates = found.filter((candidate) => this.matchesAccount(request, candidate));
      await this.sweep();
      if (request.state !== "searching" || request.search_version !== version || this.#closing)
        return;
      if (!candidates.length && !request.allow_save && !request.allow_search) {
        request.state = "failed";
        request.failure_code =
          request.field === "sshKey" ? "no_matching_ssh_key" : "no_matching_login";
        request.error =
          request.field === "sshKey"
            ? "No matching SSH key found. Add this hostname to the key’s t3-ssh-hosts custom field in Bitwarden."
            : "No matching login found for this site.";
      } else {
        request.search_diagnostics = found.diagnostics;
        request.candidates = candidates;
        request.error = undefined;
        if (!candidates.length)
          request.error =
            query !== undefined
              ? "No saved credentials found. Try another name, username, or host."
              : request.allow_search
                ? "No matching credentials found. Search all Bitwarden to choose another saved credential."
                : "No matching login found. Enter a login to save and use it.";
        request.state = "pending";
        if (!request.manual_search_started) this.offerApproval(request);
      }
    } catch {
      if (request.state === "searching" && request.search_version === version) {
        if (request.allow_save || request.allow_search) {
          request.candidates = [];
          request.error = request.allow_search
            ? "Vault lookup failed. Try searching all Bitwarden again."
            : "Vault lookup failed. You can still enter a login to save and use it.";
          request.state = "pending";
          if (!request.manual_search_started) this.offerApproval(request);
        } else {
          request.state = "failed";
          request.failure_code = "vault_search_failed";
          request.error = "Vault credential search failed; provider output is withheld.";
        }
      }
    }
  }
  setAccountFilters(id, enabled) {
    if (typeof enabled !== "boolean") throw new BrokerError("Invalid account filter setting.", 400);
    return this.searchVault(id, this.find(id).search_query, { accountFiltersEnabled: enabled });
  }
  async searchVault(id, query, { accountFiltersEnabled } = {}) {
    await this.sweep();
    const request = this.find(id);
    if (
      !request.allow_search ||
      !["pending", "searching"].includes(request.state) ||
      request.grant_id ||
      this.#closing
    )
      throw new BrokerError("Request is no longer available for vault search.", 409);
    if (query !== undefined && (typeof query !== "string" || query.length > 200))
      throw new BrokerError("Search must be at most 200 characters.");
    if (accountFiltersEnabled !== undefined)
      request.account_filters_cleared = !accountFiltersEnabled;
    request.manual_search_started = true;
    request.search_query = query?.trim();
    request.candidates = [];
    request.error = undefined;
    request.search_phase = undefined;
    request.search_diagnostics = undefined;
    request.state = "searching";
    await this.search(request);
  }
  offerApproval(request) {
    void this.tryAutomatic(request).catch(() => {
      if (request.state === "pending") {
        request.state = "failed";
        request.error = "Automatic approval failed; no credential access granted.";
      }
    });
  }
  async tryAutomatic(request) {
    if (request.kind === "file" || request.manual_search_started || !this.grants.list().length)
      return false;
    const password = passwordScope(request, this.provider.mode);
    let grant = password && this.grants.match(password, request);
    try {
      grant ??= this.grants.match(await commandScope(request, this.provider.mode), request);
    } catch {
      return false;
    }
    await this.sweep();
    if (request.state !== "pending" || request.manual_search_started || this.#closing) return true;
    if (!grant || !this.notifier) return false;
    request.grant_id = grant.grant_id;
    const notice = {
      notice_id: randomUUID(),
      grant_id: grant.grant_id,
      request_id: request.request_id,
      site: request.site ?? "Direct vault item",
      label: request.label,
      reason: request.reason,
      command: request.kind === "browser" ? "Browser sign-in" : request.argv[0].split("/").at(-1),
      created_at: this.now(),
      expires_at: this.now() + 300_000,
    };
    this.#notices.set(notice.notice_id, notice);
    this.changed();
    try {
      await this.notifier.show(notice, (action) => {
        if (action === "revoke") void this.revokeGrant(grant.grant_id).catch(() => {});
        if (action === "dismiss") this.dismissNotice(notice.notice_id);
        if (action === "failed") {
          notice.dismissed = true;
          this.changed();
          void this.release(request.request_id, "revoked").catch(() => {});
        }
      });
      // Start the full five minutes after the presenter confirms visibility,
      // so compilation/startup time does not shorten the notification.
      notice.created_at = this.now();
      notice.expires_at = notice.created_at + 300_000;
      this.notifier.update?.(notice);
      this.changed();
    } catch {
      this.#notices.delete(notice.notice_id);
      request.grant_id = undefined;
      this.changed();
      return false; // Notification failure requires fresh manual approval.
    }
    await this.sweep();
    if (request.state !== "pending" || !this.grants.get(grant.grant_id)) return true;
    request.auto_approved = true;
    await this.decide(request.request_id, true, grant.item_id, false, grant);
    return true;
  }
  public(request, operator = false) {
    const {
      request_id,
      state,
      item_id,
      label,
      field,
      reason,
      client,
      ttl_seconds,
      created_at,
      approval_deadline,
      expires_at,
      error,
    } = request;
    const result = {
      kind: request.kind,
      request_id,
      state,
      item_id,
      label,
      field,
      reason,
      client,
      ttl_seconds,
      created_at,
      approval_deadline,
      guidance: GUIDANCE,
    };
    if (request.denialReason) result.denialReason = request.denialReason;
    if (request.denialMessage) result.denialMessage = request.denialMessage;
    if (expires_at) result.expires_at = expires_at;
    if (request.grant_id) result.grant_id = request.grant_id;
    if (request.auto_approved) result.auto_approved = true;
    if (request.site) result.site = request.site;
    if (operator && request.search_diagnostics)
      result.search_diagnostics = request.search_diagnostics;
    if (operator && request.search_phase) result.search_phase = request.search_phase;
    if (operator && request.candidates) result.candidates = request.candidates;
    if (operator) result.settled = !request.cleanup_pending;
    if (operator && request.origin) result.origin = request.origin;
    if (operator) {
      if (request.account !== undefined) result.account = request.account;
      if (request.excludeAccounts?.length) result.excludeAccounts = request.excludeAccounts;
      if (request.account_filters_cleared) result.account_filters_cleared = true;
      result.allow_save = request.allow_save === true;
      result.allow_search = request.allow_search === true;
      result.allow_save_host = request.allow_save_host === true;
      if (request.generatedLogin) {
        result.generatedLogin = true;
        if (request.generateAccount !== undefined) result.generateAccount = request.generateAccount;
        result.destinationAccounts = this.provider.accounts ?? [];
      }
      if (request.search_query !== undefined) result.search_query = request.search_query;
    }
    if (state === "active" && request.kind === "file") result.path = request.path;
    if (request.kind === "exec") {
      result.argv = request.argv;
      if (request.argv0) result.argv0 = request.argv0;
      result.cwd = request.cwd;
      result.file_env = request.file_env;
      result.output_policy =
        "Child stdout and stderr are discarded. Only execution metadata is returned.";
      if (request.exit_code !== undefined) result.exit_code = request.exit_code;
      if (request.signal) result.signal = request.signal;
    }
    if (request.writeOutcome) result.writeOutcome = request.writeOutcome;
    if (request.failure_code) result.failure_code = request.failure_code;
    if (request.failureStage) result.failureStage = request.failureStage;
    if (error) result.error = error;
    return result;
  }
  find(id) {
    const request = this.#requests.get(id);
    if (!request) throw new BrokerError("Request not found.", 404);
    return request;
  }
  async status(id) {
    await this.sweep();
    return this.public(this.find(id));
  }
  async list() {
    await this.sweep();
    return [...this.#requests.values()].map((r) => this.public(r, true)).reverse();
  }
  notices() {
    return [...this.#notices.values()].filter((n) => !n.dismissed && this.now() < n.expires_at);
  }
  dismissNotice(id) {
    const notice = this.#notices.get(id);
    if (!notice) throw new BrokerError("Notification not found.", 404);
    notice.dismissed = true;
    this.changed();
    this.notifier?.dismiss?.(id);
  }
  async revokeGrant(id) {
    let failure;
    try {
      await this.grants.revoke(id);
    } catch {
      failure = true;
    }
    for (const request of this.#requests.values()) {
      if (request.grant_id === id && !terminal.has(request.state))
        await this.release(request.request_id, "revoked");
    }
    for (const notice of this.#notices.values()) {
      if (notice.grant_id === id) {
        notice.revoked = true;
        this.notifier?.update?.(notice);
      }
    }
    this.changed();
    if (failure)
      throw new BrokerError("Access stopped, but persisting grant revocation failed.", 500);
    return { grant_id: id, state: "revoked" };
  }
  async saveLogin(id, login) {
    await this.sweep();
    const request = this.find(id);
    if (request.state !== "pending" || !request.allow_save || this.#closing)
      throw new BrokerError("Request is no longer awaiting a saved login.", 409);
    if (
      (login.authProvider !== undefined &&
        (login.authProvider !== "google" ||
          request.field !== "username" ||
          login.password !== "")) ||
      typeof login.username !== "string" ||
      typeof login.password !== "string" ||
      login.username.length > 4096 ||
      login.password.length > 4096 ||
      (request.field !== "password" && !login.username) ||
      (request.field !== "username" && !login.password)
    )
      throw new BrokerError("Enter the requested login fields.", 400);
    if (!this.matchesAccount(request, { username: login.username }))
      throw new BrokerError("Login does not match the requested account filters.", 400);
    request.state = "saving";
    request.error = undefined;
    request.failure_code = undefined;
    request.failureStage = undefined;
    request.writeOutcome = undefined;
    try {
      const candidate = await this.provider.create(request.site, login);
      request.writeOutcome = "saved";
      await this.sweep();
      // Saving in the vault cannot authorize a caller that was stopped meanwhile.
      if (request.state !== "saving" || this.#closing) return;
      delete request.generateUsername;
      request.candidates.push(candidate);
      request.state = "pending";
      return await this.decide(id, true, candidate.item_id);
    } catch (error) {
      if (terminal.has(request.state)) return this.public(request);
      const code =
        request.writeOutcome === "saved"
          ? "credential_prepare_failed"
          : error instanceof BrokerError && Object.hasOwn(vaultFailures, error.code)
            ? error.code
            : "vault_write_unconfirmed";
      request.failure_code = code;
      request.writeOutcome = vaultFailures[code].outcome;
      request.error = vaultFailures[code].message;
      request.state = "failed";
      return this.public(request);
    }
  }
  destinationError(request, code) {
    request.failure_code = code;
    request.writeOutcome = "not_attempted";
    request.error = vaultFailures[code].message;
    this.changed();
    return this.public(request);
  }
  async decide(id, approve, itemId, always = false, automaticGrant, options = {}) {
    await this.sweep();
    const request = this.find(id);
    if (request.state !== "pending" && !(request.state === "searching" && !approve))
      throw new BrokerError("Request is no longer awaiting approval.", 409);
    if (!approve) {
      request.state = "denied";
      request.denialReason = options.denialReason;
      request.denialMessage = options.denialMessage;
      return this.public(request);
    }
    const password = passwordScope(request, this.provider.mode);
    if (always && password) approvalScope(password, options.approvalScope);
    if (request.generateUsername !== undefined) {
      if (
        always ||
        automaticGrant ||
        options.saveHost ||
        options.approvalScope ||
        options.durationSeconds
      )
        throw new BrokerError("Generated logins require allow once.", 400);
      if (itemId !== undefined && itemId !== "generate-new-login")
        throw new BrokerError("Choose the new generated login.", 400);
      if (options.generateAccount !== undefined) {
        if (
          request.generateAccount !== undefined &&
          options.generateAccount !== request.generateAccount
        )
          throw vaultFailure("vault_destination_unavailable");
        if (
          typeof options.generateAccount !== "string" ||
          !this.provider.accounts?.includes(options.generateAccount)
        )
          return this.destinationError(request, "vault_destination_unavailable");
        request.generateAccount = options.generateAccount;
      }
      if (this.provider.accounts && !this.provider.accounts.includes(request.generateAccount))
        return this.destinationError(
          request,
          request.generateAccount === undefined
            ? "vault_destination_required"
            : "vault_destination_unavailable",
        );
      const username = request.generateUsername;
      request.allow_save = true;
      try {
        return await this.saveLogin(id, {
          account: request.generateAccount,
          username,
          password: randomBytes(24).toString("base64url"),
        });
      } finally {
        request.allow_save = false;
      }
    }
    let allowHostMismatch = false;
    if (request.site) {
      const selected =
        itemId ?? (request.candidates.length === 1 ? request.candidates[0].item_id : undefined);
      const candidate = request.candidates.find((candidate) => candidate.item_id === selected);
      if (!candidate) throw new BrokerError("Choose one of the listed vault credentials.");
      allowHostMismatch = candidate.hostMismatch === true;
      if (allowHostMismatch && automaticGrant)
        throw new BrokerError("Automatic access requires a matching saved host.");
      if (allowHostMismatch && (always || options.saveHost) && !request.allow_save_host)
        throw new BrokerError("This provider cannot save the requested host.");
      request.item_id = selected;
    } else if (itemId && itemId !== request.item_id) {
      throw new BrokerError("Selected item does not match the request.");
    }
    request.state = "preparing";
    if (allowHostMismatch && (always || options.saveHost)) {
      try {
        const saved = await this.provider.addHost(request.item_id, request.field, request.site);
        await this.sweep();
        if (request.state !== "preparing" || this.#closing) return this.public(request);
        request.candidates = request.candidates.map((candidate) =>
          candidate.item_id === request.item_id
            ? { ...candidate, hosts: saved.hosts, hostMismatch: false }
            : candidate,
        );
        allowHostMismatch = false;
      } catch {
        if (request.state === "preparing") {
          request.error =
            "Could not save the host in Bitwarden. No ongoing access was granted. Try again or allow once.";
          request.state = "pending";
        }
        throw new BrokerError("Could not save the host in Bitwarden.", 502);
      }
    }
    let file;
    let failureStage = "approval_scope";
    try {
      if (always) {
        if (!this.notifier) throw new Error();
        const scope = approvalScope(
          password ?? (await commandScope(request, this.provider.mode)),
          options.approvalScope,
        );
        if (request.state !== "preparing" || this.#closing) return this.public(request);
        const grant = await this.grants.add(
          scope,
          request.item_id,
          request.ttl_seconds,
          options.durationSeconds,
        );
        request.grant_id = grant.grant_id;
      }
      if (automaticGrant && !this.grants.get(automaticGrant.grant_id)) throw new Error();
      failureStage = "vault_retrieval";
      let value = await this.provider.get(request.item_id, request.field, request.site, {
        allowHostMismatch,
      });
      failureStage = "approval_scope";
      const grant = request.grant_id && this.grants.get(request.grant_id);
      if (request.grant_id) {
        if (!grant) throw new Error();
        const basis =
          grant.scope.kind === "password"
            ? password
            : await commandScope(request, this.provider.mode);
        if (
          !basis ||
          scopeKey(
            grant.scope.approvalScope ? approvalScope(basis, grant.scope.approvalScope) : basis,
          ) !== grant.key
        )
          throw new Error();
      }
      // Release/shutdown can cancel an in-flight provider call.
      await this.sweep();
      if (request.state !== "preparing" || this.#closing) return this.public(request);
      if (request.kind === "browser") {
        request.expires_at = this.now() + request.ttl_seconds * 1000;
        request.state = "running";
        try {
          request.browserFlight = Promise.resolve().then(() =>
            request.browserSignIn(value, request.browserAbort.signal),
          );
          await request.browserFlight;
          if (request.state === "running") request.state = "completed";
        } catch {
          if (request.state === "running") {
            request.failure_code = "browser_sign_in_failed";
            request.error = "T3 could not submit the sign-in form. Check the browser tab.";
            request.state = "failed";
          }
        } finally {
          delete request.browserSignIn;
          delete request.browserFlight;
        }
        return this.public(request);
      }
      failureStage = "credential_file";
      file = join(this.leaseDir, `lease-${request.request_id}.secret`);
      const fd = openSync(
        file,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, value, { encoding: "utf8" });
      } finally {
        closeSync(fd);
        value = undefined;
      }
      request.expires_at = this.now() + request.ttl_seconds * 1000;
      if (this.watchdog) {
        failureStage = "expiry_watchdog";
        const timer = spawn(
          process.execPath,
          [
            ...(this.workerEntrypoint
              ? [...this.workerEntrypoint, "watchdog"]
              : this.watchdogProgram
                ? ["--input-type=module", "-e", this.watchdogProgram, "--", "watchdog"]
                : [fileURLToPath(new URL("./watchdog.js", import.meta.url))]),
            file,
            String(Date.now() + request.ttl_seconds * 1000),
          ],
          {
            detached: true,
            stdio: "ignore",
            env:
              this.workerEntrypoint || process.versions.electron
                ? { ELECTRON_RUN_AS_NODE: "1" }
                : {},
          },
        );
        await new Promise((resolve, reject) => {
          timer.once("spawn", resolve);
          timer.once("error", reject);
        });
        timer.unref();
      }
      if (request.state !== "preparing" || this.#closing) {
        await unlink(file);
        return this.public(request);
      }
      request.path = file;
      failureStage = "consumer_setup";
      if (request.kind === "exec") await this.execute(request);
      else request.state = "active";
    } catch (error) {
      if (file) await unlink(file).catch(() => {});
      if (request.state === "preparing") {
        request.state = "failed";
        request.failureStage = failureStage;
        if (failureStage === "vault_retrieval") {
          this.onVaultFailure?.({
            stage: "get_item",
            category:
              error instanceof BrokerError
                ? (error.category ?? "retrieval_failed")
                : "retrieval_failed",
            threadId: request.origin?.threadId,
          });
        }
        request.failure_code =
          request.writeOutcome === "saved"
            ? "credential_prepare_failed"
            : "credential_delivery_failed";
        request.error =
          request.writeOutcome === "saved"
            ? vaultFailures.credential_prepare_failed.message
            : "Credential delivery failed. Check the provider in the human terminal; no provider output is exposed.";
      }
    }
    return this.public(request);
  }
  async release(id, state = "released") {
    const request = this.find(id);
    if (!terminal.has(request.state)) {
      request.cleanup_pending = true;
      request.state = state;
      // Concurrent cancellation paths share the same cleanup milestone.
      request.cleanupPromise = (async () => {
        try {
          request.browserAbort?.abort();
          if (request.runner?.connected) request.runner.disconnect();
          if (request.path) await this.remove(request);
        } catch (error) {
          request.state = "failed";
          throw error;
        } finally {
          if (request.runnerExit) await request.runnerExit;
          await request.browserFlight?.catch(() => {});
          request.cleanup_pending = false;
          this.changed();
        }
      })();
    }
    if (request.cleanupPromise) await request.cleanupPromise;
    return this.public(request);
  }
  async remove(request) {
    try {
      await unlink(request.path);
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new BrokerError("Credential cleanup failed; manual cleanup required.", 500);
    }
  }
  async sweep() {
    const now = this.now();
    for (const [id, notice] of this.#notices) {
      if (now >= notice.expires_at) {
        this.notifier?.dismiss?.(id);
        this.#notices.delete(id);
        this.changed();
      }
    }
    for (const request of this.#requests.values()) {
      if (
        ["pending", "searching", "saving", "preparing"].includes(request.state) &&
        request.approval_deadline !== null &&
        now >= request.approval_deadline
      ) {
        await this.release(request.request_id, "expired");
      }
      if (["active", "running"].includes(request.state) && now >= request.expires_at) {
        await this.release(request.request_id, "expired");
      }
      if (terminal.has(request.state) && now - request.created_at > 3_600_000)
        this.#requests.delete(request.request_id);
    }
  }
  async execute(request) {
    const env = {};
    // Inherit ordinary OS configuration only, excluding ambient credentials.
    for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "USER", "LOGNAME"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    if (this.workerEntrypoint || process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    if (request.consumerEnvironment?.T3_BROWSER_URL)
      env.T3_BROWSER_URL = request.consumerEnvironment.T3_BROWSER_URL;
    const runner = fork(
      this.workerEntrypoint?.[0] ??
        (this.runnerProgram ? "-e" : fileURLToPath(new URL("./runner.js", import.meta.url))),
      [
        ...(this.workerEntrypoint
          ? [...this.workerEntrypoint.slice(1), "runner"]
          : this.runnerProgram
            ? [this.runnerProgram, "--", "runner"]
            : []),
        JSON.stringify({
          argv: request.argv,
          argv0: request.argv0,
          cwd: request.cwd,
          file: request.path,
          file_env: request.file_env,
          expires_at: request.expires_at,
          host_worker:
            this.workerEntrypoint !== undefined &&
            request.argv[0] === process.execPath &&
            this.workerEntrypoint.every((argument, index) => request.argv[index + 1] === argument),
        }),
      ],
      {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env,
        execArgv: this.workerEntrypoint ? [] : this.runnerProgram ? ["--input-type=module"] : [],
      },
    );
    request.runner = runner;
    request.runnerExit = new Promise((resolve) => {
      runner.once("exit", resolve);
      runner.once("close", resolve);
      runner.once("error", () => {
        if (!runner.pid) resolve();
      });
    });
    await new Promise((resolve) => {
      let settled = false;
      const ready = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const fail = async () => {
        if (["preparing", "running"].includes(request.state)) {
          request.cleanup_pending = true;
          request.state = "failed";
          request.failure_code = "supervisor_start_failed";
          request.error =
            "Approved command failed to start or supervise; child output is withheld.";
          request.cleanupPromise = (async () => {
            try {
              await this.remove(request);
            } catch {
              request.failure_code = "credential_cleanup_failed";
              request.error = "Credential cleanup failed; manual cleanup required.";
            } finally {
              await request.runnerExit;
              request.cleanup_pending = false;
              this.changed();
            }
          })();
          await request.cleanupPromise;
        }
        ready();
      };
      runner.on("message", async (message) => {
        if (
          !message ||
          !["running", "completed", "failed", "expired", "released"].includes(message.state)
        )
          return;
        if (["preparing", "running"].includes(request.state)) {
          request.state = message.state;
          if (message.state !== "running") {
            request.exit_code = Number.isInteger(message.exit_code) ? message.exit_code : null;
            request.signal = typeof message.signal === "string" ? message.signal : null;
            if (message.state === "failed") {
              request.error = "Approved command failed. Child output is withheld.";
              if (
                [
                  "consumer_start_failed",
                  "consumer_exit_failed",
                  "credential_cleanup_failed",
                ].includes(message.failure_code)
              )
                request.failure_code = message.failure_code;
            }
            await this.remove(request).catch(() => {});
          }
        } else if (runner.connected) runner.disconnect();
        ready();
      });
      runner.once("error", fail);
      runner.once("exit", fail);
    });
  }
  async close() {
    this.#closing = true;
    clearInterval(this.#timer);
    this.notifier?.close?.();
    let failure;
    for (const request of this.#requests.values()) {
      try {
        await this.release(request.request_id);
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      await this.provider.close();
    } catch (error) {
      failure ??= error;
    }
    if (this.#lockOwned) {
      await unlink(this.lockPath);
      this.#lockOwned = false;
    }
    if (failure) throw failure;
  }
}
