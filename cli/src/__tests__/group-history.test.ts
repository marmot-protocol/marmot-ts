import { describe, expect, it } from "vitest";
import { type LiveSession, protocolMethods } from "../protocol-session.js";
import { help, parse } from "./helpers/program.js";

const group = "ab".repeat(32);

describe("group history", () => {
  it("parses GROUP and documents the command", async () => {
    await expect(
      parse(["group", "history", group.toUpperCase()]),
    ).resolves.toEqual({
      command: "group.history",
      params: { groupId: group },
    });
    await expect(parse(["group", "history"])).rejects.toThrow(
      "Missing required argument 'group'",
    );
    const text = await help(["group"]);
    expect(text).toContain("history <group>");
    expect(text).toContain("history lists each retained epoch");
  });

  it("returns the group's commit history", async () => {
    const history = [
      { epoch: 3, tag: "aa", commitDigest: "bb", committer: "cc" },
      {
        epoch: 4,
        tag: "dd",
        commitDigest: "ee",
        committer: "cc",
        changes: [{ type: "keyUpdate", pubkey: "cc" }],
      },
    ];
    const methods = protocolMethods(
      async () =>
        ({
          client: {
            groups: {
              get: async (id: string) => {
                expect(id).toBe(group);
                return { commitHistory: async () => history };
              },
            },
          },
        }) as unknown as LiveSession,
    );
    await expect(methods["group.history"]({ groupId: group })).resolves.toBe(
      history,
    );
  });
});
