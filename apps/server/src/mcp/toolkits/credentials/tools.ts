import {
  CredentialExecInput,
  CredentialSignInInput,
  CredentialExecution,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as CredentialBroker from "../../../secrets/CredentialBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";

const dependencies = [
  SecureRandom.SecureRandom,
  CredentialBroker.CredentialBroker,
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
];

export const CredentialsToolkit = Toolkit.make(
  Tool.make("credential_broker_exec", {
    description:
      "Use a saved login or SSH key in a prepared script through a private temporary file. To add a new password, set generateUsername to the new login username, generateAccount to the requested Bitwarden account label (such as LSE), and field=login: after explicit Allow once approval the broker generates a random password, saves a new Bitwarden login for site, and delivers it privately to the script. It never changes an existing login or returns the password. To use the existing integrated browser tab, pass browserTabId from preview_status. The script receives T3_BROWSER_URL and operates that same tab by POSTing JSON: {operation:'fill',selector,value}, {operation:'click',selector}, {operation:'press',selector,key}, {operation:'waitFor',selector,state}, {operation:'isVisible',selector}, or {operation:'url'}. Responses are {result:...}; action failures return {error:'browser_action_failed'}. Never include credential values in tool arguments: the script reads them from CB_CREDENTIAL_FILE and sends them directly to T3_BROWSER_URL. No private page or separate browser is created. Other preview actions wait until this consumer finishes. Request by site hostname; the human selects and approves privately in T3. Set field=password for a UTF-8 password file, field=username for a UTF-8 username, field=login for JSON containing username and password, field=sshKey for a UTF-8 SSH private key file, or field=ssh to let the human choose a key or login. field=ssh delivers JSON with type=sshKey and privateKey, or type=login with username and password. Only the supervised consumer reads it and prepares any temporary identity file, removes it when done, or uses a private askpass helper for password authentication. For SSH, try existing access first; request a credential only after an authentication failure, not a network error or host-key mismatch. SSH key items match the exact hostname in their t3-ssh-hosts text custom field (comma or whitespace separated). For field=sshKey, the consumer passes CB_CREDENTIAL_FILE as the ssh -i path with IdentitiesOnly=yes and IdentityAgent=none, never the key contents. Keep host-key checking enabled and disable password prompts. The destination must already trust the public key. The consumer reads the file path from CB_CREDENTIAL_FILE directly; never read that file through agent tools or shell-expand its contents. Use exit codes or an explicitly non-sensitive receipt for operation status. Existing user-authorized credential workflows remain available if this broker fails. argv may start with a command name such as uv or an absolute executable path. The broker resolves names using this environment’s PATH before approval, shows the resolved executable, and runs that binary. Password access can be allowed once or remembered for the selected site and login in the current thread or project; ttlSeconds must be an integer from 5 to 300. This call waits for both human approval and the consumer to finish. A still-running call or yielded execution cell does not mean approval is pending. Keep the turn open and await the terminal result; send progress in commentary, never a final reply while this call is pending. Ending the turn cancels the request and stops its consumer, including after approval. Only the consumer reads CB_CREDENTIAL_FILE; all child stdout/stderr are discarded. Never put credentials in arguments, snapshots, traces, files you return, or logs. Return metadata only. Revoke & stop ends this tool call and its supervised command; do not retry denied, revoked, or expired access without human direction. No approval, vault listing, or credential-reading tool is exposed.",
    parameters: CredentialExecInput,
    success: CredentialExecution,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
  Tool.make("credential_browser_sign_in", {
    description:
      "Ask T3 to submit a saved Bitwarden login to a standard same-origin HTTPS sign-in form in the existing integrated browser tab. Pass the tab ID from preview_status and the exact site hostname. The human selects the login and may remember permission for this site. T3 sends the password directly to the site's form endpoint. The agent and its commands never receive it. Completed means the form was submitted; check the page for sign-in success or required MFA. If the form is unsupported, tell the user or let them sign in. A browser approval does not grant command access. Wait for the terminal result before ending the turn.",
    parameters: CredentialSignInInput,
    success: CredentialExecution,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  })
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
);
