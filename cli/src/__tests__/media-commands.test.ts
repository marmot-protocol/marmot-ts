import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaUnavailableError } from "@internet-privacy/marmot-ts/client";
import { parseAge, parseSize } from "../arguments.js";
import { help, parse } from "./helpers/program.js";
import { attachmentSummaries, guessMediaType, terminalSafe } from "../media.js";
import { protocolMethods, type LiveSession } from "../protocol-session.js";

const group = "ab".repeat(32);
const message = "cd".repeat(32);
const hash = "ef".repeat(32);

const imeta = (filename: string) => [
  "imeta",
  "v encrypted-media-v2",
  "locator blossom-v1 https://blossom.example/" + hash,
  "ciphertext_sha256 " + hash,
  "plaintext_sha256 " + hash,
  "nonce " + "00".repeat(12),
  "m text/plain",
  "filename " + filename,
];

describe("media command line", () => {
  it("parses media send with absolute paths and guessed or forced types", async () => {
    await expect(
      parse([
        "media",
        "send",
        group,
        "photo.JPG",
        "dir/notes",
        "--message",
        "look",
      ]),
    ).resolves.toEqual({
      command: "media.send",
      params: {
        groupId: group,
        caption: "look",
        files: [
          {
            path: resolve("photo.JPG"),
            filename: "photo.JPG",
            type: "image/jpeg",
          },
          {
            path: resolve("dir/notes"),
            filename: "notes",
            type: "application/octet-stream",
          },
        ],
      },
    });
    const forced = await parse([
      "media",
      "send",
      group,
      "a.png",
      "--type",
      "text/plain",
    ]);
    expect(forced.params).toMatchObject({
      files: [{ type: "text/plain" }],
    });
    await expect(
      parse(["media", "send", group, "a.png", "--type", "png"]),
    ).rejects.toThrow("Invalid --type");
    await expect(parse(["media", "send", group])).rejects.toThrow(
      "Missing required argument 'files'",
    );
  });

  it("parses media download with a default index and the caller's directory", async () => {
    await expect(parse(["media", "download", group, message])).resolves.toEqual(
      {
        command: "media.download",
        params: {
          groupId: group,
          messageId: message,
          index: 0,
          directory: process.cwd(),
        },
      },
    );
    await expect(
      parse(["media", "download", group, message, "2", "--output", "out.bin"]),
    ).resolves.toMatchObject({
      params: { index: 2, output: resolve("out.bin") },
    });
    await expect(
      parse(["media", "download", group, message, "--", "-1"]),
    ).rejects.toThrow("Invalid INDEX");
    await expect(
      parse(["media", "download", group, message, "x"]),
    ).rejects.toThrow("Invalid INDEX");
  });

  it("accepts --blossom more than once on group create only", async () => {
    await expect(
      parse([
        "group",
        "create",
        "Team",
        "--blossom",
        "https://a.example",
        "--blossom",
        "https://b.example",
      ]),
    ).resolves.toEqual({
      command: "group.create",
      params: {
        name: "Team",
        mediaEndpoints: ["https://a.example", "https://b.example"],
      },
    });
    await expect(
      parse(["group", "create", "Team", "--blossom", "ftp://a.example"]),
    ).rejects.toThrow("Invalid Blossom server");
    await expect(
      parse(["group", "create", "Team", "--blossom", "http://a.example"]),
    ).rejects.toThrow("Invalid Blossom server");
    await expect(
      parse(["group", "create", "Team", "--blossom", "http://127.0.0.1:3000"]),
    ).resolves.toMatchObject({
      params: { mediaEndpoints: ["http://127.0.0.1:3000"] },
    });
    await expect(
      parse(["group", "info", group, "--blossom", "https://a.example"]),
    ).rejects.toThrow("Unknown option '--blossom'");
    await expect(
      parse(["media", "set-endpoints", group, "https://a.example"]),
    ).resolves.toEqual({
      command: "media.set-endpoints",
      params: { groupId: group, urls: ["https://a.example"] },
    });
  });

  it("parses media cache commands", async () => {
    await expect(parse(["media", "cache", "usage"])).resolves.toEqual({
      command: "media.cache.usage",
      params: {},
    });
    await expect(
      parse(["media", "cache", "clear", group.toUpperCase()]),
    ).resolves.toEqual({
      command: "media.cache.clear",
      params: { groupId: group },
    });
    await expect(parse(["media", "cache", "sweep", group])).resolves.toEqual({
      command: "media.cache.sweep",
      params: { groupId: group },
    });
    await expect(
      parse(["media", "cache", "rm", group, message, "1"]),
    ).resolves.toEqual({
      command: "media.cache.rm",
      params: { groupId: group, messageId: message, index: 1 },
    });
    await expect(
      parse([
        "media",
        "cache",
        "evict",
        "--max-bytes",
        "64M",
        "--older-than",
        "30d",
      ]),
    ).resolves.toEqual({
      command: "media.cache.evict",
      params: { maxBytes: 64 * 1024 * 1024, olderThanMs: 30 * 86400000 },
    });
    await expect(parse(["media", "cache", "evict"])).rejects.toThrow(
      "Pass --max-bytes, --older-than or both",
    );
    await expect(parse(["media", "cache"])).rejects.toThrow(
      "Missing media cache subcommand. Choose one of: usage, rm, clear, evict, sweep",
    );
    await expect(parse(["media", "cache", "rekey"])).rejects.toThrow(
      "Unknown command 'media cache rekey'",
    );
    await expect(parse(["media", "cache", "rm", group])).rejects.toThrow(
      "Missing required argument 'message'. See marmots media cache rm --help",
    );
    await expect(
      parse(["media", "list", group, "--max-bytes", "1"]),
    ).rejects.toThrow("Unknown option '--max-bytes'");
    await expect(
      parse(["daemon", "start", "--media-key-file", "k"]),
    ).resolves.toMatchObject({ command: "daemon.start" });
    await expect(
      parse(["media", "list", group, "--media-key-file", "k"]),
    ).rejects.toThrow("Unknown option '--media-key-file'");
  });

  it("parses cache sizes and ages", () => {
    expect(parseSize("1048576")).toBe(1048576);
    expect(parseSize("500k")).toBe(512000);
    expect(parseSize("2G")).toBe(2 * 1024 ** 3);
    expect(parseSize("0")).toBe(0);
    for (const bad of ["", "-1", "1.5M", "1T", "M"])
      expect(() => parseSize(bad)).toThrow("Invalid --max-bytes");
    expect(parseAge("90s")).toBe(90000);
    expect(parseAge("12h")).toBe(12 * 3600000);
    for (const bad of ["", "12", "1w", "-1d"])
      expect(() => parseAge(bad)).toThrow("Invalid --older-than");
  });

  it("documents the media family and that no Blossom server is a default", async () => {
    const media = await help(["media"]);
    expect(media).toContain("send [options] <group> <files...>");
    expect(media).toContain("download [options] <group> <message> [index]");
    expect(await help(["media", "send"])).toContain(
      "Usage: marmots media send [options] <group> <files...>",
    );
    expect(await help(["media", "cache", "evict"])).toContain(
      "--max-bytes <size>",
    );
    expect(await help(["media", "cache"])).toContain("sweep [group]");
    expect(await help(["daemon"])).toContain("MARMOTS_MEDIA_PASSPHRASE");
    expect(await help(["group"])).toContain("no default server");
  });
});

describe("media helpers", () => {
  it("guesses types, sanitizes names and summarizes attachments", () => {
    expect(guessMediaType("a.tar.GZ")).toBe("application/octet-stream");
    expect(guessMediaType("voice.ogg")).toBe("audio/ogg");
    expect(terminalSafe("a\u001b]52;c;x\u0007b‮c\u009bd")).toBe("a]52;c;xbcd");
    expect(
      attachmentSummaries([
        ["ms", "1"],
        imeta("a\u001b.txt"),
        ["imeta", "v encrypted-media-v1"],
      ]),
    ).toEqual([
      { index: 0, filename: "a.txt", mediaType: "text/plain" },
      { index: 1, invalid: "unsupported_format" },
    ]);
  });
});

describe("media session methods", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });
  function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), "marmots-media-"));
    dirs.push(dir);
    return dir;
  }
  function setup() {
    const groupObject = {
      idStr: group,
      session: { parentToken: "parent" },
      snapshot: { members: [], groupData: { adminPubkeys: [] } },
      database: {
        messages: {
          query: vi.fn(async () => [
            {
              id: message,
              kind: 9,
              pubkey: "a".repeat(64),
              createdAt: 5,
              content: "",
              tags: [imeta("only.txt")],
            },
          ]),
        },
      },
    };
    const media = {
      send: vi.fn(async (_group: string, files: { data: Uint8Array }[]) => ({
        messageId: message,
        attachments: files.map(() => ({
          filename: "x.txt",
          mediaType: "text/plain",
          plaintextSha256: hash,
          ciphertextSha256: hash,
          locators: [
            { kind: "blossom-v1", value: "https://b.example/" + hash },
          ],
        })),
        results: [{ response: { "wss://r": { ok: true, from: "wss://r" } } }],
      })),
      list: vi.fn(async () => [] as unknown[]),
      download: vi.fn(async () => ({
        data: new TextEncoder().encode("secret"),
        size: 6,
        source: "network",
        attachment: {
          filename: "../report‮.txt",
          mediaType: "text/plain",
          plaintextSha256: hash,
          ciphertextSha256: hash,
        },
      })),
      usage: vi.fn(async () => ({
        entries: 2,
        bytes: 30,
        byKind: {
          attachment: { entries: 1, bytes: 10 },
          "group-image": { entries: 1, bytes: 20 },
        },
      })),
      has: vi.fn(async () => true),
      delete: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      evict: vi.fn(async () => ({ removed: 1, bytes: 10 })),
      sweep: vi.fn(async () => ({ removed: 3 })),
    };
    const client = {
      groups: { get: vi.fn(async () => groupObject), create: vi.fn() },
      media,
    };
    const live = {
      client,
      pubkey: "a".repeat(64),
      relays: ["wss://r"],
    } as unknown as LiveSession;
    return { methods: protocolMethods(async () => live), client, media };
  }

  it("lists attachment-only messages with their attachments", async () => {
    const { methods } = setup();
    const [row] = await methods["message.list"]({ groupId: group });
    expect(row).toMatchObject({
      content: "",
      attachments: [
        { index: 0, filename: "only.txt", mediaType: "text/plain" },
      ],
    });
  });

  it("creates groups without media unless given Blossom servers", async () => {
    const { methods, client } = setup();
    client.groups.create.mockResolvedValue({
      idStr: group,
      snapshot: { members: [], status: "active", epoch: 0n },
    });
    await methods["group.create"]({ name: "Team" });
    expect(client.groups.create).toHaveBeenLastCalledWith("Team", {
      relays: ["wss://r"],
    });
    await methods["group.create"]({
      name: "Team",
      mediaEndpoints: ["https://blossom.example.com"],
    });
    expect(client.groups.create).toHaveBeenLastCalledWith("Team", {
      relays: ["wss://r"],
      mediaEndpoints: ["https://blossom.example.com/"],
    });
    await expect(
      methods["group.create"]({ name: "Team", mediaEndpoints: ["nope"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reads files in the daemon and reports each attachment", async () => {
    const { methods, media } = setup();
    const dir = tempDir();
    writeFileSync(join(dir, "x.txt"), "hello");
    const result = await methods["media.send"]({
      groupId: group,
      files: [
        { path: join(dir, "x.txt"), filename: "x.txt", type: "text/plain" },
      ],
      caption: "hi",
    });
    const [sentFile] = media.send.mock.calls[0]![1];
    expect(new TextDecoder().decode(sentFile!.data)).toBe("hello");
    expect(sentFile).toMatchObject({ filename: "x.txt", type: "text/plain" });
    expect(result).toMatchObject({
      messageId: message,
      relays: ["wss://r"],
      attachments: [{ index: 0, size: 5, servers: [expect.any(String)] }],
    });
    await expect(
      methods["media.send"]({
        groupId: group,
        files: [{ path: join(dir, "missing"), filename: "m", type: "a/b" }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("writes a private file under a sanitized basename and never overwrites it", async () => {
    const { methods } = setup();
    const dir = tempDir();
    const result = await methods["media.download"]({
      groupId: group,
      messageId: message,
      directory: dir,
    });
    const path = join(dir, "report.txt");
    expect(result).toMatchObject({
      path,
      size: 6,
      filename: "../report.txt",
      source: "network",
    });
    expect(readFileSync(path, "utf8")).toBe("secret");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await expect(
      methods["media.download"]({
        groupId: group,
        messageId: message,
        directory: dir,
      }),
    ).rejects.toMatchObject({ code: "FILE_EXISTS" });
    const output = join(dir, "chosen.bin");
    writeFileSync(output, "old", { mode: 0o644 });
    await methods["media.download"]({
      groupId: group,
      messageId: message,
      directory: dir,
      output,
    });
    expect(readFileSync(output, "utf8")).toBe("secret");
    expect(statSync(output).mode & 0o777).toBe(0o600);
  });

  it("maps unavailable attachments to stable error codes", async () => {
    const { methods, media } = setup();
    media.download.mockRejectedValueOnce(
      new MediaUnavailableError("key-unavailable", "gone"),
    );
    await expect(
      methods["media.download"]({
        groupId: group,
        messageId: message,
        directory: tempDir(),
      }),
    ).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });
  });

  it("lists whether each attachment is cached and its size", async () => {
    const { methods, media } = setup();
    media.list.mockResolvedValueOnce([
      {
        messageId: message,
        attachmentIndex: 0,
        sender: "a".repeat(64),
        createdAt: 5,
        caption: "",
        outcome: "ok",
        cached: true,
        size: 12,
        filename: "a.txt",
      },
      {
        messageId: message,
        attachmentIndex: 1,
        sender: "a".repeat(64),
        createdAt: 5,
        caption: "",
        outcome: "ok",
        cached: false,
      },
    ]);
    const rows = await methods["media.list"]({ groupId: group });
    expect(rows.map(({ cached, size }) => ({ cached, size }))).toEqual([
      { cached: true, size: 12 },
      { cached: false, size: null },
    ]);
  });

  it("manages the media cache through client.media", async () => {
    const { methods, media } = setup();
    await expect(methods["media.cache.usage"]({})).resolves.toMatchObject({
      groupId: null,
      entries: 2,
      bytes: 30,
      byKind: { attachment: { entries: 1, bytes: 10 } },
    });
    expect(media.usage).toHaveBeenLastCalledWith(undefined);
    await expect(
      methods["media.cache.rm"]({ groupId: group, messageId: message }),
    ).resolves.toEqual({
      groupId: group,
      messageId: message,
      index: 0,
      removed: true,
    });
    expect(media.delete).toHaveBeenCalledWith(group, message, 0);
    await expect(
      methods["media.cache.clear"]({ groupId: group }),
    ).resolves.toEqual({ groupId: group, removed: 2, bytes: 30 });
    expect(media.clear).toHaveBeenCalledWith(group);
    await expect(
      methods["media.cache.evict"]({ maxBytes: 5, olderThanMs: 1000 }),
    ).resolves.toEqual({ removed: 1, bytes: 10 });
    expect(media.evict).toHaveBeenCalledWith({ maxBytes: 5, olderThan: 1000 });
    await expect(methods["media.cache.evict"]({})).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(methods["media.cache.sweep"]({})).resolves.toEqual({
      groupId: null,
      removed: 3,
    });
  });

  it("wipes the daemon's copy of downloaded plaintext", async () => {
    const { methods, media } = setup();
    const data = new TextEncoder().encode("secret");
    media.download.mockResolvedValueOnce({
      data,
      size: 6,
      source: "cache",
      attachment: {
        filename: "x.txt",
        mediaType: "text/plain",
        plaintextSha256: hash,
        ciphertextSha256: hash,
      },
    });
    const result = await methods["media.download"]({
      groupId: group,
      messageId: message,
      directory: tempDir(),
    });
    expect(result.source).toBe("cache");
    expect([...data].every((byte) => byte === 0)).toBe(true);
  });
});
