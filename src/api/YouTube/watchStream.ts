const QUOTE = 34;
const BACKSLASH = 92;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

export interface JsonObjectRewriter {
  push(chunk: Uint8Array): Uint8Array[];
  flush(): Uint8Array[];
}

function joinChunks(chunks: Uint8Array[]): Uint8Array {
  const [first] = chunks;
  if (first && chunks.length === 1) return first;
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

function endsInEscape(chunk: Uint8Array, start: number, end: number): boolean {
  let index = end;
  while (index > start && chunk[index - 1] === BACKSLASH) index -= 1;
  return (end - index) % 2 === 1;
}

// YouTube streams get_watch as a JSON array and starts the player from the first object, so each
// top-level object is rewritten and released as soon as it closes. All other bytes pass through.
export function createJsonObjectRewriter(
  rewrite: (text: string) => string | undefined,
): JsonObjectRewriter {
  let pending: Uint8Array[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;

  const closeObject = (): Uint8Array => {
    const original = joinChunks(pending);
    pending = [];
    const text = rewrite(new TextDecoder().decode(original));
    return text === undefined ? original : new TextEncoder().encode(text);
  };

  return {
    push(chunk) {
      const output: Uint8Array[] = [];
      let start = 0;

      for (let index = 0; index < chunk.length; index += 1) {
        const byte = chunk[index];
        if (inString) {
          if (escaped) {
            escaped = false;
            continue;
          }
          const quote = chunk.indexOf(QUOTE, index);
          if (quote < 0) {
            escaped = endsInEscape(chunk, index, chunk.length);
            break;
          }
          inString = endsInEscape(chunk, index, quote);
          index = quote;
        } else if (byte === QUOTE) {
          inString = depth > 0;
        } else if (byte === OPEN_BRACE) {
          if (depth === 0 && index > start) {
            output.push(chunk.subarray(start, index));
            start = index;
          }
          depth += 1;
        } else if (byte === CLOSE_BRACE && depth > 0) {
          depth -= 1;
          if (depth === 0) {
            pending.push(chunk.subarray(start, index + 1));
            output.push(closeObject());
            start = index + 1;
          }
        }
      }

      if (start < chunk.length) (depth > 0 ? pending : output).push(chunk.subarray(start));
      return output;
    },
    flush() {
      const rest = pending;
      pending = [];
      return rest;
    },
  };
}
