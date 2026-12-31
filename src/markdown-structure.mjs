import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkDirective from "remark-directive";

const dollar = "$".charCodeAt(0);
const backslash = "\\".charCodeAt(0);
// Micromark represents tabs and line endings with negative codes.
const whitespace = (code) => code < 0 || /\s/u.test(String.fromCharCode(code));

// Apply Pandoc's tex_math_dollars boundaries during tokenization so a failed
// match leaves Markdown (including links between prices) available to parse.
const singleDollarMath = {
  previous(code) {
    // Leave runs of two or more dollars to remark-math.
    return code !== dollar || this.events.at(-1)[1].type === "characterEscape";
  },
  tokenize(effects, ok, nok) {
    let escaped = false;
    const context = this;
    return open;

    function delimiter() {
      effects.enter("mathTextSequence");
      effects.consume(dollar);
      effects.exit("mathTextSequence");
    }

    function open() {
      effects.enter("mathText");
      delimiter();
      return first;
    }

    function first(code) {
      if (code === null || code === dollar || whitespace(code))
        return nok(code);
      effects.enter("mathTextData");
      return content(code);
    }

    function content(code) {
      if (code === null) return nok(code);
      if (code === dollar && !escaped) {
        if (whitespace(context.previous)) return nok(code);
        effects.exit("mathTextData");
        delimiter();
        effects.exit("mathText");
        return after;
      }
      escaped = code === backslash && !escaped;
      effects.consume(code);
      return content;
    }

    function after(code) {
      // A dollar followed by a digit can start the next price, as in $5–$10.
      if (code === dollar || /\p{Nd}/u.test(String.fromCharCode(code)))
        return nok(code);
      return ok(code);
    }
  },
};

function remarkSingleDollarMath() {
  this.data("micromarkExtensions").push({
    text: { [dollar]: singleDollarMath },
  });
}

export const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkSingleDollarMath)
  .use(remarkDirective);
export function nodeText(node) {
  if (node.type === "image") return node.alt || "";
  if (typeof node.value === "string") return node.value;
  return (node.children || [])
    .map(nodeText)
    .join(
      ["root", "list", "table", "tableRow"].includes(node.type) ? "\n" : "",
    );
}
export function headingIds() {
  return (tree) => {
    const seen = new Map();
    const used = new Set();
    for (const node of tree.children) {
      if (node.type !== "heading") continue;
      const base =
        "section-" +
        (nodeText(node)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]/gu, "")
          .trim()
          .replace(/\s+/g, "-") || "heading");
      let count = seen.get(base) || 0;
      let id = base + (count ? `-${count}` : "");
      while (used.has(id)) id = `${base}-${++count}`;
      seen.set(base, count + 1);
      used.add(id);
      node.data = {
        ...node.data,
        hProperties: {
          ...node.data?.hProperties,
          id,
        },
      };
    }
  };
}
export function sections(body) {
  const tree = markdownParser.parse(body);
  headingIds()(tree);
  const result = [
    { heading: "Overview", anchor: "", body: "", states: new Set() },
  ];
  const headings = [];
  for (const node of tree.children) {
    if (node.type === "heading") {
      headings.length = node.depth - 1;
      headings[node.depth - 1] = nodeText(node);
      result.push({
        heading: headings.filter(Boolean).join(" › "),
        anchor: node.data.hProperties.id,
        body: "",
        states: new Set(),
      });
    } else {
      const section = result.at(-1);
      section.body +=
        nodeText(node).replace(
          /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,
          (_, id, label) => label || id,
        ) + "\n";
      function tasks(n) {
        if (n.type === "listItem") {
          if (n.checked === true) section.states.add("done");
          else if (n.checked === false) section.states.add("pending");
          else if (
            /^\[w\](?:\s|$)/.test(nodeText(n)) &&
            body
              .slice(n.children?.[0]?.children?.[0]?.position?.start.offset)
              .startsWith("[w]")
          )
            section.states.add("wip");
        }
        n.children?.forEach(tasks);
      }
      tasks(node);
    }
  }
  return result.map((s) => ({ ...s, states: [...s.states] }));
}
