/**
 * The answer text of a streamed Ask, read out of the model's JSON as it
 * arrives (`ASK_OUTPUT_SCHEMA`: `{ answer, cited, suggestions }`).
 *
 * The model's raw output is JSON and never leaves the server. This decoder
 * scans it chunk by chunk and hands on ONLY the decoded characters of the
 * top-level `answer` string: not its quotes or escapes, not `cited`, not
 * `suggestions`, not a string nested anywhere else. With structured outputs
 * the API keeps the schema's property order for required properties, so
 * `answer` comes first and its text streams from the first token; if a model
 * ever put it later, the text would simply start later. A trailing high
 * surrogate is held back until its pair arrives, so no chunk ends half a
 * character.
 *
 * It decides nothing: the service parses the complete output as before, and
 * the final event carries that parse.
 */
export function createAnswerDecoder(emit: (text: string) => void): (chunk: string) => void {
  let depth = 0;
  let inString = false;
  let escape = false;
  let unicode: string | null = null; // the hex digits of a \u escape read so far
  let expectKey = false; // at depth 1, the next string is a key
  let key: string | null = null; // the key being read, at depth 1
  let lastKey: string | null = null;
  let valueNext = false; // at depth 1, after a colon
  let capturing = false; // inside the top-level answer string
  let finished = false;
  let held = ""; // a high surrogate waiting for its pair

  const decoded = (ch: string, out: string[]) => {
    if (key !== null) key += ch;
    else if (capturing) out.push(ch);
  };

  return (chunk: string) => {
    if (finished) return;
    const out: string[] = [];
    for (const ch of chunk) {
      if (inString) {
        if (unicode !== null) {
          unicode += ch;
          if (unicode.length === 4) {
            decoded(String.fromCharCode(parseInt(unicode, 16)), out);
            unicode = null;
          }
        } else if (escape) {
          escape = false;
          if (ch === "u") unicode = "";
          else decoded(ESCAPES[ch] ?? ch, out);
        } else if (ch === "\\") {
          escape = true;
        } else if (ch === '"') {
          inString = false;
          if (key !== null) {
            lastKey = key;
            key = null;
          } else if (capturing) {
            capturing = false;
            finished = true;
            break;
          }
        } else {
          decoded(ch, out);
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        if (depth === 1 && expectKey) {
          key = "";
          expectKey = false;
        } else if (depth === 1 && valueNext) {
          capturing = lastKey === "answer";
          valueNext = false;
        }
      } else if (ch === "{" || ch === "[") {
        depth++;
        if (depth === 1) expectKey = ch === "{";
        valueNext = false;
      } else if (ch === "}" || ch === "]") {
        depth--;
      } else if (ch === ":" && depth === 1) {
        valueNext = true;
      } else if (ch === "," && depth === 1) {
        expectKey = true;
        valueNext = false;
      } else if (depth === 1 && valueNext && !/\s/.test(ch)) {
        valueNext = false; // a number, true/false/null: not the answer
      }
    }
    let text = held + out.join("");
    held = "";
    const last = text.charCodeAt(text.length - 1);
    if (!finished && last >= 0xd800 && last <= 0xdbff) {
      held = text.slice(-1);
      text = text.slice(0, -1);
    }
    if (text) emit(text);
  };
}

const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
