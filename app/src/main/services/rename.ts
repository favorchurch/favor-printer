/**
 * Renames this laptop or its bound printer in the cloud registry, through the
 * vendored relay client. A rename changes only the name: it never enrolls,
 * never clears the pairing, and never touches the token.
 *
 * The vendored `rename` throws the same error for every non-2xx answer, so the
 * HTTP status is read from the response here. That is how a duplicate name (409)
 * and a rejected name (400) reach the volunteer as their own reasons.
 */

import { RelayApiClient, RelayAuthError } from "../../../../vendor/relay/apiClient";
import { secureApiUrl } from "../../../../vendor/relay/config";
import type { RelayConfigResponse, RelayRenameRequest } from "../../../../vendor/relay/protocol";
import type { StoredCredentials } from "./secretStore";

export type RenameCloudFailure = "name_taken" | "invalid_name" | "not_found" | "revoked" | "unreachable";

export type RenameCloudOutcome =
  | { ok: true; label: string | null; printerName: string | null }
  | { ok: false; reason: RenameCloudFailure };

export type RenameCloudOptions = {
  apiUrl: string;
  credentials: StoredCredentials;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type RenameCloudDeps = RenameCloudOptions;

/** A printer RSVP binds to this laptop. `cutLabels` is RSVP's cut setting for it: undefined when the answer lacks it (older RSVP) or it is not a boolean. */
export type CloudPrinter = RelayConfigResponse["printers"][number] & { cutLabels?: boolean };

export type CloudNamesOutcome =
  | { ok: true; label: RelayConfigResponse["label"]; printers: CloudPrinter[] }
  | { ok: false; reason: "revoked" | "unreachable" };

/** Keeps RSVP's cut setting only when it is a boolean. Any other value, or none, maps to undefined: never a default. */
function readPrinter(printer: RelayConfigResponse["printers"][number]): CloudPrinter {
  const cutLabels: unknown = "cutLabels" in printer ? printer.cutLabels : undefined;
  return { ...printer, cutLabels: typeof cutLabels === "boolean" ? cutLabels : undefined };
}

export async function readCloudNames(deps: RenameCloudDeps): Promise<CloudNamesOutcome> {
  try {
    const api = new RelayApiClient({
      baseUrl: secureApiUrl(deps.apiUrl),
      relayId: deps.credentials.relayId,
      token: deps.credentials.token,
      timeoutMs: deps.timeoutMs,
      fetch: deps.fetch,
    });
    const { label, printers } = await api.config();
    if (typeof label !== "string" || !Array.isArray(printers) || printers.some((printer) => !printer || typeof printer.id !== "string" || typeof printer.name !== "string")) {
      return { ok: false, reason: "unreachable" };
    }
    return { ok: true, label, printers: printers.map(readPrinter) };
  } catch (error) {
    return { ok: false, reason: error instanceof RelayAuthError ? "revoked" : "unreachable" };
  }
}

/** Never throws. The token goes into the request header and is never returned or logged. */
export async function renameInCloud(request: RelayRenameRequest, options: RenameCloudOptions): Promise<RenameCloudOutcome> {
  let status: number | null = null;
  const fetchImpl = options.fetch ?? fetch;
  let baseUrl: string;
  try {
    baseUrl = secureApiUrl(options.apiUrl);
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  const api = new RelayApiClient({
    baseUrl,
    relayId: options.credentials.relayId,
    token: options.credentials.token,
    timeoutMs: options.timeoutMs,
    fetch: async (url, init) => {
      const response = await fetchImpl(url, init);
      status = response.status;
      return response;
    },
  });

  try {
    const reply = await api.rename(request);
    return {
      ok: true,
      label: "label" in request ? (reply.label ?? null) : null,
      printerName: "printerId" in request ? (reply.printer?.name ?? null) : null,
    };
  } catch (error) {
    if (error instanceof RelayAuthError) return { ok: false, reason: "revoked" };
    if (status === 409) return { ok: false, reason: "name_taken" };
    if (status === 400 || status === 422) return { ok: false, reason: "invalid_name" };
    if (status === 404) return { ok: false, reason: "not_found" };
    return { ok: false, reason: "unreachable" };
  }
}
