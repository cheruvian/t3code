import { randomUUID } from "node:crypto";
import { Broker } from "./broker.js";
import { ProfileRegistry } from "./profiles.js";
import { AccountProvider } from "./accounts.js";
import { BitwardenProvider } from "./providers.js";
import { BrokerError, VaultRefreshError, parseRequest } from "./common.js";
import { isPasswordRequest } from "./grants.js";
import { access, stat, realpath, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import runnerProgram from "./runner-program.js";
import watchdogProgram from "./watchdog-program.js";

async function resolveExecutable(program, searchPath) {
  const candidates = isAbsolute(program)
    ? [program]
    : searchPath
        .split(delimiter)
        .filter(isAbsolute)
        .map((directory) => join(directory, program));
  for (const candidate of candidates) {
    try {
      const canonical = await realpath(candidate);
      if (!(await stat(canonical)).isFile()) continue;
      await access(canonical, constants.X_OK);
      return { executable: canonical, argv0: basename(candidate) };
    } catch {}
  }
  throw new Error("Executable unavailable.");
}

function denialFeedback(input) {
  if (input.type !== "decide" || input.decision !== "deny") return {};
  if (
    (input.denialReason !== undefined && input.denialReason !== "no_saved_password") ||
    (input.denialMessage !== undefined &&
      (typeof input.denialMessage !== "string" || input.denialMessage.length > 500))
  )
    throw new BrokerError("Invalid denial feedback.");
  return {
    ...(input.denialReason ? { denialReason: input.denialReason } : {}),
    ...(input.denialMessage?.trim() ? { denialMessage: input.denialMessage.trim() } : {}),
  };
}

const terminal = new Set(["denied", "expired", "released", "failed", "completed", "revoked"]);

/** Host adapter. Operator methods are never exposed on the agent socket. */
export class T3CredentialBroker {
  #broker;
  #accounts;
  #profileDirectories = new Set();
  #profiles = [];
  #profileRegistry;
  #profilesLoaded = false;
  #addingAccount = false;
  #refreshing = false;
  #unlockTask;
  #unlocks = new Map();
  #status;
  #listeners = new Set();
  #views = new Map();
  #notices = new Map();
  #executions = new Map();
  #waitingForUnlock = new Map();
  #error;
  #closing = false;
  constructor({
    runtime,
    profileRegistryFile = join(runtime, "profiles.json"),
    workerEntrypoint,
    onVaultFailure,
    provider,
    now = Date.now,
    watchdog = true,
    approvalTimeout = null,
    noticeTimeout = 10000,
    platform = process.platform,
    searchPath = process.env.PATH ?? "",
  }) {
    this.searchPath = searchPath;
    this.runtime = runtime;
    this.#profileRegistry = new ProfileRegistry({ file: profileRegistryFile });
    this.workerEntrypoint = workerEntrypoint;
    this.provider = provider;
    this.onVaultFailure = (failure) => {
      // A tracing failure must never interrupt credential cleanup.
      try {
        onVaultFailure?.(failure);
      } catch {}
    };
    this.now = now;
    this.watchdog = watchdog;
    this.approvalTimeout = approvalTimeout;
    this.noticeTimeout = noticeTimeout;
    this.#status = platform === "win32" ? "unsupported" : "locked";
  }
  state() {
    const snapshot = this.#broker?.snapshot() ?? { requests: [], notices: [], grants: [] };
    return {
      status: this.#status,
      mode: this.#broker?.provider.mode ?? "bitwarden",
      accounts: this.#accounts?.accounts ?? [],
      profiles: [
        ...new Map([
          ...this.#profiles.map((profile) => [profile.directory, profile]),
          ...[...this.#unlocks].map(([directory, entry]) => [
            directory,
            {
              ...this.#profiles.find((profile) => profile.directory === directory),
              saved: this.#profiles.some(
                (profile) => profile.directory === directory && profile.saved,
              ),
              name: entry.name,
              directory,
              executable: entry.executable,
            },
          ]),
        ]).values(),
      ].map((profile) => ({
        ...profile,
        status:
          this.#unlocks.get(profile.directory)?.status ??
          (this.#profileDirectories.has(profile.directory) ? "ready" : "locked"),
        ...((this.#unlocks.get(profile.directory)?.error ??
        this.#accounts?.errorFor(profile.directory))
          ? {
              error:
                this.#unlocks.get(profile.directory)?.error ??
                this.#accounts?.errorFor(profile.directory),
            }
          : {}),
      })),
      addingAccount: this.#addingAccount,
      refreshing: this.#refreshing,
      ...(this.#error ? { error: this.#error } : {}),
      requests: [
        ...[...this.#waitingForUnlock.values()].map((entry) => entry.request),
        ...snapshot.requests.filter((r) => r.kind !== "file" && !terminal.has(r.state)),
        ...snapshot.requests.filter((r) => r.kind !== "file" && terminal.has(r.state)).slice(0, 20),
      ].map((r) => ({
        requestId: r.request_id,
        ...(r.kind === "browser" ? { browserSignIn: true } : {}),
        ...(isPasswordRequest(r) ? { passwordAccess: true } : {}),
        ...(r.generatedLogin ? { generatedLogin: true } : {}),
        ...(r.generateAccount !== undefined ? { generateAccount: r.generateAccount } : {}),
        ...(r.destinationAccounts ? { destinationAccounts: r.destinationAccounts } : {}),
        ...(r.failure_code ? { failureCode: r.failure_code } : {}),
        ...(r.failureStage ? { failureStage: r.failureStage } : {}),
        ...(r.writeOutcome ? { writeOutcome: r.writeOutcome } : {}),
        ...(r.account !== undefined ? { accountFilter: r.account } : {}),
        ...(r.excludeAccounts?.length ? { excludedAccounts: r.excludeAccounts } : {}),
        ...(r.account_filters_cleared ? { accountFiltersCleared: true } : {}),
        state: r.state,
        ...(r.search_phase ? { searchPhase: r.search_phase } : {}),
        site: r.site ?? "Direct item (CLI)",
        field: r.field,
        label: r.label,
        reason: r.reason,
        clientClaim: r.client,
        ttlSeconds: r.ttl_seconds,
        approvalDeadline: r.approval_deadline,
        ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
        argv: r.argv ?? ["Browser sign-in"],
        ...(r.argv0 ? { argv0: r.argv0 } : {}),
        cwd: r.cwd ?? r.origin?.workspace ?? "",
        ...(r.origin ? { origin: r.origin } : {}),
        candidates: (r.candidates ?? []).map((c) => ({
          id: c.item_id,
          name: c.name,
          ...(c.username ? { username: c.username } : {}),
          hosts: c.hosts,
          ...(c.hostMismatch ? { hostMismatch: true } : {}),
          ...(c.matchReason ? { matchReason: c.matchReason } : {}),
          ...(c.kind ? { kind: c.kind } : {}),
        })),
        ...(r.grant_id ? { grantId: r.grant_id } : {}),
        ...(r.search_diagnostics ? { searchDiagnostics: r.search_diagnostics } : {}),
        canSave: r.allow_save === true,
        canSearch: r.allow_search === true,
        canSaveHost: r.allow_save_host === true,
        ...(r.search_query !== undefined ? { searchQuery: r.search_query } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
      notices: snapshot.notices.map((n) => ({
        noticeId: n.notice_id,
        requestId: n.request_id,
        grantId: n.grant_id,
        site: n.site,
        command: n.command,
        reason: n.reason,
        expiresAt: n.expires_at,
        revoked: n.revoked === true,
      })),
      grants: snapshot.grants.map((g) => ({
        grantId: g.grant_id,
        site: g.scope.site ?? "Direct item (CLI)",
        field: g.scope.field,
        argv: g.scope.argv ?? [],
        ...(g.scope.argv0 ? { argv0: g.scope.argv0 } : {}),
        cwd: g.scope.cwd,
        maxTtl: g.max_ttl,
        ...(g.scope.kind === "browser" ? { browserScope: g.scope.approvalScope } : {}),
        ...(g.scope.kind === "password" ? { passwordScope: g.scope.approvalScope } : {}),
        ...(g.scope.origin ? { threadId: g.scope.origin.threadId } : {}),
      })),
    };
  }
  #publish() {
    const state = this.state();
    for (const listener of this.#listeners) listener(state);
    for (const r of this.#broker?.snapshot().requests ?? []) {
      if (terminal.has(r.state) && r.settled) this.#executions.get(r.request_id)?.finish(r);
    }
  }
  subscribe(sessionId, viewId, listener) {
    if (!this.#profilesLoaded) {
      this.#profilesLoaded = true;
      void this.#profileRegistry
        .list()
        .then((profiles) => {
          if (this.#closing) return;
          this.#profiles = profiles;
          this.#publish();
        })
        .catch(() => {
          this.#error = "Could not load saved CLI profiles.";
          this.#publish();
        });
    }
    const key = `${sessionId}:${viewId}`;
    let view = this.#views.get(key);
    if (!view) {
      view = { sessionId, visible: false, subscriptions: new Set() };
      this.#views.set(key, view);
    }
    // Reconnecting RPC streams can overlap while the old transport finishes closing.
    const subscription = (state) => listener(state);
    view.subscriptions.add(subscription);
    this.#listeners.add(subscription);
    listener(this.state());
    return () => {
      if (!view.subscriptions.delete(subscription)) return;
      this.#listeners.delete(subscription);
      if (view.subscriptions.size === 0) {
        this.#views.delete(key);
        this.#lostView(key);
      }
    };
  }

  #lostView(key) {
    for (const [id, entry] of this.#notices) {
      if (entry.owner !== key) continue;
      entry.action("failed");
      this.#notices.delete(id);
    }
    this.#publish();
  }
  async unlock(password, executable, account, profileDirectory) {
    if (this.#closing || this.#status === "unsupported")
      throw new BrokerError("Broker unavailable.");
    if (!this.provider && (typeof password !== "string" || !password || password.length > 4096))
      throw new BrokerError("Invalid unlock.");
    const expanded = profileDirectory
      ? this.#profileRegistry.expand(profileDirectory)
      : (process.env.BITWARDENCLI_APPDATA_DIR ??
        join(
          process.env.HOME ?? "",
          process.platform === "darwin"
            ? "Library/Application Support/Bitwarden CLI"
            : ".config/Bitwarden CLI",
        ));
    if (!isAbsolute(expanded)) throw new BrokerError("Provide an absolute CLI profile directory.");
    const directory = await realpath(expanded).catch(() => expanded);
    const existing = this.#unlocks.get(directory);
    if (existing && existing.status !== "locked")
      throw new BrokerError("This vault is already queued for unlock.");
    if (this.#profileDirectories.has(directory))
      throw new BrokerError("This CLI profile is already unlocked.");
    if ([...this.#unlocks.values()].filter((entry) => entry.status !== "locked").length >= 16)
      throw new BrokerError("Too many vault unlocks are queued.");
    const saved = (await this.#profileRegistry.saved().catch(() => [])).find(
      (profile) => profile.directory === directory,
    );
    // Recheck after loading saved configuration so duplicate concurrent submissions cannot queue.
    if (this.#unlocks.get(directory)?.status && this.#unlocks.get(directory).status !== "locked")
      throw new BrokerError("This vault is already queued for unlock.");
    const entry = {
      name: account ?? saved?.name ?? "Default",
      executable: executable ?? saved?.executable ?? "bw",
      status: "queued",
    };
    this.#unlocks.set(directory, entry);
    this.#publish();
    const task = (this.#unlockTask ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        entry.status = "unlocking";
        this.#publish();
        try {
          await this.#unlock(password, entry.executable, entry.name, directory);
          this.#unlocks.delete(directory);
        } catch (error) {
          entry.status = "locked";
          entry.error =
            error instanceof BrokerError
              ? error.message
              : "Vault unlock failed. Check the saved vault settings and try again.";
          throw error;
        } finally {
          password = undefined;
          this.#publish();
        }
      });
    this.#unlockTask = task;
    return task.finally(() => {
      if (this.#unlockTask === task) this.#unlockTask = undefined;
    });
  }
  async #unlock(password, executable = "bw", account = "Default", profileDirectory) {
    if (profileDirectory) profileDirectory = this.#profileRegistry.expand(profileDirectory);
    if (
      this.#status === "unsupported" ||
      this.#status === "unlocking" ||
      this.#addingAccount ||
      this.#closing
    )
      throw new BrokerError("Broker unavailable.");
    if (this.#status === "ready" && this.provider) return;
    if (
      typeof account !== "string" ||
      !account.trim() ||
      account.length > 320 ||
      (profileDirectory !== undefined &&
        (typeof profileDirectory !== "string" || !isAbsolute(profileDirectory)))
    )
      throw new BrokerError("Provide an account name and an absolute CLI profile directory.");
    if (!this.provider && (typeof password !== "string" || !password || password.length > 4096))
      throw new BrokerError("Invalid unlock.");
    if (profileDirectory) {
      try {
        await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
      } catch {
        throw new BrokerError("Could not create the CLI profile directory.");
      }
    }
    account = account.trim();
    const directory = await realpath(
      profileDirectory ??
        process.env.BITWARDENCLI_APPDATA_DIR ??
        join(
          process.env.HOME ?? "",
          process.platform === "darwin"
            ? "Library/Application Support/Bitwarden CLI"
            : ".config/Bitwarden CLI",
        ),
    ).catch(() => profileDirectory ?? "default");
    if (this.#profileDirectories.has(directory))
      throw new BrokerError("This CLI profile is already unlocked.");
    const wasReady = this.#status === "ready";
    if (!this.provider && (typeof password !== "string" || !password || password.length > 4096))
      throw new BrokerError("Invalid unlock.");
    this.#addingAccount = true;
    if (!wasReady) this.#status = "unlocking";
    this.#error = undefined;
    this.#publish();
    const provider =
      this.provider ??
      new BitwardenProvider({
        executable,
        diagnosticRuntime: this.runtime,
        onChange: () => this.#publish(),
        onVaultFailure: this.onVaultFailure,
        env: {
          ...process.env,
          ...(profileDirectory ? { BITWARDENCLI_APPDATA_DIR: profileDirectory } : {}),
        },
        passwordPrompt: async () => {
          const value = password;
          password = undefined;
          return value;
        },
      });
    const accounts = this.#accounts ?? new AccountProvider();
    try {
      if (!this.provider) await accounts.add(account, provider, directory);
      if (this.#closing) {
        await accounts.close();
        throw new BrokerError("Broker unavailable.");
      }
      if (wasReady) {
        await this.#rememberProfile(account, directory, executable);
        this.#profileDirectories.add(directory);
        return;
      }
    } catch (error) {
      this.#addingAccount = false;
      if (!wasReady) this.#status = "locked";
      this.#error =
        error instanceof BrokerError
          ? error.message
          : "Vault unlock failed. Check CLI login and the saved vault settings.";
      this.#publish();
      throw new BrokerError(this.#error);
    } finally {
      password = undefined;
      if (wasReady) {
        this.#addingAccount = false;
        this.#publish();
      }
    }
    const broker = new Broker({
      runtime: this.runtime,
      provider: this.provider ?? accounts,
      now: this.now,
      watchdog: this.watchdog,
      runnerProgram,
      watchdogProgram,
      workerEntrypoint: this.workerEntrypoint,
      approvalTimeout: this.approvalTimeout,
      onChange: () => this.#publish(),
      onVaultFailure: this.onVaultFailure,
      notifier: {
        show: (notice, action) => this.#show(notice, action),
        update: () => this.#publish(),
        dismiss: (id) => {
          this.#notices.delete(id);
          this.#publish();
        },
        close: () => {
          for (const entry of this.#notices.values()) entry.reject?.();
          this.#notices.clear();
        },
      },
    });
    try {
      await broker.initialize();
      if (this.#closing) {
        await broker.close();
        this.#status = "locked";
        return;
      }
      this.#profileDirectories.add(directory);
      this.#broker = broker;
      if (!this.provider) this.#accounts = accounts;
      await this.#rememberProfile(account, directory, executable);
      this.#status = "ready";
      for (const entry of this.#waitingForUnlock.values()) entry.finish();
    } catch {
      await (this.provider ?? accounts).close().catch(() => {});
      this.#status = "locked";
      this.#error =
        "Vault unlock failed. Authenticate the Bitwarden CLI on the server, then unlock privately in T3.";
      throw new BrokerError(this.#error);
    } finally {
      password = undefined;
      this.#addingAccount = false;
      this.#publish();
    }
  }
  #show(notice, action) {
    if (this.#notices.size >= 3 || ![...this.#views.values()].some((v) => v.visible))
      return Promise.reject(new BrokerError("No visible human presenter."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#notices.delete(notice.notice_id);
        reject(new BrokerError("Notification was not shown."));
      }, this.noticeTimeout);
      const entry = {
        action,
        owner: undefined,
        accept: (key) => {
          clearTimeout(timer);
          entry.owner = key;
          entry.accept = undefined;
          entry.reject = undefined;
          resolve();
        },
        reject: () => {
          clearTimeout(timer);
          reject(new BrokerError("Presenter disconnected."));
        },
      };
      this.#notices.set(notice.notice_id, entry);
      this.#publish();
    });
  }
  async #rememberProfile(account, directory, executable) {
    try {
      await this.#profileRegistry.remember(account, directory, executable);
      this.#profiles = await this.#profileRegistry.list();
    } catch {
      this.#error = "Vault unlocked, but its CLI profile location could not be saved.";
    }
  }
  async action(sessionId, input) {
    if (input.type === "discoverProfiles" || input.type === "forgetProfile") {
      if (input.type === "forgetProfile") {
        const entry = this.#unlocks.get(input.directory);
        if (entry && entry.status !== "locked") throw new BrokerError("This vault is unlocking.");
        this.#unlocks.delete(input.directory);
      }
      if (input.type === "forgetProfile") await this.#profileRegistry.forget(input.directory);
      this.#profiles = await this.#profileRegistry.list();
      this.#publish();
      return;
    }
    if (input.type === "unlock")
      return this.unlock(input.password, input.executable, input.account, input.profileDirectory);
    if (input.type === "lock") return this.lock();
    if (input.type === "refresh") {
      if (this.#status !== "ready") throw new BrokerError("Unlock an account before refreshing.");
      if (this.#refreshing) return;
      this.#refreshing = true;
      this.#publish();
      try {
        await this.#broker.provider.refresh?.();
      } catch (error) {
        if (error instanceof VaultRefreshError) {
          const { stage, category } = error.refreshFailure;
          throw new VaultRefreshError("Vault refresh failed.", stage, category);
        }
        throw new BrokerError("Vault refresh failed.");
      } finally {
        this.#refreshing = false;
        this.#publish();
      }
      return;
    }
    if (input.type === "presenter") {
      const key = `${sessionId}:${input.viewId}`;
      const view = this.#views.get(key);
      if (!view) throw new BrokerError("Presenter not attached.");
      if (view.visible === input.visible) return;
      view.visible = input.visible;
      if (!view.visible) this.#lostView(key);
      return;
    }
    if (input.type === "seen") {
      const key = `${sessionId}:${input.viewId}`;
      if (!this.#views.get(key)?.visible) throw new BrokerError("Presenter not visible.");
      this.#notices.get(input.noticeId)?.accept?.(key);
      return;
    }
    const waiting = this.#waitingForUnlock.get(input.requestId);
    if (waiting) {
      if (input.type === "stop" || (input.type === "decide" && input.decision === "deny")) {
        waiting.finish(input.type === "stop" ? "released" : "denied", denialFeedback(input));
        this.#publish();
        return;
      }
      throw new BrokerError("Unlock the vault before approving access.");
    }
    const broker = this.#broker;
    if (!broker) throw new BrokerError("Vault is locked.");
    if (input.type === "decide")
      await broker.decide(
        input.requestId,
        input.decision !== "deny",
        input.candidateId,
        input.decision === "always",
        undefined,
        {
          generateAccount: input.generateAccount,
          approvalScope: input.approvalScope,
          durationSeconds: input.durationSeconds,
          saveHost: input.saveHost,
          ...denialFeedback(input),
        },
      );
    else if (input.type === "setAccountFilters")
      await broker.setAccountFilters(input.requestId, input.enabled);
    else if (input.type === "search") await broker.searchVault(input.requestId, input.query);
    else if (input.type === "saveLogin")
      await broker.saveLogin(input.requestId, {
        ...(input.account ? { account: input.account } : {}),
        ...(input.authProvider ? { authProvider: input.authProvider } : {}),
        username: input.username,
        password: input.password,
      });
    else if (input.type === "dismiss") broker.dismissNotice(input.noticeId);
    else if (input.type === "revoke") await broker.revokeGrant(input.grantId);
    else if (input.type === "stop") await broker.release(input.requestId);
    else throw new BrokerError("Unknown operator operation.");
    this.#publish();
  }
  execute(origin, input, signal, consumerEnvironment) {
    return this.#request(origin, input, signal, { consumerEnvironment });
  }
  signIn(origin, input, signal, browserSignIn) {
    return this.#request(
      origin,
      { ...input, field: "login", label: "Browser sign-in", ttlSeconds: 20 },
      signal,
      { browserSignIn },
    );
  }
  async #request(origin, input, signal, { browserSignIn, consumerEnvironment }) {
    if (signal?.aborted)
      return Promise.reject(
        new BrokerError("Credential caller was cancelled.", 409, "caller_cancelled"),
      );
    if (this.#status === "unsupported")
      return Promise.reject(
        new BrokerError("Platform security adapters are unavailable.", 503, "unsupported_platform"),
      );
    const parsed = parseRequest(
      {
        kind: browserSignIn ? "file" : "exec",
        site: input.site,
        account: input.account,
        excludeAccounts: input.excludeAccounts,
        field: input.field,
        label: input.label,
        reason: input.reason,
        client: "T3 agent (identity supplied by server)",
        ttl_seconds: input.ttlSeconds,
        ...(browserSignIn
          ? {}
          : {
              argv: input.argv,
              cwd: input.cwd ?? origin.workspace,
              file_env: "CB_CREDENTIAL_FILE",
            }),
      },
      { allowCommandName: true },
    );
    // Check on the server that will actually run the command, before searching
    // the vault or asking the human to authorize an unusable consumer.
    let parsedArgv0;
    if (!browserSignIn)
      try {
        const [executable, directory] = await Promise.all([
          resolveExecutable(parsed.argv[0], this.searchPath),
          stat(parsed.cwd),
        ]);
        if (!directory.isDirectory()) throw new Error();
        // Multicall binaries select behavior from argv[0], independently of the pinned path.
        // Approval, grant fingerprinting, and spawning all use this same path.
        // Changing PATH or retargeting its symlink cannot select another binary.
        parsed.argv = [executable.executable, ...parsed.argv.slice(1)];
        parsedArgv0 = executable.argv0;
      } catch {
        throw new BrokerError(
          "Consumer unavailable: check that the command is installed on this environment’s PATH and its working directory exists.",
          400,
          "consumer_unavailable",
        );
      }
    if (signal?.aborted)
      throw new BrokerError("Credential caller was cancelled.", 409, "caller_cancelled");
    if (this.#closing) throw new BrokerError("Broker unavailable.", 503, "broker_unavailable");
    if (this.#status !== "ready") {
      const requestId = randomUUID();
      const result = await new Promise((resolve) => {
        const abort = () => finish("released");
        const finish = (state, feedback = {}) => {
          this.#waitingForUnlock.delete(requestId);
          signal?.removeEventListener("abort", abort);
          resolve(state ? { requestId, state, ...feedback } : undefined);
        };
        this.#waitingForUnlock.set(requestId, {
          origin,
          finish,
          request: {
            ...parsed,
            ...(browserSignIn ? { kind: "browser" } : {}),
            request_id: requestId,
            state: "awaiting_unlock",
            origin,
            approval_deadline: null,
          },
        });
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        this.#publish();
      });
      if (result) return result;
    }
    if (signal?.aborted)
      throw new BrokerError("Credential caller was cancelled.", 409, "caller_cancelled");
    const broker = this.#broker;
    if (this.#closing || !broker || this.#status !== "ready")
      throw new BrokerError("Broker unavailable.", 503, "broker_unavailable");
    const request = broker.request(parsed, origin, {
      browserSignIn,
      consumerEnvironment,
      generateUsername: input.generateUsername,
      generateAccount: input.generateAccount,
      allowSave: true,
      allowSearch: true,
      argv0: parsedArgv0,
    });
    return new Promise((resolve, reject) => {
      const finish = (r) => {
        this.#executions.delete(request.request_id);
        signal?.removeEventListener("abort", abort);
        // Explicit allowlist: no choices, vault ids, command output, or credential path.
        resolve({
          requestId: r.request_id,
          state: r.state,
          ...(r.search_phase ? { searchPhase: r.search_phase } : {}),
          ...(r.expires_at ? { expiresAt: r.expires_at } : {}),
          ...(r.exit_code !== undefined ? { exitCode: r.exit_code } : {}),
          ...(r.signal !== undefined ? { signal: r.signal } : {}),
          ...(r.failure_code ? { failureCode: r.failure_code } : {}),
          ...(r.failureStage ? { failureStage: r.failureStage } : {}),
          ...(r.writeOutcome ? { writeOutcome: r.writeOutcome } : {}),
          ...(r.denialReason ? { denialReason: r.denialReason } : {}),
          ...(r.denialMessage ? { denialMessage: r.denialMessage } : {}),
        });
      };
      const abort = () => {
        void broker.release(request.request_id).then(
          () => this.#publish(),
          () => reject(new BrokerError("Caller cleanup failed.")),
        );
      };
      this.#executions.set(request.request_id, { origin, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      this.#publish();
    });
  }
  async sweep() {
    await this.#broker?.sweep();
    this.#publish();
  }
  async cancelCall(toolCallId) {
    for (const entry of this.#waitingForUnlock.values()) {
      if (entry.origin.toolCallId === toolCallId) entry.finish("released");
    }
    for (const [id, execution] of this.#executions) {
      if (execution.origin.toolCallId === toolCallId) await this.#broker.release(id);
    }
    this.#publish();
  }
  async cancelSession(providerSessionId) {
    for (const entry of this.#waitingForUnlock.values()) {
      if (entry.origin.providerSessionId === providerSessionId) entry.finish("released");
    }
    for (const [id, execution] of this.#executions) {
      if (execution.origin.providerSessionId === providerSessionId) await this.#broker.release(id);
    }
    this.#publish();
  }
  async lock() {
    const broker = this.#broker;
    if (this.#status === "unlocking" || this.#addingAccount || this.#unlockTask)
      throw new BrokerError("Unlock is in progress.");
    for (const entry of this.#waitingForUnlock.values()) entry.finish("released");
    if (broker) {
      await broker.close();
      this.#publish(); // Resolve every still-waiting tool call before forgetting requests.
      this.#broker = undefined;
      this.#accounts = undefined;
      this.#profileDirectories.clear();
    }
    if (this.#status !== "unsupported") this.#status = "locked";
    this.#publish();
  }
  async close() {
    this.#closing = true;
    for (const entry of this.#waitingForUnlock.values()) entry.finish("released");
    if (this.#unlockTask) {
      void this.#unlockTask
        .finally(() => {
          this.#unlockTask = undefined;
          return this.lock();
        })
        .catch(() => {});
      return;
    }
    await this.lock();
  }
}
