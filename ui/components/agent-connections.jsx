import React, { useState, useRef } from "react";
import {
  publicRegistration,
  thumbprintInput,
} from "../../src/agent-registration.mjs";
import { Button, Field } from "./primitives.mjs";

const date = (ms) => new Date(ms).toLocaleString();
const permissions = (scope) =>
  scope[0].actions
    .map(
      (a) =>
        ({
          read: "Read articles",
          write: "Edit articles",
          trace: "Read conversations",
        })[a],
    )
    .join(" · ");
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

export function Connections({ agent, busy, open, revoke }) {
  return (
    <section>
      <div className="access-section-heading">
        <h3>Agent connections</h3>
        {agent.active && agent.role && (
          <Button disabled={busy} onClick={() => open("connect")}>
            Add connection
          </Button>
        )}
      </div>
      {!agent.connections.length && (
        <p className="access-muted">
          {!agent.role
            ? "Grant wiki access before connecting a runtime."
            : "No machines connected."}
        </p>
      )}
      {agent.connections.map((c) => {
        const status = !c.active
          ? "Revoked"
          : c.expires && c.expires <= Date.now()
            ? "Expired"
            : !agent.active
              ? "Disabled"
              : c.mode === "delegated"
                ? "Delegated"
                : "Independent";
        return (
          <div key={c.key} className="access-installation">
            <strong>{c.label || c.key}</strong>
            <small>
              {status} ·{" "}
              {c.expires ? "Expires " + date(c.expires) : "Until revoked"}
            </small>
            <small>{permissions(c.scope)}</small>
            <small>
              {c.lastRun
                ? "Last run started " + date(c.lastRun)
                : "No runs yet"}
            </small>
            <details>
              <summary>Key details</summary>
              <small>Key ID</small>
              <code>{c.key}</code>
              <small>SHA-256 fingerprint</small>
              <code>{c.fingerprint}</code>
            </details>
            {c.active && (
              <Button
                disabled={busy}
                variant="danger"
                onClick={() => revoke(c)}
              >
                Revoke key
              </Button>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function ConnectForm({ agent, busy, submit, cancel }) {
  const [request, setRequest] = useState(null);
  const [error, setError] = useState("");
  const [trace, setTrace] = useState(false);
  const [write, setWrite] = useState(agent.role === "editor");
  const scope =
    "wiki:read" + (write ? " wiki:write" : "") + (trace ? " wiki:trace" : "");
  const command =
    "node scripts/agent-keygen.mjs ./" +
    agent.id +
    "-connection.json --origin " +
    quote(location.origin) +
    " --name " +
    quote(agent.name) +
    " --agent " +
    quote(agent.id) +
    " --role " +
    agent.role +
    " --scope " +
    quote(scope) +
    " --until-revoked";
  const [copied, setCopied] = useState(false);
  const selection = useRef(0);
  async function choose(file) {
    const current = ++selection.current;
    setError("");
    setRequest(null);
    if (!file) return;
    try {
      if (file.size > 32768) throw Error();
      const registration = publicRegistration(
        JSON.parse(await file.text()),
        agent.id,
      );
      if (
        registration.expiresAt &&
        Date.parse(registration.expiresAt) <= Date.now()
      )
        throw Error();
      const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(thumbprintInput(registration.publicKey)),
      );
      const fingerprint = btoa(String.fromCharCode(...new Uint8Array(hash)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      if (current === selection.current)
        setRequest({ registration, fingerprint });
    } catch {
      if (current === selection.current)
        setError(
          "Choose an unexpired .public.json file generated for this agent. Keep the private key and client profile on the machine.",
        );
    }
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (request)
          submit({
            action: "connect",
            agent: agent.id,
            label: new FormData(event.currentTarget).get("label"),
            registration: request.registration,
          });
      }}
    >
      <fieldset disabled={busy} className="access-pair">
        <p>
          Connect a machine as <strong>{agent.name}</strong>. To rotate a key,
          add the replacement, test it, then revoke the old key.
        </p>
        <details>
          <summary>Generate a registration on the machine</summary>
          <p>
            Run from the wiki package. Choose a fresh output filename for each
            installation. Keep the private key and profile there.
          </p>
          {agent.role === "editor" && (
            <div onChange={() => setCopied(false)}>
              <label>
                <input
                  type="checkbox"
                  checked={write}
                  onChange={(e) => setWrite(e.target.checked)}
                />{" "}
                Edit articles
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={trace}
                  onChange={(e) => setTrace(e.target.checked)}
                />{" "}
                Read original conversations
              </label>
            </div>
          )}
          <code>{command}</code>
          <Button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(command);
                setCopied(true);
              } catch {
                setError("Copy the command manually.");
              }
            }}
          >
            {copied ? "Copied" : "Copy command"}
          </Button>
        </details>
        <Field label="Connection name">
          <input
            name="label"
            required
            maxLength={100}
            placeholder="e.g. Editorial worker"
          />
        </Field>
        <Field
          label="Public registration"
          hint="Choose the .public.json file only."
        >
          <input
            type="file"
            accept=".json"
            required
            onChange={(e) => choose(e.target.files[0])}
          />
        </Field>
        {error && <p role="alert">{error}</p>}
        {request && (
          <div className="access-installation">
            <strong>{permissions(request.registration.scope)}</strong>
            <span>
              {request.registration.expiresAt
                ? "Expires " + date(request.registration.expiresAt)
                : "Until revoked"}
            </span>
            <small>
              Check this fingerprint against the machine before approving.
            </small>
            <code>{request.fingerprint}</code>
          </div>
        )}
        <div className="agent-form-actions">
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!request}>
            Approve connection
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
