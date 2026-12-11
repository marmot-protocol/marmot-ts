import { describe, expect, it, vi } from "vitest";
import { mediaClients } from "../../__tests__/helpers/media-clients.js";
import { Proposals } from "../group/index.js";
import type { GroupImageProfile } from "../group/group-image-service.js";

const IMAGE_ENDPOINT = "https://images.example";

/** A Blossom image server for group images, holding blobs by hash. */
function imageServer() {
  const blobs = new Map<string, Uint8Array>();
  let gets = 0;
  const profile: GroupImageProfile = {
    endpoints: [IMAGE_ENDPOINT],
    transport: async (request) => {
      if (request.method === "PUT") {
        const hash = request.headers["X-SHA-256"]!;
        blobs.set(hash, request.body!.slice());
        const body = new TextEncoder().encode(
          JSON.stringify({
            url: `${IMAGE_ENDPOINT}/${hash}`,
            sha256: hash,
            size: request.body!.length,
            type: "application/octet-stream",
            uploaded: 1,
          }),
        );
        return { status: 200, body };
      }
      gets++;
      const blob = blobs.get(new URL(request.url).pathname.slice(1));
      return blob
        ? { status: 200, body: blob.slice() }
        : { status: 404, body: new Uint8Array() };
    },
  };
  return { profile, gets: () => gets };
}

describe("media in removed and disbanded groups", () => {
  it("lists and downloads stored attachments after removal", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const since = f.network.events.length;
    await f.a.groups.commit(f.groupA.id, {
      extraProposals: [Proposals.proposeRemoveUser(f.accountB.pubkey)],
    });
    const results = await f.deliverToB(since);
    expect(results.map((r) => r.kind)).toContain("removed");
    expect(f.groupB.status).toBe("removed");

    const items = await f.b.media.list(f.groupB.id);
    expect(items).toEqual([
      expect.objectContaining({ messageId: sent.messageId, outcome: "ok" }),
    ]);
    const result = await f.b.media.download(f.groupB.id, sent.messageId, 0);
    expect(new TextDecoder().decode(result.data)).toBe("picture");
    expect(result.source).toBe("network");
    // Cache reads work too.
    expect((await f.b.media.get(f.groupB.id, sent.messageId))?.data).toEqual(
      result.data,
    );
    // Sending still requires an open group.
    await expect(
      f.b.media.send(f.groupB.id, [
        { data: new Uint8Array([1]), filename: "x", type: "text/plain" },
      ]),
    ).rejects.toThrow(/removed/i);
  });

  it("lists and downloads stored attachments after a disband", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const since = f.network.events.length;
    expect((await f.groupA.disband()).kind).toBe("acknowledged");
    await f.deliverToB(since);
    await vi.waitFor(() => expect(f.groupB.status).toBe("disbanded"), {
      timeout: 3000,
    });

    const items = await f.b.media.list(f.groupB.id);
    expect(items.map((item) => item.outcome)).toEqual(["ok"]);
    const result = await f.b.media.download(f.groupB.id, sent.messageId, 0);
    expect(new TextDecoder().decode(result.data)).toBe("picture");
    expect(await f.b.media.has(f.groupB.id, sent.messageId)).toBe(true);
  });

  it.each(["removed", "disbanded"] as const)(
    "reads the current group image after the group is %s",
    async (status) => {
      const f = await mediaClients();
      const server = imageServer();
      const image = Uint8Array.of(137, 80, 78, 71, 1, 2, 3);
      let since = f.network.events.length;
      expect(
        await f.a.groups.replaceGroupImage(
          f.groupA.id,
          image,
          "image/png",
          server.profile,
        ),
      ).toMatchObject({ kind: "published" });
      await f.deliverToB(since);
      expect(await f.groupB.image.read(server.profile)).toMatchObject({
        kind: "available",
        bytes: image,
      });
      expect(server.gets()).toBe(1);

      since = f.network.events.length;
      if (status === "removed")
        await f.a.groups.commit(f.groupA.id, {
          extraProposals: [Proposals.proposeRemoveUser(f.accountB.pubkey)],
        });
      else expect((await f.groupA.disband()).kind).toBe("acknowledged");
      await f.deliverToB(since);
      await vi.waitFor(() => expect(f.groupB.status).toBe(status), {
        timeout: 3000,
      });

      // Served from the cache, like stored attachments.
      expect(await f.groupB.image.read(server.profile)).toMatchObject({
        kind: "available",
        bytes: image,
      });
      expect(server.gets()).toBe(1);
      // Image mutations still need an open group.
      if (status === "disbanded")
        expect(
          await f.a.groups
            .replaceGroupImage(f.groupA.id, image, "image/png", server.profile)
            .catch((error: unknown) => ({ kind: "threw", error })),
        ).not.toMatchObject({ kind: "published" });
      // Unloading still closes it.
      f.groupB.dispose();
      expect(await f.groupB.image.read(server.profile)).toEqual({
        kind: "unavailable",
        reason: "closed",
      });
    },
  );
});
