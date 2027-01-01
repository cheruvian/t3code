import { execFile } from "node:child_process";
import { realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Never pass CLI output in arguments or write it to a plaintext temporary file.
async function captureListing(runtime, recipient, stdout, stderr) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(recipient)) return "failed";
  const path = join(runtime, "failed-listing.json.gpg");
  try {
    if (await stat(path).catch(() => undefined)) return "exists";
    const ciphertext = await new Promise((resolve, reject) => {
      const child = execFile(
        "gpg",
        [
          "--no-options",
          "--batch",
          "--no-auto-key-locate",
          "--trust-model",
          "always",
          "--recipient",
          recipient,
          "--encrypt",
          "--output",
          "-",
        ],
        { encoding: "buffer", timeout: 10_000, maxBuffer: 48 * 1024 * 1024 },
        (error, data) => (error || !data.length ? reject(new Error()) : resolve(data)),
      );
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          stdoutBase64: stdout.toString("base64"),
          stderrBase64: stderr.toString("base64"),
        }),
      );
    });
    await writeFile(path, ciphertext, { flag: "wx", mode: 0o600 });
    return "saved";
  } catch (error) {
    return error.code === "EEXIST" ? "exists" : "failed";
  }
}

// V8 parse errors can quote decrypted data. Only report structural facts about stdout.
export async function listingDiagnostics(raw, error, result, runtime) {
  const text = raw.trim();
  const shape = !text
    ? "empty"
    : !text.startsWith("[")
      ? "unexpected_prefix"
      : text.endsWith("]")
        ? "array_delimited"
        : "missing_array_end";
  const position = / at position (\d+) \(line \d+ column \d+\)$/.exec(error.message);
  const offset = position
    ? Number(position[1])
    : error.message === "Unexpected end of JSON input"
      ? raw.length
      : undefined;
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  let envelope = "none";
  if (start >= 0 && end > start && (start > 0 || end < raw.length - 1)) {
    try {
      JSON.parse(raw.slice(start, end + 1));
      const before = raw.slice(0, start).trim();
      const after = raw.slice(end + 1).trim();
      envelope = before && after ? "both" : before ? "prefix" : "suffix";
    } catch {
      envelope = "invalid_array";
    }
  }
  const recipient = process.env.T3_BW_DIAGNOSTIC_GPG_FINGERPRINT;
  const target = process.env.T3_BW_DIAGNOSTIC_RUNTIME;
  const enabled =
    runtime && recipient && target && (await realpath(runtime).catch(() => undefined)) === target;
  return {
    bytes: result.stdout.length,
    stderrBytes: result.stderr.length,
    shape,
    envelope,
    ...(offset !== undefined && offset <= raw.length ? { offset } : {}),
    ...(enabled
      ? { capture: await captureListing(runtime, recipient, result.stdout, result.stderr) }
      : {}),
  };
}
