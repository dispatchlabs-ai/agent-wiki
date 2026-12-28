import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWikiTools } from "../public/wiki-tools.js";
import { EvidenceClient } from "../src/evidence-client.mjs";
import { createWiki } from "../src/server.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test("trace filters reach the archive unchanged through the tools", async (t) => {
  const seen = [];
  const archive = http.createServer((req, res) => {
    const url = new URL(req.url, "http://archive.test");
    seen.push(url);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ...(url.searchParams.get("q")
          ? {
              results: [
                {
                  id: "chat-" + "a".repeat(24),
                  title: "Session",
                  url: "/conversations/chat-1/",
                  snippet: "the lock",
                  matches: [{ url: "/conversations/chat-1/?event=e-1#e-1" }],
                },
              ],
            }
          : { items: [] }),
        total: 0,
        nextOffset: null,
        coverage: { state: "partial", failing: 1 },
      }),
    );
  });
  const upstream = await listen(archive);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-trace-filters-"));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, "wiki"));
  fs.writeFileSync(
    path.join(repo, "wiki/hello.md"),
    "---\ntitle: Hello\ndescription: Fixture\n---\nHello\n",
  );
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.org",
    "commit",
    "-qm",
    "x",
  );
  const options = { repo, evidenceUrl: upstream + "/v1/" };
  const probe = createWiki({ ...options, origin: "http://127.0.0.1:0" });
  const origin = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const wiki = createWiki({ ...options, origin });
  await new Promise((resolve) =>
    wiki.listen(Number(new URL(origin).port), "127.0.0.1", resolve),
  );
  t.after(async () => {
    await new Promise((resolve) => wiki.close(resolve));
    await new Promise((resolve) => archive.close(resolve));
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const tools = createWikiTools(
    async (route) => {
      const response = await fetch(origin + route);
      return { status: response.status, body: await response.json() };
    },
    false,
    { externalEvidence: true },
  );
  const call = (name, args) =>
    tools.find((tool) => tool.name === name).execute(args);
  const filters = {
    format: "pi-roam",
    machine: "desk",
    project: "/work/atlas",
    after: "2026-03-01T00:00:00Z",
    before: "2026-03-02T00:00:00-05:00",
  };
  for (const [name, args] of [
    ["wiki.traceSearch", { ...filters, q: "lock", kind: "tool" }],
    ["wiki.traces", filters],
    ["wiki.traces", { ...filters, q: "lock" }],
  ]) {
    seen.length = 0;
    const found = await call(name, args);
    assert.equal(found.status, 200);
    assert.equal(found.body.coverage.failing, 1);
    for (const [key, value] of Object.entries({
      ...args,
      harness: "pi-roam",
    }))
      assert.equal(seen[0].searchParams.get(key), value, `${name} ${key}`);
  }
  // Page two must stay inside the same filtered results.
  const second = await fetch(
    `${origin}/traces/?${new URLSearchParams({ ...filters, q: "lock", kind: "tool", offset: "20" })}`,
  );
  const html = await second.text();
  assert.match(
    html,
    /href="\/conversations\/chat-1\/\?event=e-1#e-1"[^>]*>the lock/,
  );
  const previous = /href="(\/traces\/\?[^"]*)"[^>]*>[^<]*Previous/.exec(html);
  const linked = new URL(previous[1].replaceAll("&amp;", "&"), origin);
  for (const [key, value] of Object.entries({ ...filters, kind: "tool" }))
    assert.equal(linked.searchParams.get(key), value, key);
  const contract = await (await fetch(origin + "/api/openapi.json")).json();
  for (const route of ["/api/traces/search", "/api/traces/catalog.json"]) {
    const { schema } = contract.paths[route].get.parameters.find(
      ({ name }) => name === "format",
    );
    assert.match("pi-roam", new RegExp(schema.pattern));
    assert.equal(schema.enum, undefined);
  }
  // Agents get the compact view unless they ask for the full record.
  const id = "chat-" + "a".repeat(24);
  for (const [args, view] of [
    [{ id, event: "e-1", limit: 5 }, "compact"],
    [{ id, view: "full" }, "full"],
  ]) {
    seen.length = 0;
    assert.equal((await call("wiki.trace", args)).status, 200);
    assert.equal(seen[0].searchParams.get("view"), view);
  }
  assert.equal(
    (await call("wiki.trace", { id, view: "everything" })).status,
    400,
  );
  const { schema: view } = contract.paths[
    "/api/traces/{id}.json"
  ].get.parameters.find(({ name }) => name === "view");
  assert.deepEqual(view.enum, ["conversation", "compact", "full"]);
  seen.length = 0;
  for (const bad of [
    { after: "yesterday" },
    { after: "2026-02-31T00:00:00Z" },
    { after: "2026-03-02T00:00:00Z", before: "2026-03-01T00:00:00Z" },
    { format: "Bad Name" },
    { kind: "thinking" },
    { project: "x".repeat(301) },
  ]) {
    const { status } = await call("wiki.traceSearch", { q: "x", ...bad });
    assert.equal(status, 400, JSON.stringify(bad));
  }
  assert.equal(seen.length, 0);
});

test("evidence search and catalog keep accepting requests without filters", async (t) => {
  const archive = http.createServer((_, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end('{"results":[],"items":[]}');
  });
  const client = new EvidenceClient(await listen(archive));
  t.after(() => new Promise((resolve) => archive.close(resolve)));
  assert.deepEqual((await client.search("x")).results, []);
  assert.deepEqual((await client.catalog()).items, []);
});
