import { describe, expect, it } from "vitest";

import { chunkText } from "../../src/runtime/chunker";

describe("chunkText — word mode", () => {
  it("splits a simple sentence with leading-space tokens", () => {
    expect(chunkText("Hello world", "word")).toEqual(["Hello", " world"]);
  });

  it("reconstructs the original text losslessly", () => {
    const cases = [
      "Hello world",
      "  leading whitespace",
      "trailing whitespace   ",
      "multiple   spaces between",
      "line one\nline two",
      "mixed\tseparators\r\nhere",
      "one",
      "",
    ];
    for (const input of cases) {
      const chunks = chunkText(input, "word");
      expect(chunks.join(""), `"${input}"`).toBe(input);
    }
  });

  it("keeps leading whitespace attached to the following word", () => {
    expect(chunkText("  hello there", "word")).toEqual(["  hello", " there"]);
  });

  it("captures trailing whitespace as a final chunk", () => {
    expect(chunkText("trailing ws   ", "word")).toEqual(["trailing", " ws", "   "]);
  });

  it("handles newlines and paragraph breaks as whitespace runs", () => {
    expect(chunkText("line1\n\nline2", "word")).toEqual(["line1", "\n\nline2"]);
  });

  it("returns a single chunk for one-word input", () => {
    expect(chunkText("hello", "word")).toEqual(["hello"]);
  });

  it("returns a single-element array for whitespace-only input so concatenation still round-trips", () => {
    // Whitespace-only strings don't match the `\s*\S+` alternate, so the
    // fallback emits the whole string as one chunk. The guarantee we care
    // about is lossless concatenation.
    const chunks = chunkText("   ", "word");
    expect(chunks.join("")).toBe("   ");
  });

  it("returns an empty array for an empty string", () => {
    expect(chunkText("", "word")).toEqual([]);
  });
});

describe("chunkText — char mode", () => {
  it("splits basic ASCII into one chunk per character", () => {
    expect(chunkText("abc", "char")).toEqual(["a", "b", "c"]);
  });

  it("reconstructs the original text losslessly", () => {
    const cases = ["abc", "hello world", "with\nnewlines", "", "   "];
    for (const input of cases) {
      const chunks = chunkText(input, "char");
      expect(chunks.join(""), `"${input}"`).toBe(input);
    }
  });

  it("keeps a single astral-plane emoji intact as one chunk", () => {
    // 👋 is U+1F44B (astral plane, two UTF-16 code units). It must stay
    // together — otherwise a client buffering deltas would see half a
    // surrogate pair and render the Unicode replacement character.
    const chunks = chunkText("hi 👋 world", "char");
    expect(chunks.join("")).toBe("hi 👋 world");
    expect(chunks).toContain("👋");
  });

  // The cases below are what motivated the switch from `Array.from` (code
  // points) to `Intl.Segmenter` (grapheme clusters). Under the old
  // implementation each of these emitted 2–5 separate chunks, so a client
  // that re-rendered on every SSE delta would visibly flash the
  // intermediate half-formed glyphs before snapping to the final form. The
  // scenarios/emoji-char-stream.yaml fixture exercises the same set
  // end-to-end against a running server.

  it("keeps a ZWJ family emoji as a single chunk", () => {
    // 👨‍👩‍👧 = man + ZWJ + woman + ZWJ + girl (5 code points, 1 grapheme).
    expect(chunkText("👨‍👩‍👧", "char")).toEqual(["👨‍👩‍👧"]);
  });

  it("keeps a regional-indicator flag as a single chunk", () => {
    // 🇺🇸 = U+1F1FA + U+1F1F8 (2 code points, 1 grapheme). The old behavior
    // split this into 🇺 and 🇸, which most platforms render as boxed
    // letters U and S until the second half arrives.
    expect(chunkText("🇺🇸", "char")).toEqual(["🇺🇸"]);
  });

  it("keeps a skin-tone modifier attached to its base emoji", () => {
    // 👋🏽 = waving hand + U+1F3FD medium skin tone. The old behavior
    // emitted the base wave first and the lone modifier second.
    expect(chunkText("👋🏽", "char")).toEqual(["👋🏽"]);
  });

  it("keeps a keycap sequence as a single chunk", () => {
    // 1️⃣ = "1" + VS16 (U+FE0F) + combining enclosing keycap (U+20E3).
    expect(chunkText("1️⃣", "char")).toEqual(["1️⃣"]);
  });

  it("keeps a decomposed combining-mark letter as a single chunk", () => {
    // "e" + U+0301 combining acute should chunk as one grapheme, matching
    // the precomposed U+00E9 form. Written with an explicit escape so
    // editor-side NFC normalization can't silently rewrite it.
    expect(chunkText("e\u0301", "char")).toEqual(["e\u0301"]);
  });

  it("segments prose with inline composite glyphs by grapheme", () => {
    // Ensures boundaries between ASCII and composite clusters are handled
    // correctly in a realistic sentence — no grapheme should be split, and
    // no ASCII character should accidentally merge with its neighbor.
    const chunks = chunkText("hi 👨‍👩‍👧!", "char");
    expect(chunks).toEqual(["h", "i", " ", "👨‍👩‍👧", "!"]);
  });

  it("returns an empty array for an empty string", () => {
    expect(chunkText("", "char")).toEqual([]);
  });
});
