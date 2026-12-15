import React, { useRef, useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import { Button, Badge, Field } from "./primitives.mjs";
import { Dialog, DialogContent, DialogTitle } from "./dialog.jsx";
import { Connections, ConnectForm } from "./agent-connections.jsx";
import { Definition, Icon } from "./agents.jsx";

const roles = {
  reader: "Read only",
  editor: "Read and edit",
  manager: "Manager",
};
const permissions = {
  invoke: "Use",
  configure: "Edit definition",
  "manage-access": "Manage access",
};
const provider = (identity) =>
  identity.issuer === "urn:agentic-wiki:local"
    ? "Wiki account"
    : identity.issuer === "https://accounts.google.com"
      ? "Google"
      : identity.issuer;
const identityText = (identity) =>
  `${provider(identity)} · ${identity.email || identity.subject}`;

function Person({ person, details = false }) {
  if (!person) return <span className="access-muted">Not recorded</span>;
  return (
    <div className="access-person">
      <span>
        {person.name}
        {!person.active && <small> (disabled)</small>}
      </span>
      {person.identities.map((i) => (
        <small key={`${i.issuer}:${i.subject}`}>
          {details ? identityText(i) : provider(i)}
        </small>
      ))}
    </div>
  );
}

function RoleOptions({ human = false }) {
  return (
    <>
      <option value="">None</option>
      <option value="reader">Read only</option>
      <option value="editor">Read and edit</option>
      {human && <option value="manager">Manager</option>}
    </>
  );
}

export function AccessApp({ initial }) {
  const [data, setData] = useState(initial);
  const [view, setView] = useState(
    ["#agents", "#groups", "#connections"].includes(location.hash)
      ? location.hash.slice(1)
      : "accounts",
  );
  const [selectedId, setSelectedId] = useState(initial.agents[0]?.id);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState("all");
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState("");
  const [accountKind, setAccountKind] = useState("agent");
  const [revoking, setRevoking] = useState(null);
  const [savedPerson, setSavedPerson] = useState(null);
  const [inviteLink, setInviteLink] = useState("");
  const detailHeading = useRef(null);
  const selected = data.agents.find((a) => a.id === selectedId);
  const people = data.principals.filter((p) => p.kind === "human");
  const visibleAgents = data.agents.filter(
    (a) =>
      (role === "all" || (a.role || "") === role) &&
      [a.name, a.creator?.name, a.owner?.name]
        .join(" ")
        .toLocaleLowerCase()
        .includes(query.toLocaleLowerCase()),
  );

  const accounts = data.principals.filter((p) =>
    [p.name, p.email, p.id, p.kind, p.role]
      .join(" ")
      .toLocaleLowerCase()
      .includes(filter.toLocaleLowerCase()),
  );
  function showAgent(id) {
    setView("agents");
    history.replaceState(null, "", "#agents");
    setQuery("");
    setRole("all");
    selectAgent(id);
  }
  function open(kind) {
    setError("");
    setNotice("");
    setDialog(kind);
  }

  async function mutate(
    url,
    fields,
    { message = "Changes saved.", close = false } = {},
  ) {
    setBusy(true);
    setError("");
    setNotice("");
    setSavedPerson(null);
    try {
      const me = await fetch("/api/me");
      if (!me.ok)
        throw new Error("Your session expired. Sign in again to continue.");
      const { csrf } = await me.json();
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wiki-Write": "1",
          "X-Wiki-CSRF": csrf,
        },
        body: JSON.stringify(fields),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || "Could not save changes.");
      // Retain a newly created invitation even if the directory refresh fails.
      if (url === "/api/access/invitations") setInviteLink(result.url);
      const refreshed = await fetch("/api/access");
      if (!refreshed.ok)
        throw new Error(
          "Saved, but the directory could not refresh. Reload this page.",
        );
      const directory = await refreshed.json();
      setData((current) => ({ ...current, ...directory }));
      if (url === "/api/agents" && fields.action === "create")
        showAgent(result.id);
      if (url === "/api/access/invitations") {
        setFilter("");
        setView("accounts");
        history.replaceState(null, "", "#accounts");
      }
      if (url === "/api/access") setSavedPerson(fields.principal);
      setNotice(message);
      if (close) setDialog(null);
      return true;
    } catch (e) {
      setError(e.message || "Could not save changes.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function selectAgent(id) {
    setSelectedId(id);
    setError("");
    setNotice("");
    // On a narrow screen the detail panel follows the list in document order.
    if (matchMedia("(max-width: 850px)").matches)
      requestAnimationFrame(() => detailHeading.current?.focus());
  }

  return (
    <div className="access-workspace">
      <header className="access-heading">
        <h1>Access</h1>
        {(view === "agents" || view === "accounts") && (
          <Button
            variant="primary"
            onClick={() => {
              setAccountKind("agent");
              open("create");
            }}
          >
            ＋ Add account
          </Button>
        )}
      </header>
      <Tabs.Root
        className="access-tabs"
        value={view}
        onValueChange={(next) => {
          setView(next);
          setError("");
          setNotice("");
          history.replaceState(null, "", `#${next}`);
        }}
      >
        <Tabs.List aria-label="Access directory">
          <Tabs.Tab value="accounts">Accounts</Tabs.Tab>
          <Tabs.Tab value="groups">Groups</Tabs.Tab>
          <Tabs.Tab value="agents">Agents</Tabs.Tab>
          <Tabs.Tab value="connections">
            Connections{" "}
            {(data.connections || []).length > 0 &&
              `(${data.connections.length})`}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="accounts">
          {inviteLink && (
            <div className="invite-account" role="status">
              <Field
                label="Private setup link"
                hint="Share it privately. This link expires in 24 hours. Grant wiki access separately."
              >
                <input
                  readOnly
                  value={inviteLink}
                  onFocus={(event) => event.target.select()}
                />
              </Field>
              <Button onClick={() => setInviteLink("")}>Dismiss</Button>
            </div>
          )}
          <div id="access" className="access-people">
            <div className="access-toolbar">
              <h2>People and agents</h2>
              <input
                type="search"
                aria-label="Search accounts"
                placeholder="Search accounts"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            {!accounts.length && (
              <p className="access-empty">No matching accounts.</p>
            )}
            {accounts.map((p) => (
              <form
                key={`${p.id}:${p.issuer}:${p.subject}`}
                onSubmit={(event) => {
                  event.preventDefault();
                  mutate("/api/access", {
                    principal: p.id,
                    role: new FormData(event.currentTarget).get("role") || null,
                  });
                }}
              >
                <div className="access-person">
                  <strong>
                    {p.name}
                    {!p.active && <small> (disabled)</small>}
                  </strong>
                  <small>
                    {p.kind === "human" && "Human · "}
                    {p.kind === "agent"
                      ? "Agent · " + p.id
                      : p.issuer === "urn:agentic-wiki:local"
                        ? `Wiki account · ${p.email}${p.local_ready ? "" : " · awaiting setup"}`
                        : `${provider(p)} · ${p.email || p.subject || p.id}`}
                    {p.effectiveRole && p.effectiveRole !== p.role
                      ? ` · Effective: ${roles[p.effectiveRole]}`
                      : ""}
                  </small>
                </div>
                <fieldset disabled={busy || !p.active}>
                  <select
                    key={p.role || "none"}
                    name="role"
                    aria-label={`${p.name} access`}
                    defaultValue={p.role || ""}
                  >
                    <RoleOptions human={p.kind === "human"} />
                  </select>
                  <Button type="submit">Save access</Button>
                </fieldset>
                {p.kind === "agent" && (
                  <Button disabled={busy} onClick={() => showAgent(p.id)}>
                    Manage
                  </Button>
                )}
                <Button
                  variant={p.active ? "danger" : "secondary"}
                  disabled={busy}
                  onClick={() =>
                    mutate(
                      "/api/access/principals",
                      { principal: p.id, active: !p.active },
                      {
                        message: p.active
                          ? `${p.name} disabled. Independent credentials of other accounts are unchanged.`
                          : `${p.name} re-enabled.`,
                      },
                    )
                  }
                >
                  {p.active ? "Disable" : "Re-enable"}
                </Button>
                <span role="status">{savedPerson === p.id ? "Saved" : ""}</span>
              </form>
            ))}
          </div>
        </Tabs.Panel>
        <Tabs.Panel value="groups">
          <section aria-label="Access groups">
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const f = Object.fromEntries(new FormData(form));
                if (
                  await mutate(
                    "/api/access/groups",
                    { action: "create", name: f.name, role: f.role || null },
                    { message: "Group created." },
                  )
                )
                  form.reset();
              }}
            >
              <fieldset disabled={busy}>
                <Field label="New group name">
                  <input
                    name="name"
                    required
                    maxLength={100}
                    placeholder="e.g. Engineering"
                  />
                </Field>
                <Field label="Wiki access">
                  <select name="role" defaultValue="reader">
                    <RoleOptions human />
                  </select>
                </Field>
                <Button type="submit" variant="primary">
                  Create group
                </Button>
              </fieldset>
            </form>
            {(data.groups || []).map((g) => (
              <section key={g.id} className="entry">
                <h3>{g.name}</h3>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    mutate(
                      "/api/access/groups",
                      {
                        action: "role",
                        group: g.id,
                        role:
                          new FormData(event.currentTarget).get("role") || null,
                      },
                      { message: `Updated ${g.name} role.` },
                    );
                  }}
                >
                  <fieldset disabled={busy}>
                    <select
                      key={g.role || "none"}
                      name="role"
                      defaultValue={g.role || ""}
                    >
                      <RoleOptions human />
                    </select>
                    <Button type="submit">Save role</Button>
                    <Button
                      variant="danger"
                      onClick={() =>
                        mutate(
                          "/api/access/groups",
                          { action: "delete", group: g.id },
                          { message: `Deleted ${g.name}.` },
                        )
                      }
                    >
                      Delete group
                    </Button>
                  </fieldset>
                </form>
                <ul className="access-grants">
                  {g.members.map((memberId) => {
                    const member = people.find((p) => p.id === memberId);
                    return (
                      <li key={memberId}>
                        <span>{member ? member.name : memberId}</span>
                        <Button
                          disabled={busy}
                          onClick={() =>
                            mutate("/api/access/groups", {
                              action: "member",
                              group: g.id,
                              principal: memberId,
                              member: false,
                            })
                          }
                        >
                          Remove
                        </Button>
                      </li>
                    );
                  })}
                </ul>
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    const principal = new FormData(event.currentTarget).get(
                      "principal",
                    );
                    if (principal)
                      mutate("/api/access/groups", {
                        action: "member",
                        group: g.id,
                        principal,
                        member: true,
                      });
                  }}
                >
                  <fieldset disabled={busy}>
                    <select name="principal" required defaultValue="">
                      <option value="" disabled>
                        Add member…
                      </option>
                      {people
                        .filter((p) => p.active && !g.members.includes(p.id))
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.email ? ` (${p.email})` : ""}
                          </option>
                        ))}
                    </select>
                    <Button type="submit">Add member</Button>
                  </fieldset>
                </form>
              </section>
            ))}
            {!(data.groups || []).length && (
              <p className="access-empty">No groups have been created.</p>
            )}
          </section>
        </Tabs.Panel>
        <Tabs.Panel value="agents">
          <div className="access-layout">
            <section className="access-directory" aria-label="All agents">
              <div className="access-toolbar">
                <h2>Agents</h2>
                <input
                  type="search"
                  aria-label="Search agents"
                  placeholder="Search agents"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <select
                  aria-label="Filter wiki access"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                >
                  <option value="all">All permissions</option>
                  <RoleOptions />
                </select>
              </div>
              <table className="access-agent-table">
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Created by</th>
                    <th scope="col">Wiki access</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleAgents.map((a) => (
                    <tr
                      key={a.id}
                      data-selected={a.id === selectedId || undefined}
                    >
                      <td>
                        <button
                          className="access-agent-select"
                          aria-pressed={a.id === selectedId}
                          onClick={() => selectAgent(a.id)}
                        >
                          <span className="access-agent-icon">
                            <Icon />
                          </span>
                          <span>
                            {a.name}
                            {!a.active && " (disabled)"}
                          </span>
                        </button>
                      </td>
                      <td>
                        {a.builtin ? "Built in" : <Person person={a.creator} />}
                      </td>
                      <td>{roles[a.role] || "None"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!visibleAgents.length && (
                <p className="access-empty">
                  {data.agents.length
                    ? "No agents match these filters."
                    : "No agents have been created."}
                </p>
              )}
            </section>
            {selected && (
              <aside
                className="access-detail"
                aria-label="Agent details"
                key={selected.id}
              >
                <h2 ref={detailHeading} tabIndex={-1}>
                  {selected.name}
                  {!selected.active && " (disabled)"}
                </h2>
                {!selected.builtin && (
                  <div className="access-identity">
                    <small>Agent ID</small>
                    <code>{selected.id}</code>
                  </div>
                )}
                {selected.builtin && (
                  <p className="access-muted">
                    Applications that people connect by signing in use this
                    agent. Each connection is limited to that person’s own wiki
                    access, and to the access set here.
                  </p>
                )}
                <dl className="access-metadata" hidden={selected.builtin}>
                  <div>
                    <dt>Created by</dt>
                    <dd>
                      <Person person={selected.creator} />
                    </dd>
                  </div>
                  <div>
                    <dt>Owner</dt>
                    <dd>
                      <Person person={selected.owner} />
                    </dd>
                  </div>
                </dl>
                {(selected.creator?.identities.length ||
                  selected.owner?.identities.length) > 0 && (
                  <details className="access-identities">
                    <summary>Account details</summary>
                    <dl>
                      <dt>Created by</dt>
                      <dd>
                        <Person person={selected.creator} details />
                      </dd>
                      <dt>Owner</dt>
                      <dd>
                        <Person person={selected.owner} details />
                      </dd>
                    </dl>
                  </details>
                )}
                <section>
                  <form
                    aria-label="Agent wiki access"
                    onSubmit={(event) => {
                      event.preventDefault();
                      mutate("/api/access", {
                        principal: selected.id,
                        role:
                          new FormData(event.currentTarget).get("role") || null,
                      });
                    }}
                  >
                    <fieldset disabled={busy || !selected.active}>
                      <Field label="Wiki access">
                        <select
                          key={selected.role || "none"}
                          name="role"
                          defaultValue={selected.role || ""}
                        >
                          <RoleOptions />
                        </select>
                      </Field>
                      <Button variant="primary" type="submit">
                        {busy ? "Saving…" : "Save"}
                      </Button>
                    </fieldset>
                  </form>
                </section>
                {!selected.builtin && (
                  <>
                    <Connections
                      agent={selected}
                      busy={busy}
                      open={open}
                      revoke={(c) => {
                        setRevoking(c);
                        open("revoke");
                      }}
                    />
                    <section>
                      <div className="access-section-heading">
                        <h3>Owner and shared access</h3>
                        {selected.manage && (
                          <Button onClick={() => open("share")}>
                            ＋ Add person
                          </Button>
                        )}
                      </div>
                      {selected.active && (
                        <Button
                          onClick={() => open("transfer")}
                          disabled={busy}
                        >
                          Transfer ownership
                        </Button>
                      )}
                      <ul className="access-grants">
                        {selected.owner && (
                          <li>
                            <Person person={selected.owner} />
                            <Badge>Owner</Badge>
                          </li>
                        )}
                        {selected.grants.map((g) => (
                          <li key={`${g.person?.id}:${g.permission}`}>
                            <Person person={g.person} />
                            <Badge>{permissions[g.permission]}</Badge>
                            {selected.manage && g.person?.active && (
                              <Button
                                disabled={busy}
                                aria-label={`Revoke ${permissions[g.permission]} from ${g.person.name}`}
                                onClick={() =>
                                  mutate("/api/agents", {
                                    action: "permission",
                                    agent: selected.id,
                                    principal: g.person.id,
                                    permission: g.permission,
                                    enabled: false,
                                  })
                                }
                              >
                                Revoke
                              </Button>
                            )}
                          </li>
                        ))}
                        {!selected.owner && !selected.grants.length && (
                          <li className="access-muted">
                            No people are recorded.
                          </li>
                        )}
                      </ul>
                    </section>
                    <section>
                      <h3>Enabled tools</h3>
                      {selected.builtin ? (
                        <p className="access-muted">
                          Every tool the connecting person’s wiki access allows.
                        </p>
                      ) : selected.tools === null ? (
                        <p className="access-muted">Not recorded</p>
                      ) : selected.tools.length ? (
                        <ul className="access-tools">
                          {selected.tools.map((tool) => (
                            <li key={tool}>
                              <code>{tool}</code>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="access-muted">None</p>
                      )}
                    </section>
                  </>
                )}
              </aside>
            )}
          </div>
        </Tabs.Panel>
        <Tabs.Panel value="connections">
          <section aria-label="Active remote MCP connections">
            {(data.connections || []).length ? (
              <table className="access-agent-table">
                <thead>
                  <tr>
                    <th scope="col">Person</th>
                    <th scope="col">Agent</th>
                    <th scope="col">Client</th>
                    <th scope="col">Scopes</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.connections.map((c) => (
                    <tr key={c.id}>
                      <td>{c.person_name}</td>
                      <td>{c.agent_name}</td>
                      <td>{c.client}</td>
                      <td>{(c.scope || []).join(" ")}</td>
                      <td>
                        <Button
                          variant="danger"
                          disabled={busy}
                          onClick={() =>
                            mutate(
                              "/api/access/connections",
                              { connection: c.id },
                              { message: "Connection disconnected." },
                            )
                          }
                        >
                          Disconnect
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="access-empty">No active remote MCP connections.</p>
            )}
          </section>
        </Tabs.Panel>
      </Tabs.Root>
      {!dialog && error && (
        <p role="alert" className="access-feedback">
          {error}
        </p>
      )}
      <p role="status" className="access-feedback">
        {!dialog && notice}
      </p>
      <Dialog
        open={!!dialog}
        onOpenChange={(value) => {
          if (!value && !busy) setDialog(null);
        }}
      >
        <DialogContent className="agent-dialog" closeLabel="Close dialog">
          <DialogTitle>
            {
              {
                create: "Add account",
                share: "Add person",
                connect: "Add connection",
                transfer: "Transfer ownership",
                revoke: "Revoke connection",
              }[dialog]
            }
          </DialogTitle>
          {dialog === "connect" && (
            <ConnectForm
              agent={selected}
              busy={busy}
              cancel={() => setDialog(null)}
              submit={(body) =>
                mutate("/api/access/agents", body, {
                  close: true,
                  message:
                    "Connection approved. Test it before retiring the previous key.",
                })
              }
            />
          )}
          {dialog === "revoke" && (
            <div>
              <p>
                Revoke {revoking.label || revoking.key} for {selected.name}?
                Active tokens for this key will stop working immediately.
                Reconnecting requires a new key.
              </p>
              <div className="agent-form-actions">
                <Button onClick={() => setDialog(null)}>Cancel</Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() =>
                    mutate(
                      "/api/access/agents",
                      {
                        action: "revoke-key",
                        agent: selected.id,
                        key: revoking.key,
                      },
                      { close: true, message: "Key revoked." },
                    )
                  }
                >
                  Revoke connection
                </Button>
              </div>
            </div>
          )}
          {dialog === "transfer" && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                mutate(
                  "/api/access/agents",
                  {
                    action: "transfer",
                    agent: selected.id,
                    owner: new FormData(event.currentTarget).get("owner"),
                    expectedOwner: selected.owner?.id,
                  },
                  { close: true, message: "Ownership transferred." },
                );
              }}
            >
              <fieldset disabled={busy}>
                <p>
                  Transfer {selected.name} from {selected.owner?.name}.
                  Independent keys stay active. Existing personal connections
                  and separately shared permissions remain until revoked.
                </p>
                <Field label="New owner">
                  <select name="owner" required defaultValue="">
                    <option value="" disabled>
                      Choose a person
                    </option>
                    {people
                      .filter((p) => p.active && p.id !== selected.owner?.id)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {identityText(p)}
                        </option>
                      ))}
                  </select>
                </Field>
                <div className="agent-form-actions">
                  <Button onClick={() => setDialog(null)}>Cancel</Button>
                  <Button type="submit" variant="primary">
                    Transfer ownership
                  </Button>
                </div>
              </fieldset>
            </form>
          )}
          {dialog === "create" && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const f = Object.fromEntries(new FormData(event.currentTarget));
                if (accountKind === "human") {
                  mutate(
                    "/api/access/invitations",
                    { name: f.name, email: f.email },
                    {
                      close: true,
                      message:
                        "Setup link created. Share privately and grant access separately.",
                    },
                  );
                  return;
                }
                mutate(
                  "/api/agents",
                  {
                    action: "create",
                    role: f.role || null,
                    name: f.name,
                    definition: {
                      instructions: f.instructions,
                      tools: f.tools
                        .split(/\r?\n/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                  },
                  {
                    close: true,
                    message: "Agent created.",
                  },
                );
              }}
            >
              <fieldset disabled={busy}>
                <Field label="Account type">
                  <select
                    value={accountKind}
                    onChange={(e) => setAccountKind(e.target.value)}
                  >
                    <option value="agent">Agent</option>
                    <option value="human">Human</option>
                  </select>
                </Field>
                {accountKind === "human" && !data.localLogin ? (
                  <p>
                    Ask the person to sign in with the configured identity
                    provider. Their account will appear here so you can grant
                    access.
                  </p>
                ) : (
                  <>
                    <Field label="Name">
                      <input name="name" required maxLength={200} />
                    </Field>
                    {accountKind === "agent" ? (
                      <>
                        <Field label="Wiki access">
                          <select name="role" defaultValue="reader">
                            <RoleOptions />
                          </select>
                        </Field>
                        <details>
                          <summary>Instructions and enabled tools</summary>
                          <Definition
                            config={{
                              instructions:
                                "Use the wiki within the approved permissions.",
                              tools: data.toolNames,
                            }}
                            toolNames={data.toolNames}
                          />
                        </details>
                      </>
                    ) : (
                      <Field label="Email">
                        <input
                          name="email"
                          type="email"
                          required
                          maxLength={254}
                        />
                      </Field>
                    )}
                  </>
                )}
                <div className="agent-form-actions">
                  <Button onClick={() => setDialog(null)}>Cancel</Button>
                  {(accountKind === "agent" || data.localLogin) && (
                    <Button variant="primary" type="submit">
                      {accountKind === "agent"
                        ? "Create agent"
                        : "Create setup link"}
                    </Button>
                  )}
                </div>
              </fieldset>
            </form>
          )}
          {dialog === "share" && selected?.manage && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                mutate(
                  "/api/agents",
                  {
                    action: "permission",
                    agent: selected.id,
                    ...Object.fromEntries(new FormData(event.currentTarget)),
                    enabled: true,
                  },
                  { close: true },
                );
              }}
            >
              <fieldset disabled={busy}>
                <Field label="Person">
                  <select name="principal" required defaultValue="">
                    <option value="" disabled>
                      Choose a person
                    </option>
                    {people.map((p) => (
                      <option
                        key={`${p.id}:${p.issuer}:${p.subject}`}
                        value={p.id}
                      >
                        {p.name} — {identityText(p)}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Permission">
                  <select name="permission">
                    <option value="invoke">Use agent</option>
                    <option value="configure">Edit definition</option>
                    <option value="manage-access">Manage access</option>
                  </select>
                </Field>
                <div className="agent-form-actions">
                  <Button onClick={() => setDialog(null)}>Cancel</Button>
                  <Button variant="primary" type="submit">
                    Grant permission
                  </Button>
                </div>
              </fieldset>
            </form>
          )}
          {error && (
            <p role="alert" className="access-feedback">
              {error}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
