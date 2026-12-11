/** @module @category Client - Group Media */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64, base64urlnopad } from "@scure/base";
import type { EventSigner } from "applesauce-core";
import { rejectNonRoutableHost } from "../../core/components/host-safety.js";
import type { MediaBlobTransport } from "./media-transfer.js";

export interface BlossomMediaTransportOptions {
  signer: EventSigner;
  /**
   * Contact-time permission, checked before signing or fetching. Defaults to
   * HTTPS, rejecting non-routable literal hosts and localhost. A callback can allow local
   * development endpoints. DNS resolution is controlled by the fetch/network
   * implementation; use a resolver-aware fetch or egress policy to restrict it.
   */
  allowDestination?: (url: URL) => boolean;
  fetch?: typeof globalThis.fetch;
  /**
   * A download that yields no response headers or body bytes for this long is
   * abandoned so the next locator can be tried. Default 30 seconds (MDK's
   * body-idle timeout). The per-transfer deadline still bounds the whole
   * download.
   */
  stallTimeoutMs?: number;
}

/**
 * Encoding of the kind-24242 event in a Blossom `Authorization: Nostr` header.
 * `base64url` (unpadded) is what BUD-11 specifies; `base64` (standard alphabet,
 * padded) is what most deployed servers decode, and the reference server
 * accepts both.
 */
export type BlossomAuthEncoding = "base64" | "base64url";

/** Encode a signed kind-24242 event as a Blossom `Authorization` header value. */
export function encodeBlossomAuthorization(
  event: unknown,
  encoding: BlossomAuthEncoding,
): string {
  const bytes = new TextEncoder().encode(JSON.stringify(event));
  return (
    "Nostr " +
    (encoding === "base64"
      ? base64.encode(bytes)
      : base64urlnopad.encode(bytes))
  );
}

/** Non-success HTTP response from a media server. */
export class MediaHttpError extends Error {
  constructor(
    /** HTTP status code. */
    public readonly status: number,
    /**
     * Server-supplied reason (`X-Reason` header or response text), with control
     * characters removed, long tokens redacted and capped at 200 characters.
     */
    public readonly reason?: string,
    /** Host name of the server that answered. */
    public readonly host?: string,
  ) {
    super(
      `Media HTTP request${host ? ` to ${host}` : ""} failed: HTTP ${status}` +
        (reason ? ` (${reason})` : ""),
    );
    this.name = "MediaHttpError";
  }
}

const MAX_REASON_CHARS = 200;
const MAX_REASON_BYTES = 1024;

/** Strip control characters, redact secrets and long tokens, cap the length. */
function sanitizeReason(
  value: string | null | undefined,
  secrets: readonly string[],
): string | undefined {
  if (!value) return undefined;
  let text = value;
  for (const secret of secrets)
    if (secret) text = text.split(secret).join("[redacted]");
  text = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    // Long base64-like runs could be an echoed credential; hex keys survive.
    .replace(/[A-Za-z0-9+/_=-]{100,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > MAX_REASON_CHARS
    ? text.slice(0, MAX_REASON_CHARS - 1) + "\u2026"
    : text;
}

/** Status codes that may mean the server could not decode the auth header. */
function isAuthRejection(status: number): boolean {
  return status === 400 || status === 401;
}

/** Of failed attempts with different encodings, report the most informative. */
function preferredError(errors: MediaHttpError[]): MediaHttpError {
  const decodeFailure = /base64|padding|encod|symbol|authorization header/i;
  return (
    errors.find((e) => e.reason && !decodeFailure.test(e.reason)) ??
    errors.find((e) => e.reason) ??
    errors[0]!
  );
}

function defaultDestination(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  try {
    rejectNonRoutableHost(url.hostname, "Media destination");
    return true;
  } catch {
    return false;
  }
}

/** Bounded BUD-01/02 adapter. Redirects, browser credentials and caching are disabled. */
export function createBlossomMediaTransport(
  options: BlossomMediaTransportOptions,
): MediaBlobTransport {
  const fetcher = options.fetch ?? globalThis.fetch;
  const allow = options.allowDestination ?? defaultDestination;
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(stallTimeoutMs) || stallTimeoutMs <= 0)
    throw new Error("Invalid media stall timeout");
  /** Per-origin auth header encoding that a server accepted. */
  const acceptedEncoding = new Map<string, BlossomAuthEncoding>();
  function destinationFor(url: string): URL {
    const parsed = new URL(url);
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.href.includes("#") ||
      !allow(new URL(parsed.href))
    )
      throw new Error("Media destination contact denied");
    return parsed;
  }
  async function request(
    url: string,
    outerSignal: AbortSignal,
    maxBytes: number,
    init: RequestInit = {},
    stallMs?: number,
    secrets: readonly string[] = [],
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
      throw new Error("Invalid media byte limit");
    destinationFor(url);
    outerSignal.throwIfAborted();
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progress = () => {
      if (stallMs === undefined) return;
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          stall.abort(
            new DOMException("Media transfer stalled", "TimeoutError"),
          ),
        stallMs,
      );
    };
    const signal = AbortSignal.any([outerSignal, stall.signal]);
    progress();
    try {
      return await read(url, signal, maxBytes, init, progress, secrets);
    } finally {
      clearTimeout(timer);
    }
  }
  async function read(
    url: string,
    signal: AbortSignal,
    maxBytes: number,
    init: RequestInit,
    progress: () => void,
    secrets: readonly string[],
  ) {
    const response = await fetcher(url, {
      ...init,
      signal,
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("Media HTTP request failed: redirected");
    }
    if (!response.ok) {
      const reason =
        response.headers.get("x-reason") ??
        (init.method === "HEAD" ? null : await errorText(response, signal));
      void response.body?.cancel().catch(() => undefined);
      throw new MediaHttpError(
        response.status,
        sanitizeReason(reason, secrets),
        new URL(url).hostname,
      );
    }
    if (init.method === "HEAD") {
      void response.body?.cancel().catch(() => undefined);
      return new Uint8Array(0);
    }
    if (!response.body) throw new Error("Media HTTP response has no body");
    progress();
    const reader = response.body.getReader();
    // Cancelling the stream settles a pending read when the transfer is
    // aborted or stalls between chunks.
    const onAbort = () => void reader.cancel(signal.reason).catch(() => {});
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const length = response.headers.get("content-length");
      if (
        length !== null &&
        (!/^\d+$/.test(length) || Number(length) > maxBytes)
      )
        throw new Error("Media response exceeds byte limit");
      let size = 0;
      let bytes = new Uint8Array(Math.min(maxBytes, 65536));
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        progress();
        if (done) break;
        if (value.length > maxBytes - size)
          throw new Error("Media response exceeds byte limit");
        if (size + value.length > bytes.length) {
          const grown = new Uint8Array(
            Math.min(maxBytes, Math.max(size + value.length, bytes.length * 2)),
          );
          grown.set(bytes.subarray(0, size));
          bytes = grown;
        }
        bytes.set(value, size);
        size += value.length;
      }
      return bytes.slice(0, size);
    } finally {
      signal.removeEventListener("abort", onAbort);
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  /**
   * Servers disagree on the auth header encoding (BUD-11 base64url vs the
   * standard padded base64 most deployments decode). Discover the accepted one
   * with a bodyless BUD-06 `HEAD /upload` preflight where supported, otherwise
   * retry the PUT once. The same signed event is reused for every attempt.
   */
  async function uploadWithEncodingFallback(
    url: string,
    origin: string,
    event: unknown,
    hash: string,
    body: Uint8Array,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const remembered = acceptedEncoding.get(origin);
    let order: BlossomAuthEncoding[] =
      remembered === "base64url"
        ? ["base64url", "base64"]
        : ["base64", "base64url"];
    const authorizations = new Map(
      order.map((encoding) => [
        encoding,
        encodeBlossomAuthorization(event, encoding),
      ]),
    );
    // Without padding or "+"/"/" both encodings are the same string.
    if (authorizations.get("base64") === authorizations.get("base64url"))
      order = order.slice(0, 1);
    // Never echo either credential back in an error reason.
    const secrets = [...authorizations.values()].flatMap((value) => [
      value,
      value.slice(6),
    ]);
    const put = (encoding: BlossomAuthEncoding) =>
      request(
        url,
        signal,
        16 * 1024,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "x-sha-256": hash,
            authorization: authorizations.get(encoding)!,
          },
          body: body as Uint8Array<ArrayBuffer>,
        },
        undefined,
        secrets,
      );
    const failures: MediaHttpError[] = [];
    let preflight = true;
    let chosen: BlossomAuthEncoding | undefined;
    // Skip the preflight once this server's encoding is known.
    if (remembered) chosen = remembered;
    else
      for (const encoding of order) {
        try {
          await request(
            url,
            signal,
            1,
            {
              method: "HEAD",
              headers: {
                "x-sha-256": hash,
                "x-content-length": String(body.byteLength),
                "x-content-type": "application/octet-stream",
                authorization: authorizations.get(encoding)!,
              },
            },
            stallTimeoutMs,
            secrets,
          );
          chosen = encoding;
          break;
        } catch (error) {
          if (!(error instanceof MediaHttpError)) throw error;
          // No BUD-06 support (or a broken HEAD): learn the encoding from PUT.
          if (
            error.status === 404 ||
            error.status === 405 ||
            error.status >= 500
          ) {
            preflight = false;
            break;
          }
          // Size, type, payment or policy refusals are final; no body sent.
          if (!isAuthRejection(error.status)) throw error;
          failures.push(error);
        }
      }
    if (preflight && chosen === undefined) throw preferredError(failures);
    const attempts = chosen ? [chosen] : order;
    for (const encoding of attempts) {
      try {
        const result = await put(encoding);
        acceptedEncoding.set(origin, encoding);
        return result;
      } catch (error) {
        if (!(error instanceof MediaHttpError)) throw error;
        failures.push(error);
        if (!isAuthRejection(error.status)) break;
      }
    }
    throw preferredError(failures);
  }
  /** Read at most a small diagnostic prefix of an error response body. */
  async function errorText(
    response: Response,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const onAbort = () => void reader.cancel(signal.reason).catch(() => {});
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const bytes = new Uint8Array(MAX_REASON_BYTES);
      let size = 0;
      while (size < bytes.length) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.length, bytes.length - size);
        bytes.set(value.subarray(0, take), size);
        size += take;
      }
      return new TextDecoder().decode(bytes.subarray(0, size));
    } catch {
      return null;
    } finally {
      signal.removeEventListener("abort", onAbort);
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  return {
    async fetch({ url, signal, maxBytes }) {
      return request(url, signal, maxBytes, {}, stallTimeoutMs);
    },
    async upload({ baseUrl, data, ciphertextSha256, signal, maxBytes }) {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes <= 0 ||
        data.byteLength > maxBytes
      )
        throw new Error("Media upload exceeds byte limit");
      signal.throwIfAborted();
      // Validate the endpoint before appending a path: query/fragment syntax
      // must not turn /upload into part of a query or fragment.
      const endpoint = destinationFor(baseUrl);
      if (endpoint.href.includes("?") || endpoint.href.includes("#"))
        throw new Error("Invalid Blossom upload endpoint");
      const url = baseUrl.replace(/\/+$/, "") + "/upload";
      const destination = destinationFor(url);
      const uploadData = data.slice();
      const hash = bytesToHex(sha256(uploadData));
      if (ciphertextSha256.toLowerCase() !== hash)
        throw new Error("Media upload ciphertext hash mismatch");
      // All endpoint and input checks precede the external signer.
      const now = Math.floor(Date.now() / 1000);
      const event = await options.signer.signEvent({
        kind: 24242,
        content: "Upload encrypted media",
        // BUD-11 requires created_at strictly in the past.
        created_at: now - 1,
        tags: [
          ["t", "upload"],
          ["x", hash],
          ["expiration", String(now + 600)],
          ["server", destination.hostname],
        ],
      });
      const result = await uploadWithEncodingFallback(
        url,
        destination.origin,
        event,
        hash,
        uploadData,
        signal,
      );
      const descriptor: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(result),
      );
      if (
        !descriptor ||
        typeof descriptor !== "object" ||
        Array.isArray(descriptor)
      )
        throw new Error("Invalid Blossom upload descriptor");
      if (
        "sha256" in descriptor &&
        (typeof descriptor.sha256 !== "string" ||
          descriptor.sha256.toLowerCase() !== hash)
      )
        throw new Error("Blossom upload descriptor hash mismatch");
      const value = "url" in descriptor ? descriptor.url : undefined;
      if (value === undefined || value === "")
        return baseUrl.replace(/\/+$/, "") + "/" + hash;
      if (typeof value !== "string" || !URL.canParse(value))
        throw new Error("Invalid Blossom upload descriptor URL");
      const locator = new URL(value);
      if (!["http:", "https:"].includes(locator.protocol))
        throw new Error("Invalid Blossom upload descriptor URL");
      // Explicit locators need not contain a hash (features/encrypted-media.md).
      // If one is encoded in the path, it must identify this ciphertext.
      const encodedHash = locator.pathname
        .match(/(?<![a-fA-F0-9])[a-fA-F0-9]{64}(?![a-fA-F0-9])/g)
        ?.at(-1);
      if (encodedHash && encodedHash.toLowerCase() !== hash)
        throw new Error("Blossom upload descriptor URL hash mismatch");
      return value;
    },
  };
}
