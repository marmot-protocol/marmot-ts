import { describe, expect, it } from "vitest";
import { safeMediaFilename } from "../media/filename.js";

const hash = "3f2a".repeat(16);
const name = (filename: string, mediaType = "image/png") =>
  safeMediaFilename({ filename, mediaType, ciphertextSha256: hash });

describe("safeMediaFilename", () => {
  it.each([
    ["photo.png", "photo.png"],
    ["../../etc/passwd", "passwd"],
    ["..\\evil.txt", "evil.txt"],
    [".npmrc", "npmrc"],
    ["a\u001b]52;c;x\u0007b.txt", "a]52;c;xb.txt"],
    ["report\u202egnp.exe", "reportgnp.exe"],
    ["zero\u200bwidth.png", "zerowidth.png"],
    ["  spaced.png  ", "spaced.png"],
    ["trailing...", "trailing"],
    ["CON", "_CON"],
    ["nul.txt", "_nul.txt"],
    ["CONIN$", "_CONIN$"],
    ["com\u00b9.txt", "_com\u00b9.txt"],
    ["report.pdf:evil", "report.pdf_evil"],
    ['a<b>c"d|e?f*.txt', "a_b_c_d_e_f_.txt"],
  ])("cleans %j to %j", (input, expected) => {
    expect(name(input)).toBe(expected);
  });

  it.each([
    ["", "image/png", "3f2a3f2a3f2a3f2a.png"],
    ["..", "image/jpeg", "3f2a3f2a3f2a3f2a.jpg"],
    ["/", "text/plain", "3f2a3f2a3f2a3f2a.txt"],
    ["\u202e", "application/x-thing+zip", "3f2a3f2a3f2a3f2a.bin"],
  ])("falls back for %j (%s)", (input, type, expected) => {
    expect(name(input, type)).toBe(expected);
  });

  it("falls back without a hash or type", () => {
    expect(safeMediaFilename({ filename: "..." })).toBe("media.bin");
  });

  it("caps UTF-8 length and keeps a short extension", () => {
    const long = name("é".repeat(300) + ".png");
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(255);
    expect(long.endsWith(".png")).toBe(true);
    const capped = safeMediaFilename(
      { filename: "a".repeat(100) },
      { maxBytes: 40 },
    );
    expect(capped).toBe("a".repeat(40));
    expect(() => safeMediaFilename({ filename: "a" }, { maxBytes: 8 })).toThrow(
      RangeError,
    );
  });
});
