import { expect, it } from "vitest";
import { decodeBase64Content, encodeBase64Content } from "../encoding.js";

it("treats hex-looking event content as base64", () => {
  const bytes = Uint8Array.of(117, 230, 157, 109, 231, 159);
  expect(decodeBase64Content("deadbeef")).toEqual(bytes);
  expect(encodeBase64Content(bytes)).toBe("deadbeef");
});

it("rejects malformed base64", () => {
  expect(() => decodeBase64Content("!!!")).toThrow(
    "Failed to decode base64 content",
  );
});
