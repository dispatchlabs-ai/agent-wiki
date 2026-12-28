# Connect an account

For a personal client, enter the HTTPS `/mcp` address, sign in, review the scopes and approve. The application stays within the person's current access. Disconnect it from **Agents → Your connections**.

For an independent service, give each named agent its own account. Each machine has a separate key. A manager can change roles, transfer administration and replace or revoke keys on the running wiki.

## Connect an independent machine

1. In **Access → Accounts → Add account**, choose **Agent**, name it and select a role. Review the enabled tools. Open **Manage → Add connection** for the account.
2. On the machine that will use the connection, run the command provided by the dialog from an installed wiki checkout. For example, replace the origin and ID below with the values from your wiki.

   ```sh
   node scripts/agent-keygen.mjs /private/writer.json \
     --origin https://wiki.example.org --agent AGENT_ID --name Writer \
     --role editor --scope 'wiki:read wiki:write' --until-revoked
   ```

   This generates a private key, a local connection profile, and a public registration. Keep the key and profile on the machine. You can use `--days 90` instead of `--until-revoked`. Request `wiki:trace` only for authorized evidence access.

3. Give the manager only `writer.public.json`. In **Add connection**, label the installation, select that file, compare the displayed fingerprint with the one printed by the machine and review the permissions and expiry before approving. The file cannot change the agent's role or definition.
4. Verify on the machine with `node scripts/agent-mcp.mjs /private/writer.json --check`. To use stdio MCP, launch that command without `--check`. The client signs each token request locally. It renews short-lived tokens on demand.

## Present part of the wiki separately

An agent may use past sessions more readily when they are not among the article tools. Copy its connection profile and add a name, instructions and the tools to show. The new profile can reuse the same key and request a narrower scope.

```json
{
  "scope": "wiki:trace",
  "name": "traces",
  "instructions": "Past agent sessions. Search here to learn what actually happened.",
  "tools": {
    "search": "wiki.traceSearch",
    "read": "wiki.trace",
    "list": "wiki.traces",
    "file": "wiki.file"
  }
}
```

These are the added fields; keep the others from the original profile. `tools` maps each new name to a wiki tool and hides the rest. `instructions` is required with `tools`. It is a presentation choice, not a permission: `scope` and the agent's role still decide what the server allows. The client refuses to start if a named tool is unavailable to the agent.

## Rotate, transfer or disconnect

Generate a new pair at a fresh filename with the **same agent ID**. Approve the new registration, test it, switch the runtime to the new profile and confirm access. Revoke the old key only after the switch. Revocation also blocks outstanding tokens for that key. A revoked key cannot be reactivated through this flow.

Transfer ownership to another active person under **Manage**. Existing browser grants and delegated access retain the permissions they need until revoked. Disabling a person ends that person's sessions, approvals and delegated access. Independent machines continue operating. Disable the agent to stop all its runs. Revoke individual keys to retire them permanently.

## Routine administration

Use **Access → Accounts** on the running service for account creation, key approval, transfer and revocation. Keep direct storage tools for initial setup and offline recovery. Software upgrades do not require new keys, new client IDs or a second approval.

- Give each independently managed workload its own agent. Use separate keys and labels for each installation. Grant only the role and tools needed. Check the available tools from that installation before putting it into use.
- When a person leaves, inventory their installations first. Transfer continuing workloads to an active owner and rotate keys the departing person could access. Revoke keys on their devices and disable retired agents. Disable the person and confirm their sessions and delegated access have ended. Verify both the denial and the continuing workloads.
- On an unexpected authorization failure, check account status, scope, key expiry and revocation. Never bypass a denial by silently registering a new installation.

## Manager CLI and HTTP

The CLI requires a human manager session, available through `login --url URL --email EMAIL --password-stdin` when local login is enabled. For federated sign-in, use the browser. Application OAuth grants and machine tokens cannot administer accounts.

```sh
node bin/wiki.mjs accounts --json
node bin/wiki.mjs create-agent --file account.json
node bin/wiki.mjs connect-agent AGENT_ID --file writer.public.json --label "Editorial worker"
node bin/wiki.mjs transfer-agent AGENT_ID --owner PERSON_ID
node bin/wiki.mjs revoke-key AGENT_ID --key OLD_KEY_ID
```

An example `account.json` for an independent writer follows.

```json
{
  "name": "Writer",
  "role": "editor",
  "definition": {
    "instructions": "Maintain approved articles.",
    "tools": ["wiki.search", "wiki.read", "wiki.history", "wiki.edit"]
  }
}
```

The manager directory is available at `GET /api/access`. Session-authenticated requests to `POST /api/access/agents` require the configured Origin and the session's CSRF header. See `/api/openapi.json` for request bodies. Repeating an identical active registration is safe. If a response is lost, check the directory for the key ID and fingerprint before rotating.

## Upgrade existing installations

Keep the control database, origin and saved profiles in place during the normal software upgrade. Existing OAuth grants keep their original agent and tool restrictions. An installation with `WIKI_OAUTH_DEFAULT_AGENT` keeps using it for new approvals. Other new approvals use a built-in connection account bounded by both the approving person and the approved scopes. No client re-enrollment or change of MCP address is required.

Before upgrading, verify a current backup and inventory independent keys, including those on personal devices. Drain in-flight writes and token refreshes before replacing the single writer. After startup, verify a saved session, an existing application through a token renewal, and an existing machine through a read and an attributed edit. Compare the tools available before and after. Test new approvals separately. The `wiki:write` scope includes article deletion.

### Startup checks

Allow time for a full Git integrity check and search index rebuild on the site's actual storage. The service health grace period and the container's initial check period are separate settings. Check both in the deployed infrastructure. An application image update does not change a pinned infrastructure module. Preserve longer site-specific grace periods.

For a planned replacement, stage the verified image. Run `agent-wiki prepare-startup --root /data` from that image while the current server remains online, with read-only content and a writable private `/data/search`. No network or control database is required. Set `WIKI_DATABASE=/data/search/wiki.sqlite3` on the serving container to reuse the projection. If Git changes, repeat preparation or allow full verification at startup. Never share the writer role between two servers. Check health, image identity and an authenticated read before declaring success.

### Returning to 0.12.0

Keep the previous image and current data. Stop the new server before starting the previous one. A pre-upgrade machine key with its original active owner can start a fresh run on 0.12.0. Restart that machine’s MCP client if its run began on the newer server. The older server can reject newly registered keys and transferred installations, and lacks support for the built-in application’s tool selection. Prefer a forward fix once these features are in use. Avoid restoring a stale control database to change versions. It can undo revocations and discard rotated credentials.
