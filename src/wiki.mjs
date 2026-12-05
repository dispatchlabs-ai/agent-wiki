import { markdownParser } from "./markdown-structure.mjs";
export function references(body) {
  const tree = markdownParser.parse(body);
  wikiLinks()(tree);
  const definitions = new Map();
  function collect(n) {
    if (n.type === "definition" && !definitions.has(n.identifier))
      definitions.set(n.identifier, n.url);
    n.children?.forEach(collect);
  }
  collect(tree);
  const out = new Set();
  function walk(n) {
    const url =
      n.type === "link"
        ? n.url
        : n.type === "linkReference"
          ? definitions.get(n.identifier)
          : null;
    const article = url?.match(/^\/wiki\/([^/?#]+)(?:[/?#]|$)/);
    if (article) out.add(article[1]);
    n.children?.forEach(walk);
  }
  walk(tree);
  return [...out];
}
export function wikiLinks() {
  return (tree) => {
    function walk(n) {
      if (!n.children || ["link", "code", "inlineCode"].includes(n.type))
        return;
      n.children = n.children.flatMap((c) => {
        if (c.type !== "text") {
          walk(c);
          return [c];
        }
        const chunks = [];
        let end = 0;
        for (const m of c.value.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)) {
          const target = m[1];
          const split = target.search(/[?#]/);
          const id = (split === -1 ? target : target.slice(0, split)).replace(
            /\/+$/,
            "",
          );
          const suffix = split === -1 ? "" : target.slice(split);
          chunks.push(
            { type: "text", value: c.value.slice(end, m.index) },
            {
              type: "link",
              url: `/wiki/${id}/${suffix}`,
              children: [
                { type: "text", value: m[2] || id.replaceAll("-", " ") },
              ],
            },
          );
          end = m.index + m[0].length;
        }
        chunks.push({ type: "text", value: c.value.slice(end) });
        return chunks;
      });
    }
    walk(tree);
  };
}
