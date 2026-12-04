import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { WatchRecord } from "../watch.js";

const relay = process.env.MARMOTS_TEST_RELAY;
const entry = fileURLToPath(
  new URL("../../../dist/cli/main.js", import.meta.url),
);
const exec = promisify(execFile);

it.skipIf(!relay)(
  "joins two independent daemon profiles and replays an offline message through the packaged CLI",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "ms-cli-"));
    function participant(name: string) {
      const prefix = [entry, "-d", join(dir, name), "--json"];
      return {
        async call(...args: string[]) {
          const { stdout } = await exec(
            process.execPath,
            [...prefix, ...args],
            { timeout: 30000 },
          );
          return JSON.parse(stdout);
        },
        async watch(groupId: string, ready: () => Promise<void>) {
          const child = spawn(
            process.execPath,
            [
              ...prefix,
              "watch",
              groupId,
              "--cursor",
              "acceptance",
              "--once",
              "--timeout",
              "20s",
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let error = "";
          child.stderr
            .setEncoding("utf8")
            .on("data", (chunk) => (error += chunk));
          const closed = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
          });
          const records: WatchRecord[] = [];
          try {
            for await (const line of createInterface({ input: child.stdout })) {
              const record = JSON.parse(line) as WatchRecord;
              records.push(record);
              if (record.type === "ready") await ready();
            }
            expect(await closed, error).toBe(0);
            expect(records.map((r) => r.type)).toEqual(["ready", "message"]);
            return records[1];
          } finally {
            child.kill();
            await closed;
          }
        },
      };
    }
    const alice = participant("alice");
    const bob = participant("bob");
    try {
      for (const peer of [alice, bob]) {
        await peer.call("config", "set-relays", relay!);
        await peer.call("signer", "generate");
      }
      const { pubkey } = await bob.call("signer", "status");
      await bob.call("key-package", "ensure");
      const { groupId } = await alice.call(
        "group",
        "create",
        "agent conversation",
      );
      await alice.call("invite", "send", groupId, pubkey);
      let invite;
      for (let attempt = 0; attempt < 40; attempt++) {
        [invite] = await bob.call("invite", "list");
        if (invite) break;
        await delay(100);
      }
      expect(invite).toBeDefined();
      expect(await bob.call("invite", "accept", invite.inviteId)).toMatchObject(
        { groupId },
      );
      const promoted = await alice.call("group", "promote", groupId, pubkey);
      expect(promoted.adminPubkeys).toContain(pubkey);
      const again = await alice.call("group", "promote", groupId, pubkey);
      expect(again.epoch).toBe(promoted.epoch);
      const demoted = await alice.call("group", "demote", groupId, pubkey);
      expect(demoted.adminPubkeys).not.toContain(pubkey);
      expect(demoted.members).toContain(pubkey);
      const edited = await alice.call(
        "group",
        "update",
        groupId,
        "--name",
        "Team",
        "--description",
        "Planning",
        "--avatar-url",
        "https://example.org/team.png",
        "--retention",
        "3600",
      );
      expect(edited).toMatchObject({
        name: "Team",
        description: "Planning",
        avatarUrl: "https://example.org/team.png",
        retentionSeconds: "3600",
      });
      expect(
        await alice.call("group", "update", groupId, "--description", ""),
      ).toMatchObject({ name: "Team", description: "" });
      let firstId: string | undefined;
      const first = await bob.watch(groupId, async () => {
        const nextRelay = process.env.MARMOTS_TEST_SECOND_RELAY;
        if (nextRelay) {
          const changed = await alice.call(
            "group",
            "set-relays",
            groupId,
            nextRelay,
          );
          expect(changed.relays).toEqual([nextRelay]);
        }
        const sent = await alice.call("message", "send", groupId, "hello");
        if (nextRelay) expect(sent.relays).toEqual([nextRelay]);
        firstId = sent.messageId;
      });
      expect(first).toMatchObject({
        messageId: firstId,
        content: "hello",
        groupId,
      });
      if (process.env.MARMOTS_TEST_SECOND_RELAY) {
        const sent = await Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            (i % 2 ? alice : bob).call(
              "message",
              "send",
              groupId,
              "identical burst text",
            ),
          ),
        );
        const expected = sent
          .filter((_, i) => i % 2 === 1)
          .map((result) => result.messageId);
        const received = [];
        for (let i = 0; i < expected.length; i++) {
          const record = await bob.watch(groupId, async () => {});
          if (record.type === "message") received.push(record.messageId);
        }
        expect(new Set(expected).size).toBe(8);
        expect(received.sort()).toEqual(expected.sort());
      }
      await bob.call("daemon", "stop");
      const offline = await alice.call(
        "message",
        "send",
        groupId,
        "while you were away",
      );
      expect(await bob.watch(groupId, async () => {})).toMatchObject({
        messageId: offline.messageId,
        content: "while you were away",
        groupId,
      });
      await alice.call("group", "promote", groupId, pubkey);
      const removed = await alice.call("group", "remove", groupId, pubkey);
      expect(removed.members).not.toContain(pubkey);
      expect(removed.adminPubkeys).not.toContain(pubkey);
    } finally {
      await Promise.all([
        alice.call("daemon", "stop"),
        bob.call("daemon", "stop"),
      ]);
      await rm(dir, { recursive: true, force: true });
    }
  },
  120000,
);
