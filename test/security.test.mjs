import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "../src/agent-store.mjs";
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
    assert.deepEqual(remote.choices(bob.id), []);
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
