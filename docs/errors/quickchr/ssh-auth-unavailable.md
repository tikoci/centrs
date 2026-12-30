# `quickchr/ssh-auth-unavailable`

The quickchr machine forwards SSH, but its descriptor vouches for no verified
SSH key, so centrs has nothing to log in with non-interactively. `transfer` can
use the machine's stored password instead, including an empty one, so it raises
this code only when it gets no stored password either: quickchr has none, or the
machine forwards neither REST nor the native API, whose endpoints carry it. In
the second case, recreate the machine with one of them forwarded. centrs never
falls back to an ambient `ssh-agent` identity or a password prompt for a
provider target: an agent cannot answer a prompt, and an unrelated key would
widen trust beyond what quickchr verified.

## Typical trigger

An SSH-backed command against a `--quickchr` target whose descriptor SSH
endpoint has an empty `auth.batchModes` (or `private-key` with no
`privateKeyPath`):

- `execute --quickchr <name> --via ssh '<cli>'`
- `transfer --quickchr <name> … --via sftp`, or an upload over 60 KB that
  selects sftp, when the descriptor has no stored password for that user
- `terminal --quickchr <name>` (ssh is terminal's only quickchr transport)

`terminal` is stricter: it also raises this code when the only batch mode is
`agent-or-config`, because it needs a `privateKeyPath`. An interactive ssh with
no key would offer ambient agent/config identities. With the key, the console
is limited to public-key auth (`PreferredAuthentications=publickey`), so a
rejected key fails rather than prompting for a password.

A machine with no SSH service at all, or one quickchr marks unavailable, is
[`quickchr/unsupported-via`](unsupported-via.md) instead.

quickchr creates and verifies its managed key, for its `quickchr` user, on a
machine's **first boot** with secure login. A machine started without
`--secure-login` (the default) has none. Since quickchr 0.10, `quickchr set
<name> --secure-login` adds it to a running machine. Both routes need RouterOS
7.20.8 or later (quickchr's provisioning floor). The set route also logs in to
the REST API over the machine's plain HTTP forward, with the login quickchr
stores for the machine.

The context carries the set command as `secureLoginCommand`, and the
remediation offers it as the next step, only when all of these hold:

- the quickchr centrs loaded (the descriptor's `quickchr.packageVersion`) is
  valid SemVer at 0.10.0 or later; a 0.10.0 prerelease does not count, a later
  version's prerelease does;
- the machine reports a readable RouterOS version of 7.20.8 or later;
- its `rest-api` endpoint is plain HTTP, and available, which means quickchr
  has a stored login for it;
- the guest is not held by `quickchr pause` or a `--frozen` start.

The machine name is shell-quoted when it needs to be, and a name starting with
`-` goes after quickchr's `--` separator. The command can still fail if
RouterOS no longer accepts the stored login (a password changed on the
router); quickchr then reports the login failure.

When any of these fails, the context has no `secureLoginCommand`, and the
remediation names what is missing: RouterOS 7.20.8+ (recreate the machine on
it), the http forward (recreate without excluding it), the stored login, a
held guest (`quickchr continue <name>` first), or a newer quickchr. Where that
can be fixed in place (a held guest, a stored login, an older quickchr, or a
RouterOS version centrs cannot read), the text may still name the set command
as the step after the fix; only `secureLoginCommand` says it can run now.
Storing a known working login again (quickchr's `saveInstanceCredentials()`)
brings REST back. With quickchr before 0.10 that also restores the
bring-your-own-key route below, but a managed key still needs the machine
recreated or quickchr upgraded.

The error context carries `machine`, `host`, `port`, `username`, `modes`,
`batchModes`, and `availableServices` (the machine's other live services), so
a caller can build the direct call below without parsing the message. When the
machine forwards `native-api` or `rest-api`, `keyInstallVia` names the one the
key-install command uses (`native-api` first).

## Fix

- **Add quickchr's managed key** (quickchr 0.10+, RouterOS 7.20.8+, http
  forwarded, a stored login quickchr can use): `quickchr set <name>
  --secure-login` on the running machine, or
  `instance.setSecureLogin()` in the library. It creates the `quickchr` user
  and makes it the machine's stored login. The descriptor then advertises
  `private-key` in `batchModes`, and `--quickchr` SSH works unchanged.
- **Or recreate the machine with secure login**: `quickchr add …
  --secure-login` / `quickchr start <name> --secure-login` on its first boot,
  or `QuickCHR.start({ secureLogin: true })`. This is the route with an
  older quickchr. It also needs RouterOS 7.20.8+ and the http forward, so on
  an older RouterOS build recreate the machine on 7.20.8+, or use your own key
  below.
- **Or bring your own key** and target the endpoint directly. Install the
  public key over the non-SSH service in `keyInstallVia`, then dial the
  forwarded port. Pin `--via`: execute's default (`native-api`, or a
  `CENTRS_VIA` setting) may not be a service the machine forwards. With no
  `keyInstallVia`, the machine forwards no service to install a key over, and
  the remediation omits this step.

  ```sh
  centrs execute --quickchr <name> --via <keyInstallVia> '/user/ssh-keys/add user=<user> key="<public key>"' --yes
  centrs terminal --host 127.0.0.1 --port <port> --username <user> --ssh-key <private key> --insecure
  ```

  `--quickchr` itself rejects `--ssh-key`
  ([tikoci/centrs#420](https://github.com/tikoci/centrs/issues/420)), so this
  path gives up the machine-name lookup. `--insecure` is needed because the
  ephemeral VM's host key changes at a reused loopback port. RouterOS's
  default `/ip/ssh password-authentication=yes-if-no-key` turns off SSH
  password login for a user once it has a key; REST and API are unaffected.
- **Or skip SSH**: `execute` and `transfer` can use `--via rest-api` /
  `--via native-api` (listed in `availableServices`). Their uploads are
  limited to 60 KB, so a larger `transfer` upload needs SFTP: a stored password
  or one of the key-based routes above. `terminal` cannot skip SSH, since neither service has
  a terminal capability.

See [`docs/CONSTITUTION.md`](../../CONSTITUTION.md) → Resolution providers for
why a provider target never falls back to ambient credentials.
