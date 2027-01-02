# Security — OWASP Docker Security

Implementation of the [OWASP Docker Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html).
The container rules are implemented identically in `docker-compose.yml` **and**
`docker-compose.ghcr.yml`, mirrored by the Kubernetes manifests (`k8s/`) and
the Helm chart defaults (`helm/pikdame/values.yaml`), and verified in CI
(`docker-smoke`) by booting the fully hardened configuration on every PR.

## Implemented in this repository

| OWASP rule | Implementation |
| --- | --- |
| #1 Protect the daemon socket | No `docker.sock` mount, the daemon is never exposed |
| #2 No root inside the container | `USER pikdame` in the Dockerfile (unprivileged user, own group) |
| #3 Limit capabilities | `cap_drop: ALL` — the server needs no capability at all |
| #4 No privilege escalation | `no-new-privileges:true` + explicit AppArmor profile `docker-default` |
| #6 Limit resources | CPU/RAM limits, `pids: 256` (fork-bomb guard), `ulimits.nofile 4096`, `restart: unless-stopped` |
| #7 Read-only filesystem | `read_only: true`; writable only the `data/` volume + `/tmp` as tmpfs (`noexec,nosuid,16m`) |
| #8 Vulnerability scanning | CI job `docker-security`: Trivy (fails from HIGH, fixable CVEs); CI job `dependency-check` fails on any outdated npm package, and Dependabot raises weekly update PRs for npm, Docker base images and Actions (`dependabot-auto.yml` adds the changelog fragment and auto-merges minor/patch once every check is green; majors wait for a reviewer) |
| #10 Logging | json-file with rotation (10 MB × 3), the app logs to stdout |
| #11 Dockerfile linting | CI job `docker-security`: hadolint |

Further building blocks: Debian slim base image (OS security updates applied at
build time, unused native binaries removed) with a pinned Node major
version (CI enforces Dockerfile Node == CI Node), npm/corepack removed from
the final image (smaller attack surface), `tini` as PID 1, healthcheck
against `/healthz`, registry pulls exclusively from GHCR with versioned tags
and OCI labels (version + revision traceable).

## Provisioned host hardening (`terraform/`)

The Hetzner setup in `terraform/` brings the host up hardened by default:
a **cloud firewall** that only allows SSH, 80, 443 and ICMP — it sits in
front of the host and therefore also covers Docker-published ports that a
host firewall such as ufw would bypass; **key-only SSH** (password and
keyboard-interactive authentication disabled, root by key only,
`MaxAuthTries 3`); **fail2ban** on the systemd journal (5 failures in
10 minutes earn a one-hour ban — the journal backend matters because the
Ubuntu cloud image may ship without rsyslog and a file-based jail would
silently never match); and **unattended security upgrades**. The Dockge
management UI is deliberately not exposed — port 5001 stays closed and is
reached through an SSH tunnel.

## Host responsibilities (not enforceable via compose)

- **Keep Docker & host up to date** (rule #0) — regular engine and kernel updates.
- Consider **rootless mode** (rule #12): <https://docs.docker.com/engine/security/rootless/>
- **Never open the TCP Docker socket** (`-H tcp://…`), never mount the socket into containers.
- Optional: run [Docker Bench for Security](https://github.com/docker/docker-bench-security) against the host.
- On SELinux hosts (Fedora/RHEL): comment out the `apparmor=docker-default`
  line in the compose files — SELinux plays the same role there.

## Application-level hardening (excerpt)

Passwords with scrypt + salt and constant-time comparisons, **double opt-in
for accounts** (registration sends a confirmation mail, the link expires
after 48 h, login is refused until the address is confirmed, and expired
unconfirmed accounts are purged so they cannot block a name or address
forever), sign-in tokens stored only as a SHA-256, **a recent sign-in or
confirmation** (passkey or password, 10 minutes; 5 refused ones per account
lock for 15 minutes) before a passkey or the password is added, changed or
removed, every other sign-in ended by a password change, IP rate limits on the join and account APIs, session caps in total and per
visitor network (`PIKDAME_MAX_SESSIONS`, `PIKDAME_MAX_SESSIONS_PER_NETWORK`), name
protection for verified accounts, atomic file persistence, parameterized
SQL queries against PostgreSQL, process-level
safety nets with a crash log instead of a crash.

## Admin access

The admin area (`/admin`) is a **role of a player account**, never a shared
password: granted only from the operator side (`PIKDAME_ADMINS`, applied on
every start, or `node scripts/admin-role.js` in the container), never from a
web page or a WebSocket message, and only to accounts with a confirmed e-mail
address. Entering it takes a **step-up** like GitHub's sudo mode: the account's
own passkey with user verification (else its password; `PIKDAME_ADMIN_PASSKEY_ONLY=1`
removes that fallback). The result is a separate session: an opaque random
cookie (`HttpOnly`, `SameSite=Strict`, `Path=/admin`, `Secure` over https)
stored only as a SHA-256, 15 minutes idle and 8 hours at most, ended by
signing out (admin area or game), by losing the role and by deleting the
account; the role is checked again on every request. Every form carries a
per-session CSRF token; failed step-ups lock after 5 per account or 10 per
address in 15 minutes. Tokens travel in request bodies and the cookie only,
never in URLs or logs. An audit log (365 days, client address cut to /24 or
/48) records step-ups, sign-outs, role changes and every state-changing action.
Details: `docs/admin/admin-page.md`.

## Secrets in the repository

Real secrets never live in Git: they come from the environment or from
`*_FILE` mounts (Docker/Kubernetes secrets, see `docs/admin/configuration.md`),
and only `*.example` templates are committed. Three layers keep it that way:

1. **GitHub push protection** (Settings -> Code security -> Secret scanning,
   free for public repositories) rejects a push that contains a known token
   format - the only layer that stops a secret *before* it is public.
2. **`.gitignore`** covers every `.env` variant, key files, `terraform/*.tfvars`
   and the runtime data in `data/`.
3. **CI job `secret-scan`**: `scripts/check-secret-files.js` fails on any
   tracked file that looks like a secret or private runtime data by its name
   (`npm run secrets:check` locally), and gitleaks scans the content of the
   **full history** - a secret deleted in a later commit is still public.

If a secret was pushed anyway: **rotate it first** (revoke the token, change
the password), then remove the file. Rewriting history does not help - forks,
clones and caches keep the old commits.

## Reporting

Please report security issues as a GitHub issue with the `security` label.
