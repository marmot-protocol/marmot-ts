import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectUrls, objectUrlsSupported } from "../object-urls.js";

const G = "aa".repeat(32);
const H = "bb".repeat(32);

afterEach(() => vi.restoreAllMocks());

describe("ObjectUrls", () => {
  it("counts handles, pins the body and revokes with the last release", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:1");
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const urls = new ObjectUrls();
    const unpin = vi.fn();
    const pin = vi.fn(() => unpin);
    const blob = vi.fn(async () => new Blob(["x"]));
    const [one, two] = await Promise.all([
      urls.acquire(G, H, blob, pin),
      urls.acquire(G, H, blob, pin),
    ]);
    expect(one!.url).toBe("blob:1");
    expect(two!.url).toBe("blob:1");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(pin).toHaveBeenCalledTimes(1);
    one!.release();
    expect(revoke).not.toHaveBeenCalled();
    two!.release();
    expect(revoke).toHaveBeenCalledWith("blob:1");
    expect(unpin).toHaveBeenCalledTimes(1);
    expect(urls.size).toBe(0);
  });

  it("returns undefined for a missing body and revokes by group", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:2");
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const urls = new ObjectUrls();
    expect(await urls.acquire(G, H, async () => undefined)).toBeUndefined();
    const handle = await urls.acquire(G, H, async () => new Blob(["x"]));
    urls.revokeAll("cc".repeat(32));
    expect(revoke).not.toHaveBeenCalled();
    urls.revokeAll(G);
    expect(revoke).toHaveBeenCalledTimes(1);
    handle!.release();
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("reports and refuses runtimes without object URLs", async () => {
    const original = URL.createObjectURL;
    (URL as { createObjectURL?: unknown }).createObjectURL = undefined;
    try {
      expect(objectUrlsSupported()).toBe(false);
      await expect(
        new ObjectUrls().acquire(G, H, async () => new Blob(["x"])),
      ).rejects.toThrow(/not supported/);
    } finally {
      URL.createObjectURL = original;
    }
    expect(objectUrlsSupported()).toBe(true);
  });
});
