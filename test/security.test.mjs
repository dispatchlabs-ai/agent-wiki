import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { AgentCredential } from "../src/agent-client.mjs";
import { AgentStore, connectedApp } from "../src/agent-store.mjs";
import { ControlStore } from "../src/control-store.mjs";
import { EvidenceClient } from "../src/evidence-client.mjs";
import { git, markdown } from "../src/git-wiki.mjs";
import { Mfa } from "../src/mfa.mjs";
import { hashPassword, verifyPassword } from "../src/passwords.mjs";
import { RemoteAgents } from "../src/remote-agents.mjs";
import { createWiki } from "../src/server.mjs";

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-sec-test-"));
  const repo = path.join(dir, "content");
  fs.mkdirSync(path.join(repo, "wiki"), { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Security Test"]);
  git(repo, ["config", "user.email", "sec@example.invalid"]);
  fs.writeFileSync(
    path.join(repo, "wiki", "home.md"),
    markdown(
      { title: "Home", description: "Home article", topic: "General" },
      "Welcome to the company wiki.\n",
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "Initial article"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo };
}

function pkcePair() {
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

test("OAuth defaultAgent bounds reader to read-only and revocation cuts off tokens & refresh", () => {
  const control = new ControlStore(":memory:");
  try {
    const mgrId = control.bootstrap({
      issuer: "https://idp.example",
      subject: "mgr",
      name: "Manager",
    });
    const bob = control.enroll(
      {
        issuer: "https://idp.example",
        subject: "bob",
        name: "Bob Reader",
        email: "bob@company.example",
      },
      { reader: true },
    );
    const alice = control.enroll({
      issuer: "https://idp.example",
      subject: "alice",
      name: "Alice Editor",
      email: "alice@company.example",
    });
    control.grant(mgrId, alice.id, "editor");

    const agents = new AgentStore(control);
    const bot = agents.create(mgrId, {
      name: "Shared Editor Bot",
      definition: {
        instructions: "Help the team",
        tools: ["wiki.read", "wiki.edit", "wiki.save", "wiki.trace"],
      },
    });
    control.grant(mgrId, bot.id, "editor");

    const remote = new RemoteAgents(agents, "https://wiki.example", {
      defaultAgent: bot.id,
    });
    const client = remote.register({
      redirect_uris: ["http://127.0.0.1:9999/cb"],
      client_name: "Test MCP Client",
    });
    const { verifier, challenge } = pkcePair();

    // 1. Reader connecting to an editor default agent only receives wiki:read.
    const bobApprove = new URL(
      remote.approve(
        bob.id,
        new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: "http://127.0.0.1:9999/cb",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://wiki.example/mcp",
          scope: "wiki:read wiki:write wiki:trace",
          decision: "allow",
        }),
      ),
    );
    const bobTokens = remote.exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code: bobApprove.searchParams.get("code"),
        code_verifier: verifier,
        resource: "https://wiki.example/mcp",
      }),
    );
    assert.equal(bobTokens.scope, "wiki:read");
    assert.deepEqual(
      agents.inspectToken(
        bobTokens.access_token,
        "https://wiki.example/mcp",
        "default",
      ).permissions,
      { read: true, write: false, trace: false },
    );

    // 2. Editor gets full read/write/trace, then downgrading immediately drops write/trace.
    const aliceApprove = new URL(
      remote.approve(
        alice.id,
        new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: "http://127.0.0.1:9999/cb",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://wiki.example/mcp",
          scope: "wiki:read wiki:write wiki:trace",
          decision: "allow",
        }),
      ),
    );
    const aliceTokens = remote.exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code: aliceApprove.searchParams.get("code"),
        code_verifier: verifier,
        resource: "https://wiki.example/mcp",
      }),
    );
    assert.deepEqual(
      agents.inspectToken(
        aliceTokens.access_token,
        "https://wiki.example/mcp",
        "default",
      ).permissions,
      { read: true, write: true, trace: true },
    );
    control.grant(mgrId, alice.id, "reader");
    assert.deepEqual(
      agents.inspectToken(
        aliceTokens.access_token,
        "https://wiki.example/mcp",
        "default",
      ).permissions,
      { read: true, write: false, trace: false },
    );
    assert.throws(() =>
      remote.exchange(
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: client.client_id,
          refresh_token: aliceTokens.refresh_token,
          resource: "https://wiki.example/mcp",
        }),
      ),
    );

    // 3. Revoking Bob's wiki role immediately blocks his access token, refresh token, and choices.
    control.grant(mgrId, bob.id, null);
    assert.deepEqual(
      agents.inspectToken(
        bobTokens.access_token,
        "https://wiki.example/mcp",
        "default",
      ).permissions,
      { read: false, write: false, trace: false },
    );
    assert.throws(() =>
      agents.requireToken(
        bobTokens.access_token,
        "https://wiki.example/mcp",
        "default",
        "read",
      ),
    );
    assert.throws(() =>
      remote.exchange(
        new URLSearchParams({
          grant_type: "refresh_token",
          client_id: client.client_id,
          refresh_token: bobTokens.refresh_token,
          resource: "https://wiki.example/mcp",
        }),
      ),
    );
    assert.deepEqual(remote.grantable(bob.id, ["wiki:read"]), []);
  } finally {
    control.close();
  }
});

test("Offboarding disables user, revokes sessions/connections, and groups control effective roles", () => {
  const control = new ControlStore(":memory:");
  try {
    const mgrId = control.bootstrap({
      issuer: "https://idp.example",
      subject: "mgr",
      name: "Manager",
    });
    const user = control.enroll({
      issuer: "https://idp.example",
      subject: "u1",
      name: "Carol",
      email: "carol@company.example",
    });
    const agents = new AgentStore(control);

    // OIDC email is stored and returned in access directory, and used in TOTP label.
    const record = control.access().find((p) => p.id === user.id);
    assert.equal(record.email, "carol@company.example");
    const mfa = new Mfa(control, "https://wiki.example");
    assert.equal(mfa.totpLabel(user.id), "carol@company.example");

    // Returning enrollment updates changed display name.
    control.enroll({
      issuer: "https://idp.example",
      subject: "u1",
      name: "Carol Updated",
      email: "carol@company.example",
    });
    assert.equal(control.principalName(user.id), "Carol Updated");

    // Groups grant effective roles.
    const eng = control.createGroup(mgrId, "Engineering", "editor");
    assert.equal(control.role(user.id), null);
    control.setGroupMember(mgrId, eng.id, user.id, true);
    assert.equal(control.role(user.id), "editor");
    control.setGroupRole(mgrId, eng.id, "reader");
    assert.equal(control.role(user.id), "reader");

    // Create a session and OAuth grant for Carol, then disable Carol.
    const session = control.session(user.id);
    assert.ok(control.authenticate(session.token));
    const bot = agents.create(mgrId, {
      name: "Bot",
      definition: { instructions: "Help", tools: ["wiki.read"] },
    });
    control.grant(mgrId, bot.id, "reader");
    const remote = new RemoteAgents(agents, "https://wiki.example", {
      defaultAgent: bot.id,
    });
    const client = remote.register({
      redirect_uris: ["http://127.0.0.1:9999/cb"],
      client_name: "Desktop",
    });
    const { verifier, challenge } = pkcePair();
    const redir = new URL(
      remote.approve(
        user.id,
        new URLSearchParams({
          client_id: client.client_id,
          redirect_uri: "http://127.0.0.1:9999/cb",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: "https://wiki.example/mcp",
          scope: "wiki:read",
          decision: "allow",
        }),
      ),
    );
    const tokens = remote.exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code: redir.searchParams.get("code"),
        code_verifier: verifier,
        resource: "https://wiki.example/mcp",
      }),
    );

    // Manager cannot disable self.
    assert.throws(() => control.setActive(mgrId, mgrId, false), /own account/);

    // Disabling Carol immediately kills browser session AND OAuth token.
    control.setActive(mgrId, user.id, false);
    assert.equal(control.authenticate(session.token), null);
    assert.equal(control.role(user.id), null);
    assert.throws(() =>
      agents.authenticate(tokens.access_token, "https://wiki.example/mcp"),
    );

    // Re-enabling restores group-derived role without restoring revoked sessions.
    control.setActive(mgrId, user.id, true);
    assert.equal(control.role(user.id), "reader");
    assert.equal(control.authenticate(session.token), null);
  } finally {
    control.close();
  }
});

test("HTTP security: roleless users blocked from /agents/, manager revokes others' connections, evidence path traversal blocked", async (t) => {
  const { dir, repo } = makeTempRepo(t);
  const control = new ControlStore(path.join(dir, "control.sqlite3"));
  const mgrId = control.bootstrap({
    issuer: "https://idp.example",
    subject: "mgr",
    name: "Manager",
  });
  const roleless = control.enroll({
    issuer: "https://idp.example",
    subject: "pending",
    name: "Pending User",
  });
  const editor = control.enroll({
    issuer: "https://idp.example",
    subject: "ed",
    name: "Editor User",
  });
  control.grant(mgrId, editor.id, "editor");

  const server = createWiki({
    repo,
    control,
    origin: "http://127.0.0.1:0",
    write: true,
    evidenceUrl: "http://127.0.0.1:1/tenant-a/",
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  server.close();

  const live = createWiki({
    repo,
    control,
    origin,
    write: true,
    evidenceUrl: "http://127.0.0.1:1/tenant-a/",
  });
  await new Promise((resolve) => live.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => live.close(resolve));
    control.close();
  });

  const pendingSession = control.session(roleless.id);
  const mgrSession = control.session(mgrId);
  const edSession = control.session(editor.id);

  // Roleless user cannot load /agents/ or create agents.
  const agentsHtml = await fetch(`${origin}/agents/`, {
    headers: { Cookie: `wiki_session=${pendingSession.token}` },
  });
  assert.equal(agentsHtml.status, 404);
  const createAttempt = await fetch(`${origin}/api/agents`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wiki-CSRF": pendingSession.csrf,
      Cookie: `wiki_session=${pendingSession.token}`,
    },
    body: JSON.stringify({
      action: "create",
      name: "Spam",
      definition: { instructions: "x", tools: ["wiki.read"] },
    }),
  });
  assert.equal(createAttempt.status, 404);

  // Evidence proxy rejects .. path traversal before hitting upstream.
  const traversal = await fetch(
    `${origin}/api/evidence/v1/a/../../tenant-b/traces`,
    { headers: { Cookie: `wiki_session=${edSession.token}` } },
  );
  assert.equal(traversal.status, 404);
  const evClient = new EvidenceClient("http://127.0.0.1:1/tenant-a/");
  await assert.rejects(
    () => evClient.response("a/../../tenant-b/traces"),
    /Not found/,
  );

  // Manager can create a group and disable a user through HTTP APIs.
  const groupRes = await fetch(`${origin}/api/access/groups`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wiki-CSRF": mgrSession.csrf,
      Cookie: `wiki_session=${mgrSession.token}`,
    },
    body: JSON.stringify({ action: "create", name: "Ops", role: "reader" }),
  });
  assert.equal(groupRes.status, 201);
  const group = await groupRes.json();
  assert.equal(group.name, "Ops");

  const disableRes = await fetch(`${origin}/api/access/principals`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wiki-CSRF": mgrSession.csrf,
      Cookie: `wiki_session=${mgrSession.token}`,
    },
    body: JSON.stringify({ principal: roleless.id, active: false }),
  });
  assert.equal(disableRes.status, 200);
  assert.equal(control.authenticate(pendingSession.token), null);
});

test("Password hashing queues concurrent verifications instead of immediately 429-ing", async () => {
  const stored = await hashPassword("a-very-long-test-passphrase-123");
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      verifyPassword("a-very-long-test-passphrase-123", stored),
    ),
  );
  assert.deepEqual(results, [true, true, true, true]);
});

const resource = "https://wiki.example/mcp";
const allScopes = ["wiki:read", "wiki:write", "wiki:trace"];
/** The authorization request an application sends, before any approval. */
function authorization(client, challenge, fields = {}) {
  return new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:9999/cb",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
    scope: allScopes.join(" "),
    ...fields,
  });
}
function connect(remote, client, person, fields = {}) {
  const { verifier, challenge } = pkcePair();
  const form = authorization(client, challenge, {
    decision: "allow",
    ...fields,
  });
  const approved = new URL(remote.approve(person, form));
  return remote.exchange(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:9999/cb",
      code: approved.searchParams.get("code"),
      code_verifier: verifier,
      resource,
    }),
  );
}

test("Connecting needs no agent choice: each connection is bounded by the approving person's role", () => {
  const control = new ControlStore(":memory:");
  try {
    const mgrId = control.bootstrap({
      issuer: "https://idp.example",
      subject: "mgr",
      name: "Manager",
    });
    const bob = control.enroll(
      { issuer: "https://idp.example", subject: "bob", name: "Bob Reader" },
      { reader: true },
    );
    const alice = control.enroll({
      issuer: "https://idp.example",
      subject: "alice",
      name: "Alice Editor",
    });
    control.grant(mgrId, alice.id, "editor");
    const pending = control.enroll({
      issuer: "https://idp.example",
      subject: "pending",
      name: "Pending User",
    });
    const agents = new AgentStore(control);
    const named = agents.create(mgrId, {
      name: "Named Editor",
      definition: { instructions: "Help", tools: ["wiki.read"] },
    });
    control.grant(mgrId, named.id, "editor");
    const remote = new RemoteAgents(agents, "https://wiki.example");
    const client = remote.register({
      redirect_uris: ["http://127.0.0.1:9999/cb"],
      client_name: "Desktop App",
    });
    const existing = () =>
      control.db
        .prepare("SELECT count(*) n FROM principals WHERE id=?")
        .get(connectedApp).n;

    // The consent screen names the application and the person's own access.
    // It offers no agent to choose, and viewing it creates nothing.
    const { challenge } = pkcePair();
    const screen = (person) =>
      remote.consent(person, authorization(client, challenge), "csrf");
    const editorScreen = screen({ id: alice.id, name: "Alice Editor" });
    assert.match(editorScreen, /Connect to the wiki/);
    assert.match(
      editorScreen,
      /<strong>Desktop App<\/strong> to use this wiki/,
    );
    assert.match(
      editorScreen,
      /It can read, edit, and delete articles and read original conversations\./,
    );
    assert.doesNotMatch(
      editorScreen,
      /Choose an agent|type="radio"|Named Editor/,
    );
    assert.match(
      screen({ id: bob.id, name: "Bob Reader" }),
      /It can read articles\./,
    );
    const refused = screen({ id: pending.id, name: "Pending User" });
    assert.match(refused, /Wiki access is unavailable/);
    assert.doesNotMatch(refused, /value="allow"/);
    assert.equal(existing(), 0);

    // A reader's connection reads only. A posted agent is ignored, so it cannot
    // select a named editor agent.
    const bobTokens = connect(remote, client, bob.id, { agent: named.id });
    assert.equal(bobTokens.scope, "wiki:read");
    const bobActor = agents.authenticate(bobTokens.access_token, resource);
    assert.equal(bobActor.id, connectedApp);
    assert.equal(bobActor.initiator, bob.id);
    assert.equal(control.role(connectedApp), "editor");

    // An editor's connection gets what the editor has. Without a requested
    // scope it keeps the previous read-only default.
    const aliceTokens = connect(remote, client, alice.id);
    assert.equal(aliceTokens.scope, allScopes.join(" "));
    assert.deepEqual(
      agents.inspectToken(aliceTokens.access_token, resource, "default")
        .permissions,
      { read: true, write: true, trace: true },
    );
    const { verifier: v2, challenge: c2 } = pkcePair();
    const unscoped = authorization(client, c2, { decision: "allow" });
    unscoped.delete("scope");
    const defaulted = remote.exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code: new URL(remote.approve(alice.id, unscoped)).searchParams.get(
          "code",
        ),
        code_verifier: v2,
        resource,
      }),
    );
    assert.equal(defaulted.scope, "wiki:read");

    // Someone without wiki access cannot connect, and the agent exists once.
    assert.throws(() => connect(remote, client, pending.id), /access denied/);
    assert.equal(existing(), 1);

    // A manager can cap every connection by lowering the agent's role. A
    // restart keeps that choice instead of restoring the editor role.
    control.grant(mgrId, connectedApp, "reader");
    assert.deepEqual(
      agents.inspectToken(aliceTokens.access_token, resource, "default")
        .permissions,
      { read: true, write: false, trace: false },
    );
    const restarted = new RemoteAgents(
      new AgentStore(control),
      "https://wiki.example",
    );
    assert.deepEqual(restarted.grantable(alice.id, allScopes), ["wiki:read"]);
    assert.equal(connect(restarted, client, alice.id).scope, "wiki:read");
    assert.equal(control.role(connectedApp), "reader");
    control.grant(mgrId, connectedApp, "editor");

    // A manager can disconnect one person's application without touching the
    // rest. Another member cannot.
    const bobAgain = connect(remote, client, bob.id);
    const bobConnection = control.db
      .prepare(
        "SELECT id FROM remote_grants WHERE principal=? AND active=1 ORDER BY rowid DESC",
      )
      .get(bob.id).id;
    assert.throws(
      () => remote.revoke(alice.id, bobConnection),
      /access denied/,
    );
    remote.revoke(mgrId, bobConnection);
    assert.throws(() => agents.authenticate(bobAgain.access_token, resource));
    agents.authenticate(aliceTokens.access_token, resource);

    // Disabling the agent disconnects every application and blocks new ones.
    control.setActive(mgrId, connectedApp, false);
    assert.throws(() =>
      agents.authenticate(aliceTokens.access_token, resource),
    );
    assert.deepEqual(remote.grantable(alice.id, allScopes), []);
    assert.throws(() => connect(remote, client, alice.id), /access denied/);
    control.setActive(mgrId, connectedApp, true);
    assert.deepEqual(remote.grantable(alice.id, allScopes), allScopes);

    // An article-only installation never offers conversations.
    const articleOnly = new RemoteAgents(agents, "https://wiki.example", {
      conversations: false,
    });
    assert.deepEqual(articleOnly.grantable(alice.id, allScopes), [
      "wiki:read",
      "wiki:write",
    ]);
    assert.equal(
      connect(articleOnly, client, alice.id).scope,
      "wiki:read wiki:write",
    );

    // Lowering the person's role still takes effect on a live connection.
    const live = connect(remote, client, alice.id);
    control.grant(mgrId, alice.id, null);
    assert.throws(() =>
      agents.requireToken(live.access_token, resource, "default", "read"),
    );
    assert.deepEqual(remote.grantable(alice.id, allScopes), []);
  } finally {
    control.close();
  }
});

test("HTTP: one approval connects an application, which gets the person's tools and credits its edits to them", async (t) => {
  const { dir, repo } = makeTempRepo(t);
  const control = new ControlStore(path.join(dir, "control.sqlite3"));
  const mgrId = control.bootstrap({
    issuer: "https://idp.example",
    subject: "mgr",
    name: "Manager",
  });
  const editor = control.enroll({
    issuer: "https://idp.example",
    subject: "ed",
    name: "Editor User",
  });
  control.grant(mgrId, editor.id, "editor");
  const probe = createWiki({
    repo,
    control,
    origin: "http://127.0.0.1:0",
    write: true,
  });
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  const origin = `http://127.0.0.1:${port}`;
  await new Promise((resolve) => probe.close(resolve));
  const live = createWiki({ repo, control, origin, write: true });
  await new Promise((resolve) => live.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => live.close(resolve));
    control.close();
  });
  const session = control.session(editor.id);
  const cookie = { Cookie: `wiki_session=${session.token}` };

  // An application registers itself and sends the person to approve it.
  const client = await (
    await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://127.0.0.1:9999/cb"],
        // Applications name themselves, so the name is shown as text only.
        client_name: "Desktop <App>",
      }),
    })
  ).json();
  const { verifier, challenge } = pkcePair();
  const request = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:9999/cb",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
    scope: "wiki:read wiki:write",
    state: "s1",
  });
  const consent = await fetch(`${origin}/oauth/authorize?${request}`, {
    headers: cookie,
  });
  assert.equal(consent.status, 200);
  const consentHtml = await consent.text();
  assert.match(consentHtml, /Connect to the wiki/);
  assert.match(consentHtml, /It can read, edit, and delete articles\./);
  assert.match(consentHtml, /Desktop &lt;App&gt;/);
  assert.doesNotMatch(consentHtml, /Choose an agent|type="radio"|<App>/);

  const approval = await fetch(`${origin}/oauth/authorize`, {
    method: "POST",
    headers: {
      ...cookie,
      Origin: origin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams([
      ...request,
      ["csrf", session.csrf],
      ["decision", "allow"],
    ]),
  });
  assert.equal(approval.status, 200);
  const redirect = new URL((await approval.json()).redirect);
  assert.equal(redirect.searchParams.get("state"), "s1");
  const tokens = await (
    await fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/cb",
        code: redirect.searchParams.get("code"),
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      }),
    })
  ).json();
  assert.equal(tokens.scope, "wiki:read wiki:write");

  // The application sees every article tool an editor may use, not an empty
  // or stale per-agent list, and no evidence tools it has no scope for.
  const mcp = new Client(
    { name: "desktop-app", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      authProvider: { token: () => tokens.access_token },
    }),
  );
  t.after(() => mcp.close());
  const tools = (await mcp.listTools()).tools.map((tool) => tool.name);
  for (const name of ["wiki.search", "wiki.read", "wiki.edit", "wiki.catalog"])
    assert.ok(tools.includes(name), `${name} is offered`);
  assert.ok(!tools.some((name) => name.startsWith("wiki.trace")));
  assert.doesNotMatch(mcp.getInstructions(), /Authenticated agent/);

  const home = JSON.parse(
    (await mcp.callTool({ name: "wiki.read", arguments: { id: "home" } }))
      .content[0].text,
  );
  const saved = JSON.parse(
    (
      await mcp.callTool({
        name: "wiki.edit",
        arguments: {
          operation_id: "connected-app-edit",
          id: "home",
          expected_revision_id: home.revision_id,
          summary: "Edit through a connected application",
          edits: [{ old_text: "the company wiki", new_text: "our wiki" }],
        },
      })
    ).content[0].text,
  );
  assert.equal(saved.state, "saved");

  // History credits the person and names the application.
  const historyHtml = await (
    await fetch(`${origin}/wiki/home/history/`, { headers: cookie })
  ).text();
  assert.match(historyHtml, /Person · Editor User/);
  assert.match(historyHtml, /Through Desktop &lt;App&gt;/);
  assert.doesNotMatch(historyHtml, /<App>/);
  assert.doesNotMatch(historyHtml, /Agent · Connected application/);
  const attribution = (
    await (
      await fetch(`${origin}/api/articles/home/history.json`, {
        headers: cookie,
      })
    ).json()
  ).revisions.at(-1).attribution;
  assert.equal(attribution.actor, connectedApp);
  assert.equal(attribution.authority.initiator_name, "Editor User");
  assert.equal(attribution.authority.client_name, "Desktop <App>");
  assert.equal("run" in attribution.authority, false);

  // The person sees the connection as their own, with no agent to manage.
  const state = (html, id) =>
    JSON.parse(
      html
        .match(new RegExp(`id="${id}" data-state="([^"]*)"`))[1]
        .replaceAll("&quot;", '"')
        .replaceAll("&#39;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&"),
    );
  const mine = state(
    await (await fetch(`${origin}/agents/`, { headers: cookie })).text(),
    "agents-app",
  );
  assert.deepEqual(mine.agents, []);
  assert.equal(mine.connections.length, 1);
  assert.equal(mine.connections[0].client, "Desktop <App>");
  assert.equal(mine.connections[0].name, null);

  // A manager sees the one built-in agent and who is connected through it.
  const mgrSession = control.session(mgrId);
  const directory = await (
    await fetch(`${origin}/api/access`, {
      headers: { Cookie: `wiki_session=${mgrSession.token}` },
    })
  ).json();
  const builtin = directory.agents.filter((agent) => agent.builtin);
  assert.equal(builtin.length, 1);
  assert.equal(builtin[0].id, connectedApp);
  assert.equal(builtin[0].role, "editor");
  assert.equal(directory.connections[0].person_name, "Editor User");
});

function machineRegistration(agent = randomUUID()) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    privateKey,
    registration: {
      version: 1,
      agent,
      key: randomUUID(),
      name: "Test writer",
      definition: {
        instructions: "Use the wiki.",
        tools: ["wiki.read", "wiki.edit"],
      },
      publicKey: { ...publicKey.export({ format: "jwk" }), alg: "RS256" },
      scope: [{ space: "default", actions: ["read", "write"] }],
      expiresAt: null,
    },
  };
}
function accounts(control) {
  const issuer = "https://idp.example";
  const manager = control.bootstrap({
    issuer,
    subject: "manager",
    name: "Manager",
  });
  const owner = control.enroll({ issuer, subject: "owner", name: "Owner" }).id;
  control.grant(manager, owner, "editor");
  return { manager, owner };
}

test("Upgrade preserves machine runs and browser refresh, while ownership and human offboarding remain distinct", (t) => {
  const { dir } = makeTempRepo(t);
  const file = path.join(dir, "control.sqlite3");
  let control = new ControlStore(file);
  t.after(() => control.close());
  const { manager, owner } = accounts(control);
  let store = new AgentStore(control);
  const { registration } = machineRegistration();
  const { agent, key } = registration;
  store.enrollOperator(registration, owner, "editor");
  const revoked = machineRegistration(agent).registration;
  store.enrollOperator(revoked, owner, "editor");
  store.revokeKey(agent, revoked.key);
  const delegated = machineRegistration(agent).registration;
  delegated.expiresAt = new Date(Date.now() + 600000).toISOString();
  store.enrollOperator(delegated, owner, "editor", "delegated");
  const issue = (kid, run = null) =>
    store.issue(
      agent,
      kid,
      run,
      resource,
      null,
      randomUUID(),
      Date.now() + 60000,
    );
  const check = (token) =>
    assert.equal(
      store.requireToken(token.access_token, resource, "default", "write").id,
      agent,
    );
  const machine = issue(key),
    personal = issue(delegated.key);
  const session = control.session(owner);
  // Pre-upgrade browser grants were pinned to a named agent, including
  // when its owner held the implicit invoke permission.
  const prior = new RemoteAgents(store, "https://wiki.example", {
    defaultAgent: agent,
  });
  const client = prior.register({
    redirect_uris: ["http://127.0.0.1:9999/cb"],
  });
  const browser = connect(prior, client, owner, {
    scope: "wiki:read wiki:write",
  });
  // Reproduce the old schema and the human initiator on an existing run.
  control.db
    .prepare("UPDATE agent_runs SET initiator=? WHERE id=?")
    .run(owner, machine.wiki_run);
  control.db.exec("DROP TABLE agent_installations");
  control.close();
  control = new ControlStore(file);
  store = new AgentStore(control);
  const current = new RemoteAgents(store, "https://wiki.example");
  assert.equal(control.authenticate(session.token).id, owner);
  assert.equal(
    store.enrollOperator(registration, owner, "editor").changed,
    false,
  );
  check(machine);
  check(personal);
  check(browser);
  assert.throws(() => issue(revoked.key));
  assert.throws(() => store.transfer(owner, agent, manager));
  assert.throws(() => store.transfer(manager, agent, agent));
  assert.throws(() => store.transfer(manager, agent, manager, randomUUID()), {
    status: 409,
  });
  store.transfer(manager, agent, manager, owner);
  check(machine);
  check(personal);
  check(browser);
  assert.equal(store.get(agent).owner, manager);
  assert.equal(store.allowed(owner, agent, "configure"), false);
  const renewed = current.exchange(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: browser.refresh_token,
      resource,
    }),
  );
  check(renewed);
  control.setActive(manager, owner, false);
  assert.equal(control.authenticate(session.token), null);
  assert.throws(() => check(browser));
  assert.throws(() => check(renewed));
  assert.throws(() => check(personal));
  assert.throws(() => issue(delegated.key));
  check(machine);
  check(issue(key, machine.wiki_run));
  const next = issue(key);
  check(next);
  assert.equal(store.run(next.wiki_run).initiator, agent);
  control.grant(manager, agent, "reader");
  assert.throws(() => check(next));
  assert.equal(
    store.requireToken(next.access_token, resource, "default", "read").id,
    agent,
  );
  control.setActive(manager, agent, false);
  assert.throws(() => store.authenticate(next.access_token, resource));
  assert.throws(() => issue(key));
});

test("Upgrade does not grant independence to credentials blocked before upgrade", (t) => {
  const control = new ControlStore(":memory:");
  t.after(() => control.close());
  const { manager, owner } = accounts(control);
  const { registration } = machineRegistration();
  const before = new AgentStore(control);
  before.enrollOperator(registration, owner, "editor");
  control.db.exec("DROP TABLE agent_installations");
  control.setActive(manager, owner, false);
  const after = new AgentStore(control);
  assert.throws(() => after.key(registration.agent, registration.key));
});

test("HTTP: manager pairs, verifies and rotates independent keys without restarting the server", async (t) => {
  const { repo, dir } = makeTempRepo(t);
  const control = new ControlStore(path.join(dir, "access.sqlite3"));
  const { manager, owner } = accounts(control);
  const admin = control.session(manager),
    editor = control.session(owner);
  const listener = (await import("node:net")).createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + listener.address().port;
  const live = createWiki({
    repo,
    control,
    origin,
    write: true,
    defaultOAuthAgent: null,
  });
  await new Promise((resolve) => live.listen(listener, resolve));
  t.after(async () => {
    await new Promise((resolve) => live.close(resolve));
    control.close();
  });
  const post = (body, session = admin, route = "/api/access/agents") =>
    fetch(origin + route, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: "wiki_session=" + session.token,
        "X-Wiki-CSRF": session.csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const create = {
    action: "create",
    name: "Service",
    role: "editor",
    definition: {
      instructions: "Look up articles",
      tools: ["wiki.read", "wiki.edit"],
    },
  };
  assert.notEqual((await post(create, editor, "/api/agents")).status, 201);
  const response = await post(create, admin, "/api/agents");
  assert.equal(response.status, 201);
  const { id: agent, definition } = await response.json();
  const first = machineRegistration(agent),
    second = machineRegistration(agent);
  const connect = {
    action: "connect",
    agent,
    label: "First",
    registration: first.registration,
  };
  assert.equal((await post(connect, { ...admin, csrf: "bad" })).status, 403);
  assert.notEqual((await post(connect, editor)).status, 200);
  for (const patch of [
    { agent: randomUUID() },
    { scope: undefined },
    { publicKey: { ...first.registration.publicKey, d: "private" } },
    { expiresAt: "2001-01-01" },
  ]) {
    assert.equal(
      (
        await post({
          ...connect,
          registration: { ...first.registration, ...patch },
        })
      ).status,
      400,
    );
  }
  control.grant(manager, agent, "reader");
  assert.notEqual((await post(connect)).status, 200);
  control.grant(manager, agent, "editor");
  assert.equal((await post(connect)).status, 200);
  assert.equal((await post(connect)).status, 200);
  assert.equal((await post({ ...connect, label: "Other" })).status, 409);
  assert.equal(
    (
      await post({
        ...connect,
        registration: { ...first.registration, key: randomUUID() },
      })
    ).status,
    409,
  );
  const store = new AgentStore(control);
  assert.equal(store.get(agent).definition, definition);
  assert.equal(store.connections(agent).length, 1);
  let now = Date.now();
  function runtime({ registration, privateKey }) {
    const privateKeyFile = path.join(dir, registration.key + ".pem");
    fs.writeFileSync(
      privateKeyFile,
      privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    const credential = new AgentCredential(
      {
        version: 1,
        agent,
        key: registration.key,
        privateKeyFile,
        endpoint: origin + "/mcp",
        scope: "wiki:read wiki:write",
      },
      { now: () => now },
    );
    t.after(() => credential.close());
    return credential;
  }
  const a = runtime(first),
    b = runtime(second);
  const read = (token) =>
    fetch(origin + "/api/articles/home/current.json", {
      headers: { Authorization: "Bearer " + token },
    });
  const token = await a.token();
  assert.equal((await read(token)).status, 200);
  assert.throws(() =>
    store.requireToken(token, origin + "/mcp", "default", "trace"),
  );
  assert.notEqual(
    (
      await fetch(origin + "/api/access/agents", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(connect),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await post({
        ...connect,
        label: "Second",
        registration: second.registration,
      })
    ).status,
    200,
  );
  const replacement = await b.token();
  assert.equal((await read(replacement)).status, 200);
  assert.equal((await post({ agent, action: "transfer", owner })).status, 200);
  control.setActive(manager, owner, false);
  assert.equal((await read(token)).status, 200);
  const revoke = { agent, action: "revoke-key", key: first.registration.key };
  assert.equal((await post(revoke)).status, 200);
  assert.equal((await post(revoke)).status, 200);
  assert.equal((await post(connect)).status, 409);
  assert.equal((await read(token)).status, 401);
  assert.equal((await read(replacement)).status, 200);
  const list = await (
    await fetch(origin + "/api/access", {
      headers: { Cookie: "wiki_session=" + admin.token },
    })
  ).json();
  assert.equal(list.agents[0].connections.filter((c) => c.active).length, 1);
  assert.ok(!JSON.stringify(list).includes(first.registration.publicKey.n));
  const previousRun = b.run;
  now += 86401000;
  assert.equal((await read(await b.token())).status, 200);
  assert.notEqual(b.run, previousRun);
  await assert.rejects(a.token());
});
