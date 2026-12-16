import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Writer } from "../src/writer.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { repairArticleLinks } from "../src/article-edits.mjs";
import { connectAgent } from "../src/agent-client.mjs";
import { AgentStore } from "../src/agent-store.mjs";
import { ControlStore } from "../src/control-store.mjs";
import { saveGitEdits } from "../src/editor.mjs";
import { GitWiki, git, markdown } from "../src/git-wiki.mjs";
import { renderMarkdown } from "../src/render.mjs";
import { createWiki } from "../src/server.mjs";
import { WikiSearch } from "../src/wiki-search.mjs";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function seedRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-core-test-"));
  const repo = path.join(dir, "content");
  fs.mkdirSync(path.join(repo, "wiki"), { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Core Test"]);
  git(repo, ["config", "user.email", "core@example.invalid"]);
  fs.writeFileSync(
    path.join(repo, "wiki", "guide.md"),
    markdown(
      {
        title: "Deployment Guide",
        description: "How we deploy services",
        topic: "Engineering",
        questions: ["Should we automate canary rollbacks?"],
        aliases: ["Deploy Runbook"],
      },
      "## Architecture\nApple cluster layout.\n\n## Operations\nBanana deployment checklist.\n\nSee [[notes#section-details|Details]].\n",
    ),
  );
  fs.writeFileSync(
    path.join(repo, "wiki", "notes.md"),
    markdown(
      {
        title: "Notes",
        description: "Supporting notes",
        topic: "Engineering",
      },
      "## Details\nSupporting details for the guide.\n",
    ),
  );
  fs.writeFileSync(
    path.join(repo, "wiki", "orphan.md"),
    markdown(
      {
        title: "Orphan Page",
        description: "Unlinked document",
        topic: "HR",
      },
      "Standalone policy document.\n",
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "Seed test wiki"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo };
}

test("Wikilinks with #section anchors render valid /wiki/id/#section URLs", async () => {
  const html = await renderMarkdown(
    "See [[agent-wiki-decisions#section-foo|Decision]] and [[guide#section-ops]].",
  );
  assert.match(
    html,
    /<a href="\/wiki\/agent-wiki-decisions\/#section-foo">Decision<\/a>/,
  );
  assert.match(html, /<a href="\/wiki\/guide\/#section-ops">guide<\/a>/);
});

test("Search supports cross-section queries, Porter stemming, and OR fallback", (t) => {
  const { repo } = seedRepo(t);
  const wiki = new GitWiki(repo);
  const idx = new WikiSearch(":memory:");
  try {
    idx.sync(wiki);
    idx.pin(wiki.head);

    // Cross-section query matches guide (Apple is in section 1, Banana in section 2).
    const cross = idx.search("apple banana");
    assert.equal(cross.total, 1);
    assert.equal(cross.articles[0].id, "guide");

    // Porter stemming matches "deployments" against "deploy" / "deployment".
    const stem = idx.search("deployments");
    assert.ok(stem.articles.some((a) => a.id === "guide"));

    // Natural-language query with non-matching filler words falls back gracefully.
    const nl = idx.search("how do we configure apple cluster layout");
    assert.ok(nl.total >= 1);
    assert.equal(nl.relaxed, true);
    assert.equal(nl.articles[0].id, "guide");
  } finally {
    idx.close();
  }
});

test("Link repair retargets destination without corrupting link labels or titles", () => {
  const body =
    'See [/wiki/old/](/wiki/old/ "about /wiki/old/") and [[old#sec|Old]].\n';
  const repaired = repairArticleLinks(body, new Map([["old", "replacement"]]));
  assert.equal(
    repaired,
    'See [/wiki/old/](/wiki/replacement/ "about /wiki/old/") and [[replacement|Old]].\n',
  );
});

test("Incremental git log refresh preserves revision history and handles broken external files resiliently", (t) => {
  const { repo } = seedRepo(t);
  const wiki = new GitWiki(repo);
  assert.equal(wiki.current("guide").number, 1);
  assert.equal(wiki.warnings.length, 0);

  // Two saves advance incrementally.
  const first = saveGitEdits(repo, {
    operation_id: "op-inc-1",
    updates: [
      {
        id: "notes",
        expected_revision_id: wiki.current("notes").revision_id,
        title: "Notes",
        description: "Supporting notes",
        topic: "Engineering",
        body: "## Details\nUpdated details v2.\n",
        summary: "Update notes v2",
      },
    ],
  });
  assert.equal(wiki.refresh(), true);
  assert.equal(wiki.current("notes").number, 2);

  saveGitEdits(repo, {
    operation_id: "op-inc-2",
    updates: [
      {
        id: "notes",
        expected_revision_id: first.articles[0].revision_id,
        title: "Notes",
        description: "Supporting notes",
        topic: "Engineering",
        body: "## Details\nUpdated details v3.\n",
        summary: "Update notes v3",
      },
    ],
  });
  assert.equal(wiki.refresh(), true);
  assert.equal(wiki.current("notes").number, 3);
  assert.equal(
    wiki.revision("notes", 1).body.includes("Supporting details"),
    true,
  );

  // An external broken file in Git produces a warning rather than crashing the wiki.
  fs.writeFileSync(
    path.join(repo, "wiki", "broken.md"),
    markdown(
      { title: "Broken", description: "Has dead link", topic: "Engineering" },
      "Points to [[does-not-exist]].\n",
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "External commit with broken link"]);
  assert.equal(wiki.refresh(), true);
  assert.ok(
    wiki.warnings.some(
      (w) => w.kind === "broken-link" && w.article === "broken",
    ),
  );
  assert.equal(wiki.current("guide").title, "Deployment Guide");
});

test("HTTP & MCP: catalog/topics/questions, resources/read for >1MB payloads, branding, media upload, static ETag, history names", async (t) => {
  const { dir, repo } = seedRepo(t);
  // Add a >1 MiB article so MCP returns a resource_link readable via resources/read.
  const bigBody = "Oversized knowledge content. ".repeat(48000) + "\n";
  fs.writeFileSync(
    path.join(repo, "wiki", "large.md"),
    markdown(
      { title: "Large Doc", description: "Big article", topic: "Engineering" },
      bigBody,
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "Add large article"]);

  const control = new ControlStore(path.join(dir, "control.sqlite3"));
  const mgrId = control.bootstrap({
    issuer: "https://idp.example",
    subject: "mgr",
    name: "Chris Manager",
  });
  const agents = new AgentStore(control);
  const mediaRoot = path.join(dir, "media");

  const probe = createWiki({ repo, control, origin: "http://127.0.0.1:0" });
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  const origin = `http://127.0.0.1:${port}`;
  await new Promise((resolve) => probe.close(resolve));

  const server = createWiki({
    repo,
    control,
    origin,
    write: true,
    articleMediaRoot: mediaRoot,
    brandTitle: "Acme Knowledge Base",
    brandSubtitle: "Company engineering handbook",
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    control.close();
  });

  const mgrSession = control.session(mgrId);
  const authHeaders = { Cookie: `wiki_session=${mgrSession.token}` };

  // Custom branding + static asset ETag / 304.
  const homeRes = await fetch(`${origin}/`, { headers: authHeaders });
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /Acme Knowledge Base/);
  assert.match(homeHtml, /Company engineering handbook/);

  const css1 = await fetch(`${origin}/assets/style.css`);
  assert.equal(css1.status, 200);
  const etag = css1.headers.get("etag");
  assert.ok(etag);
  const css2 = await fetch(`${origin}/assets/style.css`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(css2.status, 304);

  // Article media upload + private cache header.
  const uploadRes = await fetch(`${origin}/api/article-media`, {
    method: "POST",
    headers: {
      ...authHeaders,
      Origin: origin,
      "Content-Type": "image/png",
      "X-Wiki-Write": "1",
      "X-Wiki-CSRF": mgrSession.csrf,
      "X-File-Name": encodeURIComponent("diagram.png"),
    },
    body: PNG_1X1,
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = await uploadRes.json();
  assert.match(uploaded.url, /^\/article-media\/[a-f0-9]{64}\.png$/);
  const mediaGet = await fetch(`${origin}${uploaded.url}`, {
    headers: authHeaders,
  });
  assert.equal(mediaGet.status, 200);
  assert.equal(mediaGet.headers.get("cache-control"), "private, max-age=3600");
  assert.deepEqual(Buffer.from(await mediaGet.arrayBuffer()), PNG_1X1);

  // Edit via HTTP and confirm human-readable principal name in history HTML & JSON.
  const guideCur = await (
    await fetch(`${origin}/api/articles/guide/current.json`, {
      headers: authHeaders,
    })
  ).json();
  const editRes = await fetch(`${origin}/api/articles/edits`, {
    method: "POST",
    headers: {
      ...authHeaders,
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wiki-Write": "1",
      "X-Wiki-CSRF": mgrSession.csrf,
    },
    body: JSON.stringify({
      operation_id: "op-human-name",
      updates: [
        {
          id: "guide",
          expected_revision_id: guideCur.revision_id,
          title: guideCur.title,
          description: guideCur.description,
          topic: guideCur.topic,
          body: guideCur.body + "\nAdded line.\n",
          summary: "Verify display name attribution",
        },
      ],
    }),
  });
  assert.equal(editRes.status, 200);
  const historyJson = await (
    await fetch(`${origin}/api/articles/guide/history.json`, {
      headers: authHeaders,
    })
  ).json();
  assert.equal(
    historyJson.revisions.at(-1).attribution.actor_name,
    "Chris Manager",
  );
  const historyHtml = await (
    await fetch(`${origin}/wiki/guide/history/`, { headers: authHeaders })
  ).text();
  assert.match(historyHtml, /Chris Manager/);

  // MCP: catalog, topics, questions, and resources/read on >1 MiB resource_link!
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const agentId = randomUUID();
  const keyId = randomUUID();
  agents.enrollOperator(
    {
      version: 1,
      agent: agentId,
      key: keyId,
      name: "Memory Bot",
      publicKey: { ...publicKey.export({ format: "jwk" }), alg: "RS256" },
      expiresAt: null,
      definition: {
        instructions: "Assist",
        tools: [
          "wiki_search",
          "wiki_read",
          "wiki_catalog",
          "wiki_topics",
          "wiki_questions",
        ],
      },
    },
    mgrId,
    "reader",
  );
  const keyFile = path.join(dir, "agent-key.pem");
  fs.writeFileSync(
    keyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  const { client, close } = await connectAgent({
    version: 1,
    endpoint: `${origin}/mcp`,
    agent: agentId,
    key: keyId,
    privateKeyFile: keyFile,
  });
  t.after(() => close());

  const topicsOut = JSON.parse(
    (await client.callTool({ name: "wiki_topics", arguments: {} })).content[0]
      .text,
  );
  assert.ok(topicsOut.topics.some((x) => x.topic === "Engineering"));

  const orphansOut = JSON.parse(
    (
      await client.callTool({
        name: "wiki_catalog",
        arguments: { orphans: true },
      })
    ).content[0].text,
  );
  assert.ok(orphansOut.articles.some((a) => a.id === "orphan"));
  assert.ok(!orphansOut.articles.some((a) => a.id === "notes"));

  const questionsOut = JSON.parse(
    (await client.callTool({ name: "wiki_questions", arguments: {} }))
      .content[0].text,
  );
  assert.equal(questionsOut.total, 1);
  assert.equal(questionsOut.questions[0].article_id, "guide");

  // Large read returns resource_link AND succeeds via MCP resources/read!
  const largeTool = await client.callTool({
    name: "wiki_read",
    arguments: { id: "large" },
  });
  const resourceLink = largeTool.content.find(
    (item) => item.type === "resource_link",
  );
  assert.ok(resourceLink);
  const readRes = await client.readResource({ uri: resourceLink.uri });
  assert.equal(JSON.parse(readRes.contents[0].text).body, bigBody);
});

test("Startup reuses complete projections, ignores damaged caches and follows committed changes", (t) => {
  const { repo, dir } = seedRepo(t);
  const filename = path.join(dir, "projection");
  const initial = new GitWiki(repo, filename);
  const warm = new GitWiki(repo, filename);
  assert.deepEqual(warm.catalog(), initial.catalog());
  assert.deepEqual(warm.histories, initial.histories);
  assert.deepEqual(warm.catalog().find((p) => p.id === "guide").links, [
    "notes",
  ]);
  fs.writeFileSync(filename, fs.readFileSync(filename).subarray(0, 120));
  assert.deepEqual(new GitWiki(repo, filename).catalog(), initial.catalog());
  fs.appendFileSync(path.join(repo, "wiki/notes.md"), "\nSee [[orphan]].\n");
  git(repo, ["commit", "-am", "New link"]);
  const current = new GitWiki(repo, filename);
  assert.deepEqual(current.catalog(), new GitWiki(repo).catalog());
  assert.deepEqual(current.catalog().find((p) => p.id === "notes").links, [
    "orphan",
  ]);
  assert.equal(current.current("notes").number, 2);
  assert.deepEqual(new GitWiki(repo, filename).histories, current.histories);
});

test("A seeded writer still rejects a stale first write, refreshes and deduplicates retries", async (t) => {
  const { repo } = seedRepo(t);
  const initial = new GitWiki(repo);
  const writer = new Writer(repo, {}, initial);
  t.after(() => writer.close());
  const draft = {
    operation_id: "first-write",
    updates: [
      {
        id: "notes",
        title: "Notes",
        description: "Notes",
        topic: "General",
        summary: "Writer edit",
        body: "A revision.\n",
        expected_revision_id: initial.current("notes").revision_id,
      },
    ],
  };
  fs.appendFileSync(path.join(repo, "wiki/notes.md"), "Another edit.\n");
  git(repo, ["commit", "-am", "Concurrent edit"]);
  await assert.rejects(writer.save(draft), { code: "REVISION_CONFLICT" });
  draft.updates[0].expected_revision_id = new GitWiki(repo).current(
    "notes",
  ).revision_id;
  assert.equal((await writer.save(draft)).state, "saved");
  assert.equal((await writer.save(draft)).state, "already-saved");
  assert.equal(initial.current("notes").number, 1);
  assert.equal(new GitWiki(repo).current("notes").number, 3);
});

test("Prepared integrity checks are bound to Git object bytes even when HEAD is unchanged", (t) => {
  const { repo, dir } = seedRepo(t);
  execFileSync("python3", [
    "scripts/lifecycle.py",
    "prepare-startup",
    "--root",
    dir,
    "--node",
    process.execPath,
  ]);
  const matches = () =>
    execFileSync(
      "python3",
      [
        "-B",
        "-c",
        "from scripts.lifecycle import Path,prepared_git_matches;import sys;print(prepared_git_matches(Path(sys.argv[1])))",
        dir,
      ],
      { encoding: "utf8" },
    ).trim();
  assert.equal(matches(), "True");
  const blob = git(repo, ["rev-parse", "HEAD:wiki/notes.md"]);
  const file = path.join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2));
  const bytes = fs.readFileSync(file);
  fs.chmodSync(file, 0o600);
  bytes[10] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.equal(matches(), "False");
});
