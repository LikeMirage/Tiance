type ToolArguments = { arguments: string };

// A preparing item appends to the previous item's JSON. Keep just the lexical
// position so long scripts are scanned once and parallel calls stay separate.
const initial = {
  depth: 0, inTarget: false, expectingKey: false,
  key: "", quoteStart: -1, escaped: false, title: "",
};
const cursors = new WeakMap<ToolArguments, typeof initial>();

export function toolCallSummary(item: ToolArguments, previous?: ToolArguments, fragment?: string): string {
  const cached = cursors.get(item);
  if (cached) return cached.title;
  const last = previous && fragment !== undefined ? cursors.get(previous) : undefined;
  const cursor = { ...(last ?? initial) };
  const chunk = last && fragment !== undefined ? fragment : item.arguments;
  const start = item.arguments.length - chunk.length;

  for (let i = 0; !cursor.title && i < chunk.length; i++) {
    const ch = chunk[i];
    const atParameters = cursor.depth === 1 || (cursor.depth === 2 && cursor.inTarget);
    if (cursor.quoteStart >= 0) {
      if (cursor.escaped) {
        cursor.escaped = false;
      } else if (ch === "\\") {
        cursor.escaped = true;
      } else if (ch === '"') {
        if (atParameters && (cursor.expectingKey || cursor.key === "call_summary")) {
          let text: string;
          try {
            text = JSON.parse(item.arguments.slice(cursor.quoteStart, start + i + 1));
          } catch {
            break;
          }
          if (cursor.expectingKey) cursor.key = text;
          else if (text.trim()) cursor.title = text;
        }
        cursor.expectingKey = false;
        cursor.quoteStart = -1;
      }
    } else if (ch === '"') {
      cursor.quoteStart = start + i;
    } else if (ch === "{" || ch === "[") {
      if (cursor.depth === 1) cursor.inTarget = cursor.key === "arguments" && ch === "{";
      cursor.depth++;
      cursor.expectingKey = ch === "{";
      cursor.key = "";
    } else if (ch === "}" || ch === "]") {
      cursor.depth--;
      cursor.key = "";
      cursor.expectingKey = false;
    } else if (ch === ",") {
      cursor.expectingKey = true;
      cursor.key = "";
    }
  }
  cursors.set(item, cursor);
  return cursor.title;
}
