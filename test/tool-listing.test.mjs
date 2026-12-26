import assert from "node:assert/strict";
import test from "node:test";
import { createWikiTools } from "../public/wiki-tools.js";

// Pi's code mode shows a server's signatures only while they fit 6,000
// characters. Past that it lists bare tool names, and agents then guess
// arguments: wiki_search({ query }) instead of { q }. Stay below its limit, with
// room for a server name longer than "wiki".
const MAX_LISTING_CHARS = 5800;
// Pi 1.11.0 shows only the first sentence above this limit, even for a top hit.
const MAX_SEARCH_DESCRIPTION_CHARS = 600;

// Pi writes this around every tool; only the names, first sentences and
// arguments are ours to shorten.
const RESULT =
  'Promise<{ content: { type: "text" | "image" | "audio" | "resource_link" | "resource"; text?: string; data?: string; mimeType?: string }[]; structuredContent?: unknown; isError?: boolean }>';

function type(schema) {
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  if (schema.type === "integer") return "number";
  if (schema.type === "array") {
    const item = type(schema.items);
    return schema.items.enum ? `(${item})[]` : `${item}[]`;
  }
  if (schema.type !== "object") return schema.type;
  const fields = Object.entries(schema.properties).map(([name, property]) => {
    const optional = schema.required?.includes(name) ? "" : "?";
    let note = (property.description ?? "").replace(/\.$/, "");
    if (note.length > 120) note = `${note.slice(0, 119).trimEnd()}…`;
    return `${name}${optional}: ${type(property)}${note && ` /* ${note} */`}`;
  });
  return fields.length ? `{ ${fields.join("; ")} }` : "{}";
}

/** The listing Pi's `api("mcp__wiki")` returns when it fits. */
function listing(tools) {
  return [
    '// mcp__wiki (instructions: describeNamespace("mcp__wiki"))',
    ...tools.flatMap(({ name, description, inputSchema }) => {
      const first = /^(?:[^.\n]|\.(?=\S))*\.?/.exec(description)[0];
      return [
        `// ${first}${first.length < description.length ? " …" : ""}`,
        `tools.mcp__wiki__${name.replaceAll(".", "_")}(args: ${type(inputSchema)}): ${RESULT};`,
      ];
    }),
  ].join("\n");
}

for (const [label, writable, config] of [
  ["external evidence", true, { externalEvidence: true }],
  ["external evidence, read-only", false, { externalEvidence: true }],
  ["imported archives, read-only", false, { externalEvidence: false }],
  ["no conversations", true, { evidenceAccess: false }],
  // Imported archives with write access expose 16 tools and still exceed the
  // limit. Shorter wording cannot fix that; it needs fewer tools.
])
  test(`Tool listing shows signatures: ${label}`, () => {
    const text = listing(
      createWikiTools(() => Promise.resolve(), writable, config),
    );
    assert.match(text, /wiki_search\(args: \{ q: string;/);
    assert.ok(
      text.length <= MAX_LISTING_CHARS,
      `The tool listing is ${text.length} characters, over ${MAX_LISTING_CHARS}. Shorten first sentences or parameter descriptions; later sentences are not counted.`,
    );
  });

test("Top tool search hits can show full descriptions", () => {
  for (const externalEvidence of [false, true]) {
    const tools = createWikiTools(() => Promise.resolve(), true, {
      externalEvidence,
    });
    for (const { name, description } of tools) {
      const chars = description.trim().length;
      assert.ok(
        chars <= MAX_SEARCH_DESCRIPTION_CHARS,
        `${name} description is ${chars} characters, over Pi's ${MAX_SEARCH_DESCRIPTION_CHARS}-character search limit.`,
      );
    }
  }
});
