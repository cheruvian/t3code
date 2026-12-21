import { PreviewTabId } from "./preview.ts";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";
import { EnvironmentId, ThreadId, ProjectId } from "./baseSchemas.ts";

export const CredentialCaller = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  projectId: Schema.optional(ProjectId),
  projectName: Schema.optional(Schema.String),
  providerInstanceId: ProviderInstanceId,
  providerSessionId: Schema.String,
  runId: Schema.String,
  toolCallId: Schema.String,
  workspace: Schema.String,
  agent: Schema.String,
});
export type CredentialCaller = typeof CredentialCaller.Type;
export const CredentialExecInput = Schema.Struct({
  generateAccount: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ).annotate({
    description:
      "Destination Bitwarden account label for a generated login, for example LSE. This is a vault account, not the website username. Omit to bind the sole unlocked vault or let the human choose a destination during approval. A bound destination never falls back to another vault.",
  }),
  generateUsername: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ).annotate({
    description:
      "Create a NEW Bitwarden login for this username with a cryptographically generated 32-character password after explicit Allow once approval. Requires field=login. Skips saved credentials and remembered grants. Password goes only to Bitwarden and the approved consumer; never returned to the agent.",
  }),
  browserTabId: Schema.optional(PreviewTabId).annotate({
    description:
      "Existing tab from preview_status for this script to operate. The consumer receives T3_BROWSER_URL; no new page is created. Omit for non-browser scripts.",
  }),
  site: Schema.String,
  account: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ).annotate({
    description:
      "Exact username/email or broker candidate ID to use. Filters before remembered approval; never falls back to another account.",
  }),
  excludeAccounts: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))).check(
      Schema.isMaxLength(100),
    ),
  ).annotate({
    description:
      "Exact usernames/emails or broker candidate IDs to exclude from selection and automatic reuse. Exclusions take precedence over account.",
  }),
  field: Schema.Literals(["login", "username", "password", "sshKey", "ssh"]),
  label: Schema.String,
  reason: Schema.String,
  ttlSeconds: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 300 })),
  argv: Schema.Array(Schema.String),
  cwd: Schema.optional(Schema.String),
});
export type CredentialExecInput = typeof CredentialExecInput.Type;

export const CredentialSignInInput = Schema.Struct({
  browserTabId: PreviewTabId,
  site: Schema.String,
  account: CredentialExecInput.fields.account,
  reason: CredentialExecInput.fields.reason,
});
export type CredentialSignInInput = typeof CredentialSignInInput.Type;

export const CredentialBrowserCommand = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("fill"),
    selector: Schema.String,
    value: Schema.String,
  }),
  Schema.Struct({ operation: Schema.Literal("click"), selector: Schema.String }),
  Schema.Struct({
    operation: Schema.Literal("press"),
    selector: Schema.String,
    key: Schema.String,
  }),
  Schema.Struct({
    operation: Schema.Literal("waitFor"),
    selector: Schema.String,
    state: Schema.optional(Schema.Literals(["visible", "hidden", "attached", "detached"])),
  }),
  Schema.Struct({ operation: Schema.Literal("isVisible"), selector: Schema.String }),
  Schema.Struct({ operation: Schema.Literal("url") }),
]);
export type CredentialBrowserCommand = typeof CredentialBrowserCommand.Type;

export const CredentialVaultFailureCode = Schema.Literals([
  "vault_provider_unavailable",
  "vault_destination_required",
  "vault_destination_unavailable",
  "vault_login_expired",
  "vault_write_rejected",
  "vault_write_timeout",
  "vault_response_invalid",
  "vault_write_unconfirmed",
  "credential_prepare_failed",
]);
export const CredentialWriteOutcome = Schema.Literals([
  "not_attempted",
  "rejected",
  "unknown",
  "saved",
]);
export const CredentialExecutionFailureCode = Schema.Union([
  CredentialVaultFailureCode,
  Schema.Literals([
    "no_matching_login",
    "no_matching_ssh_key",
    "vault_search_failed",
    "consumer_start_failed",
    "consumer_exit_failed",
    "supervisor_start_failed",
    "credential_cleanup_failed",
    "credential_delivery_failed",
    "browser_sign_in_failed",
  ]),
]);
export const CredentialExecution = Schema.Struct({
  denialReason: Schema.optional(Schema.Literal("no_saved_password")),
  denialMessage: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  requestId: Schema.String,
  state: Schema.String,
  expiresAt: Schema.optional(Schema.Number),
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  signal: Schema.optional(Schema.NullOr(Schema.String)),
  failureCode: Schema.optional(CredentialExecutionFailureCode),
  failureStage: Schema.optional(
    Schema.Literals([
      "approval_scope",
      "vault_retrieval",
      "credential_file",
      "expiry_watchdog",
      "consumer_setup",
    ]),
  ),
  writeOutcome: Schema.optional(CredentialWriteOutcome),
});
export type CredentialExecution = typeof CredentialExecution.Type;
export const CredentialSearchDiagnostics = Schema.Struct({
  indexedItems: Schema.Number,
  compatibleItems: Schema.Number,
  hostMatches: Schema.Number,
  suggestedMatches: Schema.Number,
  returnedItems: Schema.Number,
  truncated: Schema.Boolean,
  cacheHit: Schema.Boolean,
  durationMs: Schema.Number,
});
export const CredentialApproval = Schema.Struct({
  browserSignIn: Schema.optional(Schema.Boolean),
  passwordAccess: Schema.optional(Schema.Boolean),
  generatedLogin: Schema.optional(Schema.Boolean),
  generateAccount: Schema.optional(Schema.String),
  destinationAccounts: Schema.optional(Schema.Array(Schema.String)),
  failureCode: Schema.optional(CredentialExecutionFailureCode),
  failureStage: Schema.optional(
    Schema.Literals([
      "approval_scope",
      "vault_retrieval",
      "credential_file",
      "expiry_watchdog",
      "consumer_setup",
    ]),
  ),
  writeOutcome: Schema.optional(CredentialWriteOutcome),
  accountFilter: Schema.optional(Schema.String),
  excludedAccounts: Schema.optional(Schema.Array(Schema.String)),
  accountFiltersCleared: Schema.optional(Schema.Boolean),
  searchDiagnostics: Schema.optional(CredentialSearchDiagnostics),
  searchPhase: Schema.optional(Schema.Literals(["syncing", "matching"])),
  canSave: Schema.optional(Schema.Boolean),
  canSearch: Schema.optional(Schema.Boolean),
  canSaveHost: Schema.optional(Schema.Boolean),
  searchQuery: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  requestId: Schema.String,
  state: Schema.String,
  site: Schema.String,
  field: Schema.String,
  label: Schema.String,
  reason: Schema.String,
  clientClaim: Schema.String,
  ttlSeconds: Schema.Number,
  approvalDeadline: Schema.NullOr(Schema.Number),
  expiresAt: Schema.optional(Schema.Number),
  argv: Schema.Array(Schema.String),
  argv0: Schema.optional(Schema.String),
  cwd: Schema.String,
  origin: Schema.optional(CredentialCaller),
  candidates: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      username: Schema.optional(Schema.String),
      hosts: Schema.Array(Schema.String),
      hostMismatch: Schema.optional(Schema.Boolean),
      matchReason: Schema.optional(Schema.Literals(["shortHost", "wildcard"])),
      kind: Schema.optional(Schema.Literals(["login", "sshKey"])),
    }),
  ),
  grantId: Schema.optional(Schema.String),
});
export type CredentialApproval = typeof CredentialApproval.Type;
export const CredentialNotice = Schema.Struct({
  noticeId: Schema.String,
  requestId: Schema.String,
  grantId: Schema.String,
  site: Schema.String,
  command: Schema.String,
  reason: Schema.optional(Schema.String),
  expiresAt: Schema.Number,
  revoked: Schema.Boolean,
});
export type CredentialNotice = typeof CredentialNotice.Type;
export const CredentialBrokerState = Schema.Struct({
  status: Schema.Literals(["locked", "unlocking", "ready", "unsupported"]),
  mode: Schema.String,
  accounts: Schema.optional(Schema.Array(Schema.String)),
  profiles: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        directory: Schema.String,
        saved: Schema.Boolean,
        executable: Schema.optional(Schema.String),
        status: Schema.optional(Schema.Literals(["locked", "queued", "unlocking", "ready"])),
        error: Schema.optional(Schema.String),
      }),
    ),
  ),
  addingAccount: Schema.optional(Schema.Boolean),
  refreshing: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  requests: Schema.Array(CredentialApproval),
  notices: Schema.Array(CredentialNotice),
  grants: Schema.Array(
    Schema.Struct({
      grantId: Schema.String,
      site: Schema.String,
      field: Schema.String,
      argv: Schema.Array(Schema.String),
      argv0: Schema.optional(Schema.String),
      cwd: Schema.String,
      maxTtl: Schema.Number,
      threadId: Schema.optional(Schema.String),
      browserScope: Schema.optional(Schema.Literals(["thread", "project", "t3"])),
      passwordScope: Schema.optional(Schema.Literals(["thread", "project"])),
    }),
  ),
});
export type CredentialBrokerState = typeof CredentialBrokerState.Type;
export const CredentialBrokerAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("discoverProfiles") }),
  Schema.Struct({
    type: Schema.Literal("setAccountFilters"),
    requestId: Schema.String,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("forgetProfile"), directory: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("search"),
    requestId: Schema.String,
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    type: Schema.Literal("saveLogin"),
    authProvider: Schema.optional(Schema.Literal("google")),
    account: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
    requestId: Schema.String,
    username: Schema.String.check(Schema.isMaxLength(4096)),
    password: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    type: Schema.Literal("decide"),
    requestId: Schema.String,
    decision: Schema.Literals(["deny", "once", "always"]),
    denialReason: Schema.optional(Schema.Literal("no_saved_password")),
    denialMessage: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    approvalScope: Schema.optional(Schema.Literals(["thread", "project", "t3"])),
    durationSeconds: Schema.optional(Schema.Literal(3600)),
    saveHost: Schema.optional(Schema.Boolean),
    candidateId: Schema.optional(Schema.String),
    generateAccount: Schema.optional(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("dismiss"), noticeId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("revoke"), grantId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("stop"), requestId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("presenter"),
    viewId: Schema.String,
    visible: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("seen"), viewId: Schema.String, noticeId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("unlock"),
    password: Schema.String,
    executable: Schema.optional(Schema.String),
    account: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
    profileDirectory: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  }),
  Schema.Struct({ type: Schema.Literal("lock") }),
  Schema.Struct({ type: Schema.Literal("refresh") }),
]);
export type CredentialBrokerAction = typeof CredentialBrokerAction.Type;
export const CredentialBrokerFailureCode = Schema.Union([
  CredentialVaultFailureCode,
  Schema.Literals([
    "vault_locked",
    "vault_unlocking",
    "unsupported_platform",
    "browser_unavailable",
    "browser_sign_in_unsupported",
    "invalid_request",
    "consumer_unavailable",
    "caller_cancelled",
    "broker_unavailable",
    "approval_client_unavailable",
  ]),
]);
export class CredentialBrokerError extends Schema.TaggedError<CredentialBrokerError>()(
  "CredentialBrokerError",
  { code: Schema.optional(CredentialBrokerFailureCode) },
) {
  override get message() {
    switch (this.code) {
      case "vault_provider_unavailable":
        return "Bitwarden CLI could not start. Check the vault executable and its permissions. No login was saved.";
      case "vault_destination_required":
        return "Choose a destination vault in Credential access. No login was saved.";
      case "vault_destination_unavailable":
        return "The destination vault is locked or unavailable. Unlock it in Credential access. No login was saved.";
      case "vault_login_expired":
        return "Bitwarden sign-in expired. Sign in to this vault again. The save was rejected.";
      case "vault_write_rejected":
        return "Bitwarden rejected the save. Check this vault's write permissions.";
      case "vault_write_timeout":
      case "vault_response_invalid":
      case "vault_write_unconfirmed":
        return "Bitwarden save outcome is uncertain. Find the existing login before creating another.";
      case "credential_prepare_failed":
        return "The login was saved, but credential access failed. Request the saved login instead of creating another.";
      case "vault_locked":
        return "Credential Broker vault_locked: open Credential access for this environment and unlock the vault privately in T3.";
      case "vault_unlocking":
        return "Credential Broker vault_unlocking: wait for the human's private vault unlock to finish.";
      case "unsupported_platform":
        return "Credential Broker unsupported_platform: this host's security adapters are unavailable.";
      case "browser_unavailable":
        return "Credential Broker browser_unavailable: choose an available tab for this site in the calling thread, release human control, and stop recording.";
      case "browser_sign_in_unsupported":
        return "T3 could not find a standard same-origin HTTPS sign-in form. Ask the user to sign in in the browser.";
      case "invalid_request":
        return "Credential Broker invalid_request: use a valid hostname, a command name or absolute executable path, an absolute working directory, and an integer lifetime of 5–300 seconds.";
      case "consumer_unavailable":
        return "Credential Broker consumer_unavailable: check that the command is installed on this environment’s PATH (or the supplied absolute path is executable) and the working directory exists. No vault search or approval was started.";
      case "approval_client_unavailable":
        return "Credential Broker approval_client_unavailable: no connected, visible client can approve credentials. Connect to this environment with access:read and access:write permissions, open T3, then retry.";
      case "caller_cancelled":
        return "Credential Broker caller_cancelled: the originating tool call or turn ended; no further access is authorized.";
      default:
        return "Credential Broker broker_unavailable: review vault status and access in T3. Provider output is withheld.";
    }
  }
}
