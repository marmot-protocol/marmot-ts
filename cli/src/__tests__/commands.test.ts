import { describe, expect, it } from "vitest";
import { parseRetention, UsageError } from "../arguments.js";
import { help, parse } from "./helpers/program.js";
import { nprofileEncode, npubEncode } from "applesauce-core/helpers/pointers";

const group = "ab".repeat(32);
const pubkey = "cd".repeat(32);

describe("operands", () => {
  it("accepts any-case hex IDs and normalizes them to lowercase", async () => {
    await expect(
      parse(["group", "promote", group.toUpperCase(), pubkey.toUpperCase()]),
    ).resolves.toEqual({
      command: "group.promote",
      params: { groupId: group, pubkey },
    });
    await expect(
      parse(["profile", "get", pubkey.toUpperCase()]),
    ).resolves.toMatchObject({ params: { pubkey } });
    await expect(
      parse(["invite", "accept", group.toUpperCase()]),
    ).resolves.toMatchObject({ params: { inviteId: group } });
  });

  it("invites by npub or nprofile, keeping the nprofile's relay hints", async () => {
    await expect(
      parse(["invite", "send", group, npubEncode(pubkey)]),
    ).resolves.toEqual({
      command: "invite.send",
      params: { groupId: group, pubkey },
    });
    const nprofile = nprofileEncode({
      pubkey,
      relays: ["wss://hint.example", "https://not-a-relay.example"],
    });
    await expect(
      parse(["invite", "send", group, `nostr:${nprofile}`]),
    ).resolves.toEqual({
      command: "invite.send",
      params: { groupId: group, pubkey, relays: ["wss://hint.example/"] },
    });
    await expect(
      parse(["invite", "send", group, "note1" + "q".repeat(58)]),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it("accepts the shorter MLS group IDs returned by White Noise", async () => {
    const id = "AB".repeat(16);
    for (const argv of [
      ["group", "info", id],
      ["message", "send", id, "hello"],
      ["watch", id],
    ])
      await expect(parse(argv)).resolves.toMatchObject({
        params: { groupId: id.toLowerCase() },
      });
  });

  it("parses the watch start position and own-message switch", async () => {
    await expect(
      parse(["watch", group, "--after", "0", "--include-own"]),
    ).resolves.toEqual({
      command: "watch",
      params: { groupId: group, options: { after: 0, includeOwn: true } },
    });
    await expect(
      parse(["watch", group, "--after", "1", "--cursor", "inbox"]),
    ).rejects.toThrow("cannot be used with option '--cursor <name>'");
    await expect(parse(["watch", group, "--after", "1.5"])).rejects.toThrow(
      "Expected a watch position",
    );
    await expect(
      parse(["watch", group, "--once", "--timeout", "30s"]),
    ).resolves.toMatchObject({
      params: { options: { once: true, timeoutMs: 30000 } },
    });
  });

  it("reports the format requirement for each malformed operand", async () => {
    for (const bad of ["", "nogroup", group + "a", group + "\n"])
      await expect(parse(["group", "info", bad])).rejects.toThrow(
        `Invalid GROUP '${bad}': a group ID must be non-empty, even-length hex`,
      );
    const shortId = "ab".repeat(16);
    await expect(parse(["invite", "send", group, shortId])).rejects.toThrow(
      "expected a 64-character hex public key, npub or nprofile",
    );
    await expect(parse(["invite", "preview", shortId])).rejects.toThrow(
      "an invite ID must be 64 hex characters",
    );
    await expect(parse(["message", "list", "zz"])).rejects.toBeInstanceOf(
      UsageError,
    );
  });

  it("rejects empty and whitespace-only names alike", async () => {
    for (const name of ["", "   "]) {
      await expect(parse(["group", "create", name])).rejects.toThrow(
        "Group name must not be empty",
      );
      await expect(
        parse(["group", "update", group, "--name", name]),
      ).rejects.toThrow("Group name must not be empty");
      await expect(parse(["profile", "set", "--name", name])).rejects.toThrow(
        "Profile name must not be empty",
      );
    }
    await expect(parse(["profile", "set"])).rejects.toThrow(
      "Required option '--name <name>' not specified",
    );
  });

  it("parses group metadata updates and requires at least one field", async () => {
    await expect(
      parse([
        "group",
        "update",
        group,
        "--retention",
        "1h",
        "--description",
        "",
      ]),
    ).resolves.toEqual({
      command: "group.update",
      params: { groupId: group, description: "", retention: "3600" },
    });
    await expect(parse(["group", "update", group])).rejects.toThrow(
      "Supply at least one group metadata field",
    );
    await expect(parse(["group", "disband", group])).rejects.toThrow(
      "Pass --confirm to disband permanently",
    );
  });

  it("rejects empty and whitespace-only messages alike", async () => {
    for (const text of ["", "  \t"]) {
      await expect(parse(["message", "send", group, text])).rejects.toThrow(
        "Message must not be empty",
      );
      await expect(
        parse(["message", "send", group, "--stdin"], text + "\n"),
      ).rejects.toThrow("Message must not be empty");
    }
  });

  it("reads message text from stdin exactly as given", async () => {
    await expect(
      parse(["message", "send", group, "--stdin"], "hi\n"),
    ).resolves.toEqual({
      command: "message.send",
      params: { groupId: group, content: "hi\n" },
    });
    await expect(
      parse(["message", "send", group, "hi", "--stdin"]),
    ).rejects.toThrow("Pass the message text or --stdin, not both");
    await expect(parse(["message", "send", group])).rejects.toThrow(
      "Missing TEXT",
    );
  });

  it("sends text starting with '-' after '--'", async () => {
    await expect(
      parse(["--json", "message", "send", group, "--", "-hello"]),
    ).resolves.toEqual({
      command: "message.send",
      params: { groupId: group, content: "-hello" },
    });
  });

  it("validates relay URLs on the command line", async () => {
    await expect(
      parse(["config", "set-relays", "wss://a.test", "wss://a.test"]),
    ).resolves.toEqual({
      command: "config.set-relays",
      params: { relays: ["wss://a.test/"] },
    });
    await expect(
      parse(["config", "set-relays", "https://a.test"]),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it("passes the media key file of lifecycle commands as an absolute path", async () => {
    await expect(
      parse(["daemon", "restart", "--media-key-file", "/k/key"]),
    ).resolves.toEqual({
      command: "daemon.restart",
      params: { mediaKeyFile: "/k/key" },
    });
    await expect(parse(["daemon", "run"])).resolves.toEqual({
      command: "daemon.run",
      params: {},
    });
  });
});

describe("errors", () => {
  it("lists a family's subcommands when the subcommand is missing or unknown", async () => {
    await expect(parse(["config"])).rejects.toThrow(
      "Missing config subcommand. Choose one of: get, set-relays",
    );
    await expect(parse(["key-package", "delete"])).rejects.toThrow(
      "Unknown command 'key-package delete'. key-package subcommands: ensure, list, rotate, purge",
    );
    await expect(parse(["disband-status", group])).rejects.toThrow(
      "Unknown command 'disband-status'",
    );
  });

  it("reports arity problems with the command's help", async () => {
    await expect(parse(["group", "create"])).rejects.toThrow(
      "Missing required argument 'name'. See marmots group create --help",
    );
    await expect(parse(["invite", "send", group])).rejects.toThrow(
      "Missing required argument 'pubkey'. See marmots invite send --help",
    );
    await expect(
      parse(["message", "send", group, "hello", "world"]),
    ).rejects.toThrow("Too many arguments for 'send'");
  });

  it("rejects options of other commands and explains leading dashes", async () => {
    await expect(
      parse(["group", "info", group, "--limit", "3"]),
    ).rejects.toThrow("Unknown option '--limit'");
    await expect(parse(["message", "send", group, "-hello"])).rejects.toThrow(
      "Unknown option '-hello'. To pass an argument starting with '-', put it after '--'. See marmots message send --help",
    );
    await expect(parse(["group", "list", "--frob"])).rejects.toBeInstanceOf(
      UsageError,
    );
  });

  it("rejects repeated flags", async () => {
    await expect(
      parse(["--profile", "a", "--profile", "b", "config", "get"]),
    ).rejects.toThrow("--profile was given more than once");
    await expect(
      parse(["-d", "x", "--directory", "y", "config", "get"]),
    ).rejects.toThrow("-d/--directory was given more than once");
    await expect(parse(["--json", "--json", "config", "get"])).rejects.toThrow(
      "--json was given more than once",
    );
    await expect(parse(["config", "get", "--json", "--json"])).rejects.toThrow(
      "--json was given more than once",
    );
  });

  it("rejects -d together with --profile", async () => {
    await expect(
      parse(["-d", "x", "--profile", "y", "config", "get"]),
    ).rejects.toThrow("cannot be used with option '-d, --directory <dir>'");
  });

  it("reads global options before or after the command", async () => {
    await expect(
      parse(["config", "get", "--json", "--no-autostart"]),
    ).resolves.toEqual({ command: "config.get", params: {} });
  });
});

describe("retention", () => {
  it("accepts seconds and s/m/h/d durations", () => {
    expect(parseRetention("0")).toBe("0");
    expect(parseRetention("3600")).toBe("3600");
    expect(parseRetention("45s")).toBe("45");
    expect(parseRetention("15m")).toBe("900");
    expect(parseRetention("1h")).toBe("3600");
    expect(parseRetention("30d")).toBe("2592000");
  });

  it("shows the accepted formats on bad input", () => {
    for (const bad of ["1w", "-1", "1.5h", "", "99999999999999999999d"])
      expect(() => parseRetention(bad)).toThrow(
        "Use whole seconds (3600) or a duration such as 30s, 15m, 12h or 30d",
      );
  });
});

describe("help", () => {
  it("documents the global options and every command family", async () => {
    const text = await help();
    expect(text).toMatch(/^Usage: marmots/);
    for (const option of ["--json", "--version", "--no-autostart", "--profile"])
      expect(text).toContain(option);
    for (const family of [
      "daemon",
      "config",
      "signer",
      "profile",
      "key-package",
      "group",
      "invite",
      "message",
      "media",
      "watch",
    ])
      expect(text).toMatch(new RegExp(`^ {2}${family}\\b`, "m"));
  });

  it("shows only one family's commands for FAMILY --help", async () => {
    const group = await help(["group"]);
    expect(group).toContain("update [options] <group>");
    expect(group).toContain("--retention takes seconds");
    expect(group).not.toContain("message send");
    const send = await help(["message", "send"]);
    expect(send).toContain(
      "Usage: marmots message send [options] <group> [text]",
    );
    expect(send).not.toContain("--limit");
  });

  it("explains that daemon status never starts the daemon", async () => {
    expect(await help(["daemon"])).toContain(
      "status only reports and never starts it",
    );
  });
});
