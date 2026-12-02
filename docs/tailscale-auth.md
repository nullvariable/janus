# Optional Tailscale identity authentication

`mattermost-channel` keeps its stdio MCP transport and can additionally expose the
same five tools and instructions at `https://<node DNS name>:<port>/mcp`. Clients
use Streamable HTTP (including SSE notifications). Tailnet identity replaces an
inbound bearer token. The existing Mattermost bot token is still required.

Two independent switches enable inbound client authentication (`LISTEN`) and
outbound Mattermost device authentication (`EXPECT_MM_DEVICE`). Neither is
implicitly enabled by an auth key. With no `MATTERMOST_TSNET_*` variables set,
the optional modules are not imported: no child, LocalAPI call, proxy, listener,
or Tailscale dependency is used. Existing Mattermost sender access rules still
apply independently of this MCP client allowlist.

## Locked environment contract (TypeScript / Go / Roc)

Values come from the existing environment/state-directory `.env` loader; process
environment wins. All TSNET values are trimmed. **Unset and empty differ**: any
explicitly empty TSNET variable fails startup. Unknown `MATTERMOST_TSNET_*` names
also fail startup, to catch misspelled security settings. A nonempty TSNET
configuration must enable at least one half. Errors never echo the auth key.

| Variable | Default | Exact meaning |
| --- | --- | --- |
| `MATTERMOST_TSNET_AUTHKEY` | unset | Required for either half, including restarts with saved state; must start with `tskey-`. Supply an ephemeral-device enrollment key. Validity, expiry, reuse and ephemeral status are enforced by the control plane, not inferred from the string. |
| `MATTERMOST_TSNET_LISTEN` | unset | Enables inbound HTTPS MCP serving. Syntax is `:<decimal port>`, port 1–65535; no host binding or URL. Example `:8443`. Stdio remains available. |
| `MATTERMOST_TSNET_ALLOW` | unset | Required and nonempty with `LISTEN`; invalid without `LISTEN`. Comma-separated OR rules below. No implicit allow-all. |
| `MATTERMOST_TSNET_HOSTNAME` | `mattermost-mcp-<first 8 characters of MATTERMOST_CHANNEL_ID>` | Child node hostname. ASCII letters/digits/hyphens, beginning and ending with a letter/digit. Tailscale may disambiguate its DNS name on collision. |
| `MATTERMOST_TSNET_STATE_DIR` | `<effective MATTERMOST_STATE_DIR>/tsnet` | Private persistent node state directory. The existing effective Mattermost state default is `~/.claude/channels/mattermost`. Relative overrides resolve against the process working directory. One active process per directory. |
| `MATTERMOST_TSNET_EXPECT_MM_DEVICE` | unset | Enables service authentication. Exact WhoIs `Node.Hostinfo.Hostname`, case-insensitive, ignoring one terminal dot. This is the device hostname, not necessarily its MagicDNS FQDN. Requires an HTTPS `MATTERMOST_URL` without embedded credentials. |
| `MATTERMOST_TSNET_CONTROL_URL` | unset | Optional HTTP(S) control-plane URL passed to `tailscale up --login-server`. No embedded credentials or fragment. Unset uses Tailscale's default control plane. Intended for test/custom control planes; it does not disable identity checks. |

`ALLOW` rules are trimmed individually; empty entries (including a trailing comma)
and unrecognized syntax fail startup. Matching is OR, never substring matching:

- `user:agent@example.invalid`: exact, case-sensitive WhoIs `UserProfile.LoginName`.
  Only untagged nodes can match user rules. Tagged nodes represent tags rather
  than their enrolling user's authority.
- `tag:agents`: exact entry in WhoIs `Node.Tags`. The entire rule is the tag;
  **do not** write `tag:tag:agents`.
- `device:mm-device`: exact `Node.Hostinfo.Hostname`, case-insensitive. Device
  rules accept hostname characters, not wildcards, ports or URLs.
- `*`: any successfully identified tailnet device, including shared devices
  visible through Tailscale Serve. It is an explicit broad authorization choice.

WhoIs must return a nonempty `Node.StableID` and device hostname, with well-formed
string tags if present. Failure, missing identity, malformed JSON, timeout and
unknown address always deny and log, even for `*`. Sessions are bound to the
stable device ID; a session ID is not an authentication credential. Every HTTP
request is authenticated again before reaching MCP. Browser `Origin` headers
are refused. The MCP endpoint is `/mcp`; no other backend endpoint is exposed.

## Mechanism decision and investigation

This implementation uses **a child `tailscaled` in userspace networking mode**,
plus the matching `tailscale` CLI for lifecycle/Serve. WhoIs and status use direct
Bun HTTP over the child's Unix LocalAPI socket; outbound TCP uses LocalAPI's
`ts-dial` upgrade. No CLI WhoIs JSON is parsed and no npm Tailscale wrapper is
installed. The official daemon owns WireGuard, peer discovery, certificates and
control-plane compatibility. The application owns the small identity policy and
transport adapters, which can be tested without a live tailnet.

Investigation on 2026-12-02:

- The literal [npm `tsnode` registry endpoint](https://registry.npmjs.org/tsnode)
  returned 404. [`tsnet`](https://registry.npmjs.org/tsnet) has only version 1.0.0,
  published in 2018, and no README or repository metadata; it does not provide
  a verifiable maintained Tailscale API.
- A current unofficial alternative is
  [`@nostr-agx/tailscale`](https://registry.npmjs.org/@nostr-agx/tailscale), version
  0.7.1 published 2026-11-24. Its documented `startBundledTailscale` and
  `startTailscaleRelayProxy` APIs launch a bundled Go tsnet sidecar and return a
  SOCKS proxy and stop handle. It is recently published, but its public README
  documents outbound relay routing, not an inbound listener or WhoIs interface.
  Adopting it would still require additional integration for both identity paths
  and introduce bundled binary/platform dependencies. It was inspected, not
  installed or tailnet-tested; long-term maintenance is not established here.
- [`@tailscale/connect`](https://github.com/tailscale/tailscale/tree/main/cmd/tsconnect)
  is a WASM client package, not an official TypeScript tsnet server API. The
  [official tsnet embedding API](https://tailscale.com/docs/features/tsnet) is Go.

Protocol references:
[userspace networking](https://tailscale.com/docs/concepts/userspace-networking),
[Serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve),
[LocalAPI WhoIs and UserDial implementation](https://github.com/tailscale/tailscale/blob/main/client/local/local.go),
[Serve forwarded-header implementation](https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go).
These links describe upstream behavior; the implementation was developed with
Bun 1.3.12 and CLI help from Tailscale 1.104.5. Bun >=1.3.6 is needed for the
[WebSocket proxy option](https://bun.sh/blog/bun-v1.3.6), and MCP SDK >=1.29.0 is
required for the Web Standard HTTP transport used here. Use matching, supported
`tailscale`/`tailscaled` binaries on PATH. This Unix-socket implementation targets
Linux/Unix deployments, not Windows named pipes.

## Deployment and lifecycle

Provide a unique state directory for each server process/channel and a private
container or trusted local host. The runtime creates/chmods the directory to
0700 and obtains an exclusive `owner.lock` directory. The exact child command is:

```text
tailscaled --tun=userspace-networking \
  --state=<state-dir>/tailscaled.state --statedir=<state-dir> \
  --socket=<state-dir>/tailscaled.sock --port=0 --no-logs-no-support
```

`--tun=userspace-networking` is the actual supported flag value (not `userspace`).
No TUN device, host DNS mutation, or host daemon/socket is used. The child gets a
minimal environment with PATH and HOME/cache paths inside its state directory;
Mattermost credentials are not forwarded. Daemon/CLI output is suppressed to
avoid logging credentials, control-plane login URLs, or topology; failures have
sanitized application diagnostics. Log uploads are disabled for this child.

After LocalAPI readiness, the server clears saved Serve/Funnel configuration
using `tailscale --socket=<socket> serve reset`, then joins. Reset failure is
tolerated only if `tailscaled.state` was absent before launching the child: a
fresh node has no persisted routes and reset may fail because it has no network
map yet. If that state file already existed, reset failure is fatal, preserving
stale-route cleanup on restart (even if a prior join was incomplete).

The join command is:

```text
tailscale --socket=<socket> up \
  --auth-key=file:<private-temporary-key-file> \
  --hostname=<hostname> --accept-dns=false --timeout=30s \
  [--login-server=<control-url>]
```

The auth key is written with mode 0600 inside a private temporary subdirectory
of the state directory, never placed in argv, and removed after the command,
including failure. CLI operations are killed after 35 seconds. Persist state to
reuse the node's identity; do not share it between concurrent processes. Normal
SIGINT/SIGTERM and startup failures close listeners/proxies, terminate the child
(with a three-second kill fallback), and release the lock. Unexpected child exit
terminates the bridge rather than falling back to unauthenticated networking.
After SIGKILL or a crash, verify no child still owns the state before manually
removing a stale `owner.lock` and any leftover `join-*` directory. A supervisor
should terminate the entire process group on forced shutdown. Persisted daemon
state can resume networking before the startup reset runs; after an unclean stop,
clear saved Serve routes with the isolated daemon before reusing its namespace.
This is another reason not to share the loopback namespace with untrusted services.

When `LISTEN` is enabled, the runtime binds the MCP backend to an ephemeral
**127.0.0.1-only** port and runs:

```text
tailscale --socket=<socket> serve --bg --https=<listen-port> http://127.0.0.1:<backend-port>
```

Enable tailnet HTTPS/certificate provisioning and ACL access to that port before
starting. Enabling Serve with `serve --bg` always fails startup on error; only
the pre-join reset has the fresh-state exception above. There is no public HTTP fallback or
Funnel activation. Clients connect using the child's actual MagicDNS name and
`/mcp`, not the local backend port. The backend begins serving after Mattermost
startup succeeds. Stdio and remote MCP sessions share tool handlers, configured
channel, instructions and inbound notifications. Existing tmux-injection routing
still takes precedence when configured.

A placeholder-only inbound configuration:

```sh
export MATTERMOST_TSNET_AUTHKEY=tskey-auth-PLACEHOLDER
export MATTERMOST_TSNET_LISTEN=:8443
export MATTERMOST_TSNET_ALLOW='tag:agents,device:workstation'
export MATTERMOST_TSNET_HOSTNAME=mattermost-mcp
# Also set the usual MATTERMOST_URL, MATTERMOST_BOT_TOKEN and MATTERMOST_CHANNEL_ID.
bun mattermost-channel/server.ts
```

Add `MATTERMOST_TSNET_EXPECT_MM_DEVICE=mm-device` to enable outbound verification,
or omit LISTEN/ALLOW and set only AUTHKEY/EXPECT_MM_DEVICE for service-only mode.
Keep real secrets in deployment secret storage, never committed examples.

## Forwarded-address trust boundary

Tailscale Serve overwrites `X-Forwarded-For` with its connection's source IP
(`addProxyForwardedHeaders` in the linked upstream source). The backend accepts
only a single literal IPv4/IPv6 address, not a forwarded chain or a hostname,
and looks it up through **the same child node's** WhoIs API. It does not trust
caller-supplied user/tag headers. A remote caller cannot override the address
that Serve supplies.

Loopback binding prevents remote clients from bypassing Serve, but **loopback
is not a security boundary against other local users/processes**. A local process
could forge that header; same-user/root processes can also access LocalAPI and
state. Run this in a dedicated container/network namespace or on a trusted host.
Never expose or forward the backend port through another proxy. Verify header
overwrite behavior when upgrading the deployed Tailscale version. No local
bearer token is introduced by this feature.

## Outbound service verification

Service authentication requires HTTPS, retaining normal CA and hostname
validation. The URL host must uniquely resolve in the child's authenticated
peer netmap: exact tailnet IP, complete MagicDNS name (case-insensitive, terminal
dot ignored), or unambiguous short MagicDNS name. Arbitrary DNS aliases, public
hosts, subnet-router destinations and service VIPs are intentionally unsupported.

At startup the selected peer IP is WhoIs-checked against EXPECT_MM_DEVICE. Its
stable node ID and IP are pinned for the process lifetime. All Mattermost REST
requests and WSS connections then use a loopback CONNECT proxy that accepts only
the original URL authority. On every new tunnel it checks WhoIs, dials the pinned
IP via the child's LocalAPI, and checks WhoIs again before releasing application
bytes. This avoids checking one DNS answer and sending the bot token to another.
The URL/TLS name remains unchanged. REST redirects are rejected. Reconnects
repeat the verification; failure logs and refuses the connection, without a
direct-network fallback. Existing TLS connections remain bound to their peer.

**A hostname is not an immutable device credential.** This contract detects a
stale/reassigned destination whose WhoIs hostname differs, and detects stable-ID
replacement during a process lifetime. An administrator or authorized actor able
to enroll another device with the same Hostinfo hostname can satisfy the initial
hostname check after restart. This feature does not claim persistent enrollment
ID pinning. Tailnet admission, ACLs and normal HTTPS authentication remain part
of the trust model. Device allowlist rules have the same naming limitation.

## Validation and operational limits

Run `cd mattermost-channel && bun test`. No test needs a live tailnet. Tests cover
policy/config failure paths, a fake Unix LocalAPI, TCP upgrade, session ownership,
HTTPS/WSS proxy transport, child process cleanup using fake executables, and
byte-for-byte stdio initialize/tools output against `git show main` with disabled
optional-import traps. Tests need Bun, git (with a `main` ref), and OpenSSL; scratch
files are created under `mattermost-channel` and removed. The original 27 tests
remain unchanged.

A real deployment still needs a smoke test: enroll with a deployment key; confirm
an allowed caller can initialize/list all five tools and receive notifications;
confirm a disallowed device and spoofed forwarded header cannot attach; confirm
correct expected-device service access; change the expectation and confirm failure
before Mattermost credentials are sent; restart with saved state; stop the process
and confirm the child and listeners disappear. No live enrollment, certificate
issuance, ACL enforcement or control-plane interoperability was exercised here.

Single-use/exhausted/revoked keys cannot enroll new state. Existing valid state
may reconnect without redeeming the key again, but expired/deleted ephemeral
nodes may require fresh enrollment. Persistent files do not prevent the control
plane from garbage-collecting an offline ephemeral node. The runtime does not
mint/refresh keys or retry enrollment indefinitely.

There is a 1 MiB HTTP request limit and a 128-session cap. Clients should DELETE
their MCP session when finished; abandoned sessions currently require restart to
reclaim. There is no SSE replay store or session persistence. Identity is checked
on each inbound request, not continuously during an already-open SSE stream;
revocation may therefore require closing active sessions/restarting. These limits
and Unix process supervision are implementation details, not additional env vars.
