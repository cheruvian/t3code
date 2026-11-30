import { randomUUID } from "node:crypto";
import { BrokerError } from "./common.js";

const failureMessages = {
  browser_unavailable:
    "Credential Broker browser_unavailable: choose an available tab for this site in the calling thread and release human control before running the script.",
  consumer_unavailable:
    "Credential Broker consumer_unavailable: check the command on this environment’s PATH (or the supplied absolute executable) and its working directory. No vault search or approval was started.",
  vault_locked: "Credential Broker vault_locked: unlock the vault privately in T3.",
  vault_unlocking:
    "Credential Broker vault_unlocking: wait for the private vault unlock to finish.",
  unsupported_platform:
    "Credential Broker unsupported_platform: this host's security adapters are unavailable.",
  invalid_request:
    "Credential Broker invalid_request: check the hostname, command name or absolute executable, absolute working directory, and 5–300 second lifetime.",
  caller_cancelled: "Credential Broker caller_cancelled: the originating tool call or turn ended.",
  broker_unavailable:
    "Credential Broker broker_unavailable: review access and vault status privately in T3.",
};

/** Request-only MCP compatibility transport; never accepts an operator capability. */
export async function executeInT3(
  input,
  { endpoint, authorization, signal, fetchImplementation = fetch },
) {
  const callId = randomUUID();
  let session;
  async function rpc(id, method, params, callSignal = signal) {
    const response = await fetchImplementation(endpoint, {
      method: "POST",
      signal: callSignal ?? undefined,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization,
        "mcp-protocol-version": "2025-06-18",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok) throw new BrokerError("T3 credential request failed. Review access in T3.");
    session = response.headers.get("mcp-session-id") ?? session;
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel();
      return {};
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream"))
      return response.json();
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > 65536) throw new BrokerError("Invalid T3 credential response.");
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^(?:\r?\n){2}/, "");
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const envelope = JSON.parse(data);
        if (envelope.id === id) return envelope;
      }
    }
    throw new BrokerError("T3 credential response ended before completion.");
  }
  try {
    const initialized = await rpc(callId + ":initialize", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "credential-broker", version: "0.1.0" },
    });
    if (initialized.error) throw new Error();
    await rpc(undefined, "notifications/initialized", {});
    const envelope = await rpc(callId, "tools/call", {
      name: "credential_broker_exec",
      arguments: input,
    });
    if (envelope.error || envelope.result?.isError) {
      // MCP encodes typed failures as JSON text. Recognize only known codes
      // and rebuild the message locally; never echo a foreign error string.
      for (const block of envelope.result?.content ?? []) {
        if (block.type !== "text") continue;
        let failure;
        try {
          failure = JSON.parse(block.text);
        } catch {
          continue;
        }
        if (failure?.code !== "credential_broker_error" || typeof failure.message !== "string")
          continue;
        const code = /^Credential Broker ([a-z_]+):/.exec(failure.message)?.[1];
        if (Object.hasOwn(failureMessages, code ?? ""))
          throw new BrokerError(failureMessages[code], 400, code);
      }
      throw new Error();
    }
    const result =
      envelope.result?.structuredContent ??
      JSON.parse(envelope.result?.content?.find((c) => c.type === "text")?.text ?? "{}");
    if (typeof result.requestId !== "string" || typeof result.state !== "string") throw new Error();
    // Keep the CLI's metadata-only output independent of foreign response extensions.
    return {
      kind: "exec",
      request_id: result.requestId,
      state: result.state,
      ...(typeof result.expiresAt === "number" ? { expires_at: result.expiresAt } : {}),
      ...(typeof result.exitCode === "number" ? { exit_code: result.exitCode } : {}),
      ...(typeof result.signal === "string" ? { signal: result.signal } : {}),
      ...([
        "no_matching_login",
        "no_matching_ssh_key",
        "vault_search_failed",
        "credential_delivery_failed",
        "consumer_start_failed",
        "supervisor_start_failed",
        "credential_cleanup_failed",
      ].includes(result.failureCode)
        ? { failure_code: result.failureCode }
        : {}),
    };
  } catch (error) {
    if (
      !signal?.aborted &&
      error instanceof BrokerError &&
      Object.hasOwn(failureMessages, error.code ?? "")
    )
      throw new BrokerError(failureMessages[error.code], 400, error.code);
    if (signal?.aborted)
      await rpc(undefined, "notifications/cancelled", { requestId: callId }, null).catch(() => {});
    throw new BrokerError(
      signal?.aborted
        ? "T3 credential request interrupted."
        : "T3 credential request failed. Review access and vault status privately in T3.",
    );
  }
}
