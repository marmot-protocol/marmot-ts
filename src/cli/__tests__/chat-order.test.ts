import { expect, it, vi } from "vitest";
import { type LiveSession, protocolMethods } from "../protocol-session.js";

it("includes the entire boundary second before selecting the newest chats", async () => {
  const rows = [
    { id: "a", createdAt: 2, tags: [] },
    { id: "b", createdAt: 2, tags: [["ms", "7"]] },
    { id: "c", createdAt: 2, tags: [["ms", "900"]] },
  ];
  const query = vi
    .fn()
    .mockResolvedValueOnce(rows.slice(0, 2))
    .mockResolvedValueOnce(rows);
  const methods = protocolMethods(
    async () =>
      ({
        client: {
          groups: { get: async () => ({ database: { messages: { query } } }) },
        },
      }) as unknown as LiveSession,
  );
  const result = await methods["message.list"]({ groupId: "test", limit: 2 });
  expect(result.map((m) => [m.messageId, m.createdAtMs])).toEqual([
    ["c", 2900],
    ["b", 2007],
  ]);
  expect(query).toHaveBeenLastCalledWith({ kinds: [9], since: 2, until: 2 });
});
