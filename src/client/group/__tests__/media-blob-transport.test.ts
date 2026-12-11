import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64, base64urlnopad } from "@scure/base";
import { describe, expect, it, vi } from "vitest";
import {
  createBlossomMediaTransport,
  MediaHttpError,
} from "../media-blob-transport.js";
import { testAccount } from "../../../__tests__/helpers/test-accounts.js";

describe("bounded media blob transport", () => {
  it("does not contact a locally denied destination", async () => {
    const fetcher = vi.fn();
    const transport = createBlossomMediaTransport({
      signer: testAccount(6).signer,
      fetch: fetcher,
    });
    await expect(
      transport.fetch({
        url: "http://127.0.0.1/blob",
        signal: new AbortController().signal,
        maxBytes: 20,
      }),
    ).rejects.toThrow(/denied/);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("abandons a download that stops sending bytes", async () => {
    let cancelled = false;
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(3));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    const transport = createBlossomMediaTransport({
      signer: testAccount(6).signer,
      fetch: fetcher,
      stallTimeoutMs: 20,
    });
    await expect(
      transport.fetch({
        url: "https://example.com/blob",
        signal: new AbortController().signal,
        maxBytes: 10,
      }),
    ).rejects.toThrow(/stalled/);
    expect(cancelled).toBe(true);
  });
  it("bounds streaming responses and disables redirects and credentials", async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(11));
              controller.close();
            },
          }),
        ),
    );
    const transport = createBlossomMediaTransport({
      signer: testAccount(6).signer,
      fetch: fetcher,
    });
    await expect(
      transport.fetch({
        url: "https://example.com/blob",
        signal: new AbortController().signal,
        maxBytes: 10,
      }),
    ).rejects.toThrow(/byte limit/);
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
  });
  it("preserves base paths on authenticated uploads and exact descriptor URLs", async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ url: "https://example.com/custom?blob=1" }),
        ),
    );
    const transport = createBlossomMediaTransport({
      signer: testAccount(6).signer,
      fetch: fetcher,
    });
    expect(
      await transport.upload({
        baseUrl: "https://example.com/files/",
        data: Uint8Array.of(1),
        ciphertextSha256: bytesToHex(sha256(Uint8Array.of(1))),
        signal: new AbortController().signal,
        maxBytes: 20,
      }),
    ).toBe("https://example.com/custom?blob=1");
    expect(fetcher.mock.calls[0][0]).toBe("https://example.com/files/upload");
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "HEAD" });
    expect(fetcher.mock.calls[1][0]).toBe("https://example.com/files/upload");
    expect(fetcher.mock.calls[1][1]).toMatchObject({
      method: "PUT",
      headers: { authorization: expect.stringMatching(/^Nostr /) },
    });
  });
});

describe("Blossom upload validation", () => {
  const data = Uint8Array.of(1, 2, 3);
  const hash = bytesToHex(sha256(data));
  function request(baseUrl = "https://example.com/files/") {
    return {
      baseUrl,
      data,
      ciphertextSha256: hash,
      signal: new AbortController().signal,
      maxBytes: 20,
    };
  }
  function setup(descriptor: unknown = {}) {
    const signer = testAccount(6).signer;
    const sign = vi.fn(signer.signEvent.bind(signer));
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify(descriptor)),
    );
    const transport = createBlossomMediaTransport({
      signer: { signEvent: sign, getPublicKey: () => signer.getPublicKey() },
      fetch: fetcher,
    });
    return { transport, sign, fetcher };
  }

  it.each([
    "https://127.0.0.1/",
    "https://10.0.0.1/",
    "https://[::1]/",
    "https://169.254.169.254/",
    "http://example.com/",
    "https://user:password@example.com/",
    "https://example.com/#",
    "https://example.com/?",
    "ftp://example.com/",
  ])("rejects %s before signing or fetching", async (baseUrl) => {
    const { transport, sign, fetcher } = setup();
    await expect(transport.upload(request(baseUrl))).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("validates structural safety even with a permissive destination callback", async () => {
    const sign = vi.fn();
    const fetcher = vi.fn();
    const transport = createBlossomMediaTransport({
      signer: {
        signEvent: sign,
        getPublicKey: () => testAccount(6).signer.getPublicKey(),
      },
      fetch: fetcher,
      allowDestination: () => true,
    });
    for (const url of ["ftp://example.com/", "https://user@example.com/"]) {
      await expect(transport.upload(request(url))).rejects.toThrow(/denied/);
    }
    expect(sign).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects aborted, oversized or wrongly hashed input before signing", async () => {
    const { transport, sign, fetcher } = setup();
    await expect(
      transport.upload({ ...request(), signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await expect(
      transport.upload({ ...request(), maxBytes: 2 }),
    ).rejects.toThrow(/byte limit/);
    await expect(
      transport.upload({ ...request(), ciphertextSha256: "ab".repeat(32) }),
    ).rejects.toThrow(/hash mismatch/);
    expect(sign).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("allows an explicit local development destination", async () => {
    const signer = testAccount(6).signer;
    const fetcher = vi.fn<typeof fetch>(async () => new Response("{}"));
    const transport = createBlossomMediaTransport({
      signer,
      fetch: fetcher,
      allowDestination: (url) => url.origin === "http://localhost:7790",
    });
    await expect(
      transport.upload(request("http://localhost:7790/files/")),
    ).resolves.toBe(`http://localhost:7790/files/${hash}`);
    expect(fetcher).toHaveBeenCalledWith(
      "http://localhost:7790/files/upload",
      expect.objectContaining({ redirect: "error", credentials: "omit" }),
    );
  });

  it("binds authorization and fallback URL to the exact uploaded ciphertext", async () => {
    const { transport, fetcher } = setup({ sha256: hash.toUpperCase() });
    await expect(transport.upload(request())).resolves.toBe(
      `https://example.com/files/${hash}`,
    );
    const init = fetcher.mock.calls[1][1]!;
    expect(init.method).toBe("PUT");
    const headers = init.headers as Record<string, string>;
    const event = JSON.parse(
      new TextDecoder().decode(base64.decode(headers.authorization.slice(6))),
    );
    expect(event).toMatchObject({
      kind: 24242,
      tags: expect.arrayContaining([
        ["t", "upload"],
        ["x", hash],
        ["server", "example.com"],
      ]),
    });
    expect(headers["x-sha-256"]).toBe(hash);
    expect(init.body).toEqual(data);
    expect(event.created_at).toBeLessThan(Math.floor(Date.now() / 1000) + 1);
    // Standard padded base64 is what deployed servers decode first.
    expect(headers.authorization).toMatch(/^Nostr [A-Za-z0-9+/]+={0,2}$/);
    expect((headers.authorization.length - 6) % 4).toBe(0);
  });

  it.each([
    { sha256: "ab".repeat(32) },
    { sha256: 123 },
    { url: `https://example.com/${"ab".repeat(32)}.bin` },
    { url: "javascript:alert(1)" },
    { url: "not a URL" },
    { url: null },
    [],
    null,
  ])("rejects an invalid descriptor %j", async (descriptor) => {
    const { transport } = setup(descriptor);
    await expect(transport.upload(request())).rejects.toThrow(/descriptor/);
  });

  it("keeps the exact matching descriptor URL including path, extension and query", async () => {
    const url = `https://cdn.example.com/media/${hash.toUpperCase()}.bin?download=1`;
    const { transport } = setup({ url, sha256: hash });
    await expect(transport.upload(request())).resolves.toBe(url);
  });

  it("does not interpret arbitrary longer hexadecimal path segments as a content hash", async () => {
    const url = `https://example.com/${"a".repeat(65)}?blob=1`;
    const { transport } = setup({ url });
    await expect(transport.upload(request())).resolves.toBe(url);
  });

  it("checks permission again after signing", async () => {
    let allowed = true;
    const signer = testAccount(6).signer;
    const fetcher = vi.fn();
    const transport = createBlossomMediaTransport({
      signer: {
        getPublicKey: () => signer.getPublicKey(),
        async signEvent(event) {
          allowed = false;
          return signer.signEvent(event);
        },
      },
      fetch: fetcher,
      allowDestination: () => allowed,
    });
    await expect(transport.upload(request())).rejects.toThrow(/denied/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not contact the server when cancelled during signing", async () => {
    const controller = new AbortController();
    const signer = testAccount(6).signer;
    const fetcher = vi.fn();
    const transport = createBlossomMediaTransport({
      signer: {
        getPublicKey: () => signer.getPublicKey(),
        async signEvent(event) {
          controller.abort();
          return signer.signEvent(event);
        },
      },
      fetch: fetcher,
    });
    await expect(
      transport.upload({ ...request(), signal: controller.signal }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("snapshots upload bytes before yielding to an external signer", async () => {
    const mutable = data.slice();
    const signer = testAccount(6).signer;
    const fetcher = vi.fn<typeof fetch>(async () => new Response("{}"));
    const transport = createBlossomMediaTransport({
      signer: {
        getPublicKey: () => signer.getPublicKey(),
        async signEvent(event) {
          mutable.fill(0);
          return signer.signEvent(event);
        },
      },
      fetch: fetcher,
    });
    await transport.upload({ ...request(), data: mutable });
    expect(fetcher.mock.calls[1][1]!.body).toEqual(data);
  });
});

describe("Blossom auth encoding fallback and errors", () => {
  const data = Uint8Array.of(4, 5, 6);
  const hash = bytesToHex(sha256(data));
  const upload = (baseUrl = "https://blobs.example/") => ({
    baseUrl,
    data,
    ciphertextSha256: hash,
    signal: new AbortController().signal,
    maxBytes: 20,
  });
  type Handler = (method: string, authorization: string) => Response;
  function setup(handler: Handler, distinct = true) {
    const calls: { method: string; authorization: string; body: unknown }[] =
      [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = init!.headers as Record<string, string>;
      calls.push({
        method: init!.method!,
        authorization: headers.authorization,
        body: init!.body,
      });
      return handler(init!.method!, headers.authorization);
    });
    const transport = createBlossomMediaTransport({
      // A stand-in event whose two encodings always differ: standard base64
      // needs padding and uses "+" or "/". Servers here do not verify it.
      signer: {
        getPublicKey: async () => "a".repeat(64),
        async signEvent(template) {
          const event = {
            ...template,
            pubkey: "a".repeat(64),
            id: "b".repeat(64),
            sig: "",
          };
          for (let i = 0; ; i++) {
            event.sig = "~?>".repeat(i % 7) + "c".repeat(i);
            const encoded = base64.encode(
              new TextEncoder().encode(JSON.stringify(event)),
            );
            const differs = /[+/]/.test(encoded) && encoded.endsWith("=");
            const same = !/[+/=]/.test(encoded);
            if (distinct ? differs : same) return event;
          }
        },
      },
      fetch: fetcher,
    });
    return { transport, calls };
  }
  const isUrlSafe = (authorization: string) =>
    !/[+/=]/.test(authorization.slice(6));
  const ok = () => new Response(JSON.stringify({ sha256: hash }));
  const reject = (status: number, reason?: string) =>
    new Response(null, {
      status,
      headers: reason ? { "x-reason": reason } : {},
    });

  it("falls back to unpadded base64url during preflight and remembers it per server", async () => {
    const { transport, calls } = setup((method, authorization) => {
      if (!isUrlSafe(authorization)) return reject(400);
      return method === "HEAD" ? new Response(null) : ok();
    });
    await expect(transport.upload(upload())).resolves.toBe(
      `https://blobs.example/${hash}`,
    );
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "HEAD", "PUT"]);
    const [standard, urlSafe] = calls.map((call) => call.authorization);
    // Both encodings carry the same signed event.
    expect(base64urlnopad.encode(base64.decode(standard!.slice(6)))).toBe(
      urlSafe!.slice(6),
    );
    expect(calls[2]!.authorization).toBe(urlSafe);
    // The body is only sent once.
    expect(calls.filter((call) => call.body !== undefined)).toHaveLength(1);

    calls.length = 0;
    await transport.upload(upload());
    expect(calls.map((call) => call.method)).toEqual(["PUT"]);
    expect(isUrlSafe(calls[0]!.authorization)).toBe(true);

    // Another server starts from the default again.
    calls.length = 0;
    await transport.upload(upload("https://other.example/"));
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "HEAD", "PUT"]);
  });

  it("uploads without a preflight when the server lacks BUD-06 HEAD and remembers the encoding", async () => {
    const { transport, calls } = setup((method, authorization) => {
      if (method === "HEAD") return reject(404);
      if (isUrlSafe(authorization))
        return reject(401, "Invalid base64 encoding: Invalid padding");
      return ok();
    });
    await expect(transport.upload(upload())).resolves.toBe(
      `https://blobs.example/${hash}`,
    );
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "PUT"]);
    calls.length = 0;
    await transport.upload(upload());
    expect(calls.map((call) => call.method)).toEqual(["PUT"]);
    expect(isUrlSafe(calls[0]!.authorization)).toBe(false);
  });

  it("retries a PUT once with base64url after an auth decoding rejection", async () => {
    const { transport, calls } = setup((method, authorization) => {
      if (method === "HEAD") return reject(405);
      return isUrlSafe(authorization)
        ? ok()
        : new Response("invalid base64 for auth event", { status: 400 });
    });
    await transport.upload(upload());
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "PUT", "PUT"]);
  });

  it("does not retry an identical header when both encodings coincide", async () => {
    const { transport, calls } = setup(() => reject(400), false);
    await expect(transport.upload(upload())).rejects.toMatchObject({
      status: 400,
    });
    expect(calls.map((call) => call.method)).toEqual(["HEAD"]);
  });

  it("stops at a non-auth preflight refusal with its status and reason", async () => {
    const { transport, calls } = setup(() =>
      reject(415, "unsupported media type application/octet-stream"),
    );
    const error = await transport.upload(upload()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaHttpError);
    expect(error).toMatchObject({
      status: 415,
      reason: "unsupported media type application/octet-stream",
    });
    expect((error as Error).message).toContain("HTTP 415");
    expect(calls.map((call) => call.method)).toEqual(["HEAD"]);
  });

  it("reports the policy reason rather than the decoding failure when both encodings are refused", async () => {
    const { transport, calls } = setup((_method, authorization) =>
      isUrlSafe(authorization)
        ? reject(401, "Invalid base64 encoding: Invalid symbol 95")
        : reject(401, "Public key not allowed to upload to this server"),
    );
    await expect(transport.upload(upload())).rejects.toMatchObject({
      status: 401,
      reason: "Public key not allowed to upload to this server",
    });
    // A refused preflight never sends the body.
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "HEAD"]);
  });

  it("does not leak the authorization or long tokens in a sanitized, capped reason", async () => {
    const { transport, calls } = setup((method, authorization) =>
      method === "HEAD"
        ? reject(404)
        : new Response(
            `bad\u0000auth ${authorization} token ${authorization.slice(6)} ` +
              "x".repeat(150) +
              " end " +
              "y ".repeat(400),
            { status: 403 },
          ),
    );
    const error = (await transport
      .upload(upload())
      .catch((e: unknown) => e)) as MediaHttpError;
    expect(error).toBeInstanceOf(MediaHttpError);
    expect(error.status).toBe(403);
    const authorization = calls[1]!.authorization;
    for (const text of [error.reason!, error.message]) {
      expect(text).not.toContain(authorization.slice(6));
      expect(text).not.toContain(authorization.slice(6, 60));
      expect(text).not.toContain("x".repeat(100));
      expect(text).not.toMatch(/[\u0000-\u001f]/);
    }
    expect(error.reason!.startsWith("bad auth [redacted]")).toBe(true);
    expect(error.reason!.length).toBeLessThanOrEqual(200);
    // A 403 is final: no retry with the other encoding.
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "PUT"]);
  });

  it("includes the status and X-Reason of a failed download", async () => {
    const transport = createBlossomMediaTransport({
      signer: testAccount(6).signer,
      fetch: async () =>
        new Response("ignored body", {
          status: 404,
          headers: { "x-reason": "Blob not found" },
        }),
    });
    await expect(
      transport.fetch({
        url: "https://example.com/blob",
        signal: new AbortController().signal,
        maxBytes: 10,
      }),
    ).rejects.toThrow(
      "Media HTTP request to example.com failed: HTTP 404 (Blob not found)",
    );
  });
});
