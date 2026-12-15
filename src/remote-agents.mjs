import { createHash, randomUUID } from "node:crypto";
import { connectedApp } from "./agent-store.mjs";
import { digest, secret } from "./control-store.mjs";
import { WikiError } from "./errors.mjs";
import { shell } from "./render.mjs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionConsent } from "../ui/components/auth.mjs";
import { openRefresh, sealRefresh } from "./oauth-replay.mjs";

// Bound retry tolerance, not the connection lifetime. Outside this window a
// reused rotating token still revokes its family (OAuth security BCP, RFC 9700).
const refreshRetryMs = 30000;

const scopeActions = {
  "wiki:read": "read",
  "wiki:trace": "trace",
  "wiki:write": "write",
};
const invalid = (code = "invalid_request", status = 400) => {
  throw new WikiError(code, code.replaceAll("_", " "), status);
};
export async function readOAuthForm(req) {
  if (
    req.headers["content-type"]?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  )
    invalid();
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) invalid("invalid_request", 413);
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  for (const key of form.keys()) if (form.getAll(key).length !== 1) invalid();
  return form;
}
function redirectURI(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash || value.length > 2048) invalid();
    if (
      u.protocol !== "https:" &&
      !(
        u.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
      )
    )
      invalid();
    return u.href;
  } catch {
    invalid("invalid_redirect_uri");
  }
}

/** User-authenticated remote MCP connections. Opaque secrets are stored as hashes. */
export class RemoteAgents {
  constructor(
    agents,
    origin,
    { defaultAgent = null, conversations = true } = {},
  ) {
    this.agents = agents;
    this.control = agents.control;
    this.db = agents.db;
    this.origin = origin;
    this.resource = origin + "/mcp";
    if (defaultAgent && !/^[a-f0-9-]{36}$/.test(defaultAgent))
      throw Error("WIKI_OAUTH_DEFAULT_AGENT must be an agent ID");
    // Nobody chooses an agent while connecting. Connections run as the agent
    // the installation names, or as the built-in one when it names none.
    this.agent = defaultAgent || connectedApp;
    this.defaultScope = defaultAgent ? "wiki:read wiki:write" : "wiki:read";
    this.conversations = conversations;
  }
  metadata() {
    return {
      issuer: this.origin,
      authorization_endpoint: this.origin + "/oauth/authorize",
      token_endpoint: this.origin + "/oauth/token",
      registration_endpoint: this.origin + "/oauth/register",
      revocation_endpoint: this.origin + "/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
      ],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["RS256"],
      scopes_supported: Object.keys(scopeActions),
      authorization_response_iss_parameter_supported: true,
    };
  }
  register(input) {
    if (
      !input ||
      !Array.isArray(input.redirect_uris) ||
      !input.redirect_uris.length ||
      input.redirect_uris.length > 10 ||
      input.redirect_uris.some((v) => typeof v !== "string") ||
      (input.token_endpoint_auth_method &&
        input.token_endpoint_auth_method !== "none") ||
      (input.grant_types &&
        (!Array.isArray(input.grant_types) ||
          input.grant_types.some(
            (v) => !["authorization_code", "refresh_token"].includes(v),
          ))) ||
      (input.response_types &&
        JSON.stringify(input.response_types) !== '["code"]')
    )
      invalid("invalid_client_metadata");
    const redirects = input.redirect_uris.map(redirectURI);
    const name = input.client_name || "MCP client";
    if (typeof name !== "string" || name.length > 200)
      invalid("invalid_client_metadata");
    // Unused public registrations expire. Active grants keep their client record.
    this.db
      .prepare(
        "DELETE FROM remote_clients WHERE created<? AND id NOT IN (SELECT client FROM remote_grants)",
      )
      .run(this.agents.now() - 86400000 * 30);
    const totalClients = Number(
      this.db.prepare("SELECT count(*) n FROM remote_clients").get().n,
    );
    if (totalClients >= 10000) {
      this.db
        .prepare(
          "DELETE FROM remote_clients WHERE id IN (SELECT id FROM remote_clients WHERE id NOT IN (SELECT client FROM remote_grants) ORDER BY created ASC LIMIT ?)",
        )
        .run(totalClients - 9500);
      if (
        Number(
          this.db.prepare("SELECT count(*) n FROM remote_clients").get().n,
        ) >= 10000
      )
        invalid("temporarily_unavailable", 429);
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO remote_clients VALUES (?,?,?,?)")
      .run(id, name, JSON.stringify(redirects), this.agents.now());
    return {
      client_id: id,
      client_name: name,
      redirect_uris: redirects,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }
  client(id) {
    if (typeof id !== "string") invalid("invalid_client");
    return (
      this.db.prepare("SELECT * FROM remote_clients WHERE id=?").get(id) ||
      invalid("invalid_client")
    );
  }
  request(params) {
    for (const key of params.keys())
      if (params.getAll(key).length !== 1) invalid();
    const client = this.client(params.get("client_id"));
    const redirect = params.get("redirect_uri");
    if (!JSON.parse(client.redirects).includes(redirect))
      invalid("invalid_redirect_uri");
    if (
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge") || "") ||
      params.get("resource") !== this.resource
    )
      invalid();
    const scopes = (params.get("scope") || this.defaultScope).split(" ");
    if (!scopes.length || scopes.some((s) => !Object.hasOwn(scopeActions, s)))
      invalid("invalid_scope");
    const state = params.get("state") || "";
    if (state.length > 2048) invalid();
    return {
      client: client.id,
      name: client.name,
      redirect,
      challenge: params.get("code_challenge"),
      scopes: [...new Set(scopes)],
      state,
    };
  }
  /** The built-in agent is created by the first approval, not before. */
  #uncreated() {
    return (
      this.agent === connectedApp &&
      !this.control
        .prepare("SELECT 1 FROM principals WHERE id=?")
        .get(this.agent)
    );
  }
  /** Whether this person may connect an application at all. */
  canConnect(actor) {
    if (!this.agents.hasSpace(actor, "default", "read")) return false;
    if (this.#uncreated()) return true;
    // A missing, disabled or roleless agent leaves nothing to connect to.
    if (!this.control.role(this.agent)) return false;
    if (this.agents.allowed(actor, this.agent, "invoke")) return true;
    // The installation can enroll members, but must not undo an explicit revoke.
    return !this.db
      .prepare(
        "SELECT 1 FROM audit WHERE action='agent:permission:invoke:false' AND target=? LIMIT 1",
      )
      .get(this.agent + ":" + actor);
  }
  /** The requested scopes this person can approve; none when they cannot connect. */
  grantable(actor, scopes) {
    this.agents.human(actor);
    if (!this.canConnect(actor)) return [];
    // The built-in agent starts as an editor, which permits every action.
    const uncreated = this.#uncreated();
    // Effective scope is always bounded by BOTH the person's current role and
    // the agent's current role: a reader can never escalate through an editor
    // agent. Conversations are never offered where the installation has none.
    return scopes.filter((s) => {
      const action = scopeActions[s];
      return (
        (action !== "trace" || this.conversations) &&
        (uncreated || this.agents.hasSpace(this.agent, "default", action)) &&
        this.agents.hasSpace(actor, "default", action)
      );
    });
  }
  consent(actor, params, csrf) {
    const request = this.request(params);
    return shell(
      "Connect to the wiki",
      renderToStaticMarkup(
        createElement(ConnectionConsent, {
          actor,
          request,
          params,
          csrf,
          scopes: this.grantable(actor.id, request.scopes),
        }),
      ),
    );
  }

  approve(actor, form) {
    return this.control.transaction(() => this.approveRecord(actor, form));
  }
  approveRecord(actor, form) {
    // Approval parameters are validated again, including client and exact redirect.
    // A consent page rendered by an older release may still post an agent.
    const params = new URLSearchParams(form);
    for (const k of ["agent", "csrf", "decision"]) params.delete(k);
    const request = this.request(params);
    const destination = new URL(request.redirect);
    if (request.state) destination.searchParams.set("state", request.state);
    destination.searchParams.set("iss", this.origin);
    if (form.get("decision") !== "allow") {
      destination.searchParams.set("error", "access_denied");
      return destination.href;
    }
    // Installation policy, never a browser field, selects this agent.
    const agent = this.agent;
    this.agents.human(actor);
    if (!this.canConnect(actor)) invalid("access_denied", 403);
    const scopes = this.grantable(actor, request.scopes);
    if (!scopes.includes("wiki:read")) invalid("invalid_scope");
    if (agent === connectedApp) this.agents.ensureConnectedApp();
    // Approving is what enrolls a wiki member to use the connection agent.
    if (!this.agents.allowed(actor, agent, "invoke")) {
      this.db
        .prepare("INSERT INTO agent_permissions VALUES (?,?,'invoke')")
        .run(agent, actor);
      this.agents.record(
        actor,
        "agent:permission:invoke:automatic",
        agent + ":" + actor,
      );
    }
    this.agents.require(actor, agent, "invoke");
    const code = secret();
    this.db
      .prepare("DELETE FROM remote_codes WHERE expires<=?")
      .run(this.agents.now());
    if (
      Number(this.db.prepare("SELECT count(*) n FROM remote_codes").get().n) >=
      10000
    )
      invalid("temporarily_unavailable", 429);
    this.db
      .prepare("INSERT INTO remote_codes VALUES (?,?,?,?,?)")
      .run(
        digest(code),
        actor,
        agent,
        JSON.stringify({ ...request, scopes }),
        this.agents.now() + 60000,
      );
    destination.searchParams.set("code", code);
    return destination.href;
  }
  validGrant(id) {
    const grant =
      this.db
        .prepare(
          "SELECT * FROM remote_grants WHERE id=? AND active=1 AND (expires=0 OR expires>?)",
        )
        .get(id, this.agents.now()) || invalid("invalid_grant");
    this.agents.human(grant.principal);
    this.agents.require(grant.principal, grant.agent, "invoke");
    this.agents.run(grant.run);
    for (const s of JSON.parse(grant.scope)) {
      const action = scopeActions[s];
      if (!this.agents.hasSpace(grant.principal, "default", action))
        invalid("invalid_grant");
      this.agents.authorize(grant.run, "default", action);
    }
    return grant;
  }
  issue(grant) {
    const access = secret(),
      refresh = secret(),
      now = this.agents.now();
    this.db
      .prepare("DELETE FROM remote_refresh_replays WHERE expires<=?")
      .run(now);
    this.db
      .prepare(
        "DELETE FROM remote_tokens WHERE (expires<>0 AND expires<=?) OR grant_id IN (SELECT id FROM remote_grants WHERE active=0)",
      )
      .run(now);
    const expires = Math.min(now + 300000, grant.expires || Infinity);
    this.db
      .prepare("INSERT INTO remote_tokens VALUES (?,?,?,?,?)")
      .run(digest(access), grant.id, "access", expires, 0);
    this.db
      .prepare("INSERT INTO remote_tokens VALUES (?,?,?,?,?)")
      .run(digest(refresh), grant.id, "refresh", grant.expires, 0);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: Math.floor((expires - now) / 1000),
      scope: JSON.parse(grant.scope).join(" "),
    };
  }
  retryRefresh(token, grant) {
    // Follow any immediately rotated successors so delayed concurrent callers
    // converge on the current token, rather than creating diverging families.
    let response;
    for (;;) {
      const row = this.db
        .prepare(
          "SELECT * FROM remote_tokens WHERE hash=? AND grant_id=? AND kind='refresh'",
        )
        .get(digest(token), grant.id);
      if (!row) return null;
      if (!row.used) break;
      const replay = this.db
        .prepare(
          "SELECT response FROM remote_refresh_replays WHERE hash=? AND expires>?",
        )
        .get(row.hash, this.agents.now());
      if (!replay) return null;
      response = openRefresh(token, grant.id, replay.response);
      token = response.refresh_token;
    }
    const access = this.db
      .prepare(
        "SELECT expires FROM remote_tokens WHERE hash=? AND grant_id=? AND kind='access' AND expires>?",
      )
      .get(digest(response.access_token), grant.id, this.agents.now());
    if (!access) return null;
    return {
      ...response,
      expires_in: Math.floor(
        (Number(access.expires) - this.agents.now()) / 1000,
      ),
    };
  }
  exchange(form) {
    this.client(form.get("client_id"));
    if (form.get("resource") && form.get("resource") !== this.resource)
      invalid("invalid_target");
    if (form.get("grant_type") === "authorization_code") {
      return this.control.transaction(() => {
        const row =
          this.db
            .prepare("SELECT * FROM remote_codes WHERE hash=? AND expires>?")
            .get(digest(form.get("code") || ""), this.agents.now()) ||
          invalid("invalid_grant");
        const request = JSON.parse(row.request);
        const verifier = form.get("code_verifier") || "";
        if (
          request.client !== form.get("client_id") ||
          request.redirect !== form.get("redirect_uri") ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          createHash("sha256").update(verifier).digest("base64url") !==
            request.challenge
        )
          invalid("invalid_grant");
        this.db.prepare("DELETE FROM remote_codes WHERE hash=?").run(row.hash);
        if (
          Number(
            this.db
              .prepare(
                "SELECT count(*) n FROM remote_grants WHERE principal=? AND active=1 AND (expires=0 OR expires>?)",
              )
              .get(row.principal, this.agents.now()).n,
          ) >= 100
        )
          invalid("temporarily_unavailable", 429);
        const expires = 0;
        const run = this.agents.startRecord(
          row.principal,
          row.agent,
          {
            mode: "independent",
            scope: [
              {
                space: "default",
                actions: request.scopes.map((s) => scopeActions[s]),
              },
            ],
            traceSpace: "default",
            expires,
          },
          { untilRevoked: true },
        );
        const id = randomUUID();
        this.db
          .prepare("INSERT INTO remote_grants VALUES (?,?,?,?,?,?,?,1,?)")
          .run(
            id,
            request.client,
            row.principal,
            row.agent,
            run.id,
            JSON.stringify(request.scopes),
            expires,
            this.resource,
          );
        this.agents.record(row.principal, "agent:connect", id);
        return this.issue(this.validGrant(id));
      });
    }
    if (form.get("grant_type") !== "refresh_token")
      invalid("unsupported_grant_type");
    // Commit replay revocation even though the caller receives an error.
    const result = this.control.transaction(() => {
      const token =
        this.db
          .prepare(
            "SELECT * FROM remote_tokens WHERE hash=? AND kind='refresh' AND (expires=0 OR expires>?)",
          )
          .get(digest(form.get("refresh_token") || ""), this.agents.now()) ||
        invalid("invalid_grant");
      const grant = this.validGrant(token.grant_id);
      if (grant.client !== form.get("client_id")) invalid("invalid_grant");
      if (
        form.has("scope") &&
        form.get("scope") !== JSON.parse(grant.scope).join(" ")
      )
        invalid("invalid_scope");
      if (token.used) {
        const retry = this.retryRefresh(form.get("refresh_token"), grant);
        if (retry) return retry;
        this.db
          .prepare("UPDATE remote_grants SET active=0 WHERE id=?")
          .run(grant.id);
        this.db
          .prepare("UPDATE agent_runs SET active=0 WHERE id=?")
          .run(grant.run);
        this.agents.record(grant.principal, "agent:refresh:replay", grant.id);
        return null;
      }
      this.db
        .prepare("UPDATE remote_tokens SET used=1 WHERE hash=?")
        .run(token.hash);
      const response = this.issue(grant);
      this.db
        .prepare("INSERT INTO remote_refresh_replays VALUES (?,?,?)")
        .run(
          token.hash,
          sealRefresh(form.get("refresh_token"), grant.id, response),
          this.agents.now() + refreshRetryMs,
        );
      this.agents.record(grant.principal, "agent:refresh", grant.id);
      return response;
    });
    return result || invalid("invalid_grant");
  }
  /** The application whose approved connection started this run, if one did. */
  clientName(run) {
    return (
      this.control
        .prepare(
          "SELECT c.name FROM remote_grants g JOIN remote_clients c ON c.id=g.client WHERE g.run=?",
        )
        .get(run)?.name ?? null
    );
  }
  revokeToken(form) {
    const row = this.db
      .prepare(
        "SELECT g.* FROM remote_tokens t JOIN remote_grants g ON g.id=t.grant_id WHERE t.hash=?",
      )
      .get(digest(form.get("token") || ""));
    if (row && row.client === form.get("client_id"))
      this.revoke(row.principal, row.id);
  }
  revoke(actor, id) {
    return this.control.transaction(() => {
      const isManager = this.control.role(actor) === "manager";
      const row =
        (isManager
          ? this.db.prepare("SELECT * FROM remote_grants WHERE id=?").get(id)
          : this.db
              .prepare("SELECT * FROM remote_grants WHERE id=? AND principal=?")
              .get(id, actor)) || invalid("access_denied", 403);
      this.db
        .prepare("UPDATE remote_grants SET active=0 WHERE id=?")
        .run(row.id);
      this.db.prepare("UPDATE agent_runs SET active=0 WHERE id=?").run(row.run);
      this.agents.record(actor, "agent:stop", row.run);
    });
  }
}
