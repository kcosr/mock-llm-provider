/**
 * Chunking utilities used by the `chunkBy` shorthand on `text_delta` and
 * `reasoning_delta` steps. Given a block of text and a chunking strategy,
 * return an ordered list of chunk strings whose concatenation equals the
 * original text exactly. The executor then emits one SSE delta per chunk
 * with an optional wait between chunks.
 */

export type ChunkStrategy = "word" | "char";

/** Split a text block into chunks according to `chunkBy`. */
export function chunkText(text: string, strategy: ChunkStrategy): string[] {
  if (text.length === 0) return [];
  switch (strategy) {
    case "word":
      return chunkByWord(text);
    case "char":
      return chunkByChar(text);
  }
}

/**
 * Word chunking: each chunk is a run of whitespace followed by a run of
 * non-whitespace characters. Leading whitespace attaches to the following
 * word, mimicking how real LLMs stream tokens (most model tokenizers emit
 * leading-space variants of word tokens). Concatenating all chunks
 * reproduces the original text exactly.
 *
 * Examples:
 *   "Hello world"        -> ["Hello", " world"]
 *   "  leading space"    -> ["  leading", " space"]
 *   "trailing ws   "     -> ["trailing", " ws", "   "]
 *   "line1\nline2"       -> ["line1", "\nline2"]
 */
function chunkByWord(text: string): string[] {
  const chunks: string[] = [];
  // Match either (leading-ws + word) pairs OR trailing whitespace at EOF.
  // \S+ matches a non-empty run of non-whitespace; \s* captures any
  // preceding whitespace so the concatenation is lossless.
  const re = /\s*\S+|\s+$/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    chunks.push(match[0]);
  }
  return chunks.length > 0 ? chunks : [text];
}

/**
 * Character chunking: one chunk per user-perceived character (grapheme
 * cluster), using `Intl.Segmenter` so composite glyphs stay together as a
 * single chunk. This matters because a naive code-point split would send
 * half-formed glyphs across SSE delta boundaries — e.g. a ZWJ family emoji
 * 👨‍👩‍👧 would arrive as five deltas (man, ZWJ, woman, ZWJ, girl), the US
 * flag 🇺🇸 as two regional-indicator halves, and a decomposed `é` as a bare
 * `e` followed by a lone combining acute. A client that re-renders on each
 * delta would visibly flash those intermediate forms. Segmenter collapses
 * each of those into one chunk.
 *
 * `Intl.Segmenter` is available unconditionally on Node ≥ 16; this project
 * requires Node ≥ 20 (see package.json engines), so no polyfill is needed.
 */
function chunkByChar(text: string): string[] {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const chunks: string[] = [];
  for (const { segment } of segmenter.segment(text)) {
    chunks.push(segment);
  }
  return chunks;
}
