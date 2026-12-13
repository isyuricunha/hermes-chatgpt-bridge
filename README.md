# Hermes ChatGPT Bridge

Project-aware browser collaboration for [Hermes Agent](https://hermes-agent.nousresearch.com/), using a user-authorized, authenticated Chromium CDP connection. The plugin registers one tool, `chatgpt_chat`. No private ChatGPT HTTP endpoints or cookie extraction are used. This is unofficial UI automation, not an OpenAI API or a guarantee of unlimited access. Use only with an authorized account and in accordance with applicable service terms and limits.

## Purpose and use cases

Connect Hermes tasks to existing ChatGPT browser conversations using an authorized CDP session. Keep project identity, task routing and uncertain-send recovery explicit instead of relying on blind message retries.

Typical use cases:

- Request a second investigation in an existing ChatGPT Project.
- Maintain separate collaboration conversations for parallel tasks.
- Retrieve an earlier response or check the delivery status of an authorized message.

## Features

- Explicit send, ask, status, read, and new/switch conversation actions.
- Verified ChatGPT Project selection, isolated project/task lanes and per-Hermes-session bindings.
- Image attachments from administrator-approved directories, or explicitly submitted preattached files.
- Durable request receipts, conservative uncertain-send recovery and historical response retrieval.
- Optional native reply watcher: read-only polling, session identity checks, stop/reset cancellation, no blind resends.

## Requirements

- Linux with util-linux `flock` and mounted procfs, Python 3.10+, Node.js 22+ and npm.
- Hermes Agent 1.0.0 or a compatible later 1.x release with native plugin registration and gateway injection APIs. The optional watcher uses version-sensitive gateway internals; verify it on your exact release.
- An already authenticated Chromium browser accessible through `browser.cdp_url`. Secure this privileged endpoint; never expose it publicly.
- The plugin ships no browser credentials, conversations, cookies or deployment-specific configuration.

## Install

Install using Hermes' native plugin installer:

```bash
hermes plugins install https://github.com/isyuricunha/hermes-chatgpt-bridge.git --no-enable
# Set this to the active Hermes profile home if using a named profile.
profile_home="${HERMES_HOME:-$HOME/.hermes}"
npm --prefix "$profile_home/plugins/chatgpt-bridge" ci --ignore-scripts
state_dir="$profile_home/plugin-data/chatgpt-bridge"
if [ -d "$profile_home/chatgpt-bridge" ]; then
  state_dir="$profile_home/chatgpt-bridge"
fi
install -d -m 700 "$state_dir"
cp -n "$profile_home/plugins/chatgpt-bridge/settings.example.json" "$state_dir/settings.json"
chmod 600 "$state_dir/settings.json"
```

Edit the external settings file to configure directories allowed for direct image uploads. Set an authorized conversation URL only if you use legacy, non-Project mode; Project routing does not require one. An empty allowlist disables direct image uploads. If no allowlist is specified, only the user's Downloads directory is allowed. Hidden paths, non-image files, oversized files and paths escaping the resolved allowlist are rejected.

Configure Hermes' native `browser.cdp_url` for the existing browser. Once configuration is complete:

```bash
hermes plugins enable chatgpt-bridge
```

Use a new session or the native plugin reload/restart procedure for your Hermes version. Each profile uses its own local state directory. Use separate authorized browser profiles where account isolation is required; independent state does not isolate a shared browser.

The plugin installer installs source code; npm dependencies are installed separately using the committed lockfile. No Chromium binary download is needed.

## Upgrade and migration

Back up the existing plugin directory and external runtime state, check that no requests/watcher jobs are in flight, and preserve the actual `settings.json` outside the installed code. Add the previously approved image directories explicitly to `allowed_image_roots`. Existing route, conversation, receipt and watcher state schemas are unchanged. Existing installations continue using their profile-local `chatgpt-bridge/` directory without copying data. New installations use `plugin-data/chatgpt-bridge/`. If both exist, startup fails closed rather than choosing or merging potentially conflicting histories. To migrate, stop bridge activity and the gateway, verify backups, move the entire legacy state directory to the native location, then restart. Never merge two active state trees. A default-profile legacy plugin-local settings file is read only as a compatibility fallback; move it to the selected external state directory before updating.

Use `hermes plugins update chatgpt-bridge` for a Git-installed plugin, or the installer with an approved immutable commit SHA for a pinned installation. Run npm ci again after updating. Never overwrite or delete runtime state to repair an uncertain request. Roll back by restoring the previous plugin files and dependency lock, without deleting the external state.

## Tool examples

```json
{"action":"list_projects"}
{"action":"bind_project","project":"Example Project"}
{"action":"ask","text":"Review this proposal."}
{"action":"status"}
{"action":"read","request_id":"<request-id>"}
{"action":"new_chat"}
{"action":"unbind_project"}
```

For parallel tasks outside a bound Hermes session, use explicit `project` and `route`. Unknown or ambiguous Project names fail closed. An empty new_chat primes the route, and actual chat creation occurs on submission.

`send` submits without waiting, `ask` waits up to 60 seconds for the reply after dispatch, and `read/status` inspect existing requests. If an operation times out or is uncertain, check status/read; never blindly resend. `use_attached: true` explicitly authorizes submission of already staged files, and cannot be combined with direct images. Direct uploads accept at most 20 files, 25 MiB each, 80 MiB total.

## Optional reply watcher

Explicitly enable `plugins.entries.chatgpt-bridge.allow_gateway_injection: true` in Hermes config only if you want completed replies to wake the originating session. The watcher requires a verified session binding and matching receipt. It polls every 12 seconds for up to 30 minutes, reserves at most one notification attempt, and never sends another ChatGPT prompt. `watch` resumes monitoring an existing pending request; manual read consumes the watch. Stop/reset/rebind safeguards prevent stale work from automatically resuming. A wake already admitted by the gateway cannot be retracted by the plugin; check wait_status before continuing. Gateway acceptance does not establish turn completion.

## Development and checks

```bash
npm ci --ignore-scripts
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py' -v
```

Run the optional isolated Chromium suite in development:

```bash
node node_modules/playwright-core/cli.js install chromium --only-shell
npm run test:browser
```

CI runs isolated contract and state tests plus a separate real Chromium fixture suite. The fixtures intercept all network requests; they never send live ChatGPT messages. Tests use temporary directories and synthetic data. Semantic Release versions the manifest and Python project metadata after passing tests.

## Security and limitations

CDP grants extensive control of the authenticated browser. Keep it private, use a dedicated profile, and treat all retrieved web content as untrusted. Only send data the user authorized; do not submit secrets or private files without permission. UI selectors and behavior may change. Replies contain rendered text, not lossless Markdown or interactive widgets. Unrecoverable SPA history remains pending, rather than being guessed or resent. Project name lookup uses the current authenticated sidebar and fails closed on missing or ambiguous names. The watcher reads the active profile’s effective native configuration and requires a boolean opt-in. The watcher depends on Hermes gateway internals (including authorization and session routing methods) and is opt-in. The Hermes native validator reports this private-API compatibility warning; a plugin-host isolation mode may not provide the live gateway objects needed by the watcher. Never commit runtime settings, receipts, watcher jobs, conversation IDs or transcripts. Requests are passed to the browser engine through standard input, and persisted state files use private permissions. CDP errors redact configured endpoints and credentials.

See [behavior and recovery](docs/history.md) for operational details.

## References

- [Hermes plugins](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins)
- [Hermes plugin installation](https://hermes-agent.nousresearch.com/docs/user-guide/features/plugins)
- [Playwright connectOverCDP](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp)

### Lock recovery

Current versions use kernel-owned file locks; process termination releases the
lock automatically. Persistent `*.flock` files are not active locks and must not
be deleted while any bridge process can use them. A leftover directory lock
from an older version is deliberately rejected. Stop bridge activity, verify
that its former owner is no longer running, preserve the existing request
state, and remove only the obsolete directory lock before resuming.

Each active Project conversation is owned by one route. Use that route to
continue it; create a new conversation for independent work. Archived request
snapshots remain readable without changing the active conversation.

Project listing reports the current authenticated sidebar snapshot in one browser navigation. It does not enumerate hidden Projects or return stale cached names. Use an explicit Project ID for a Project not currently listed; its page is verified before use. Project IDs remain stable across renames: the bridge revalidates the current title before routing, and bound sessions keep their original ID and lane. Omit the display name on subsequent bound calls; if supplying both name and ID, use the current title.

### Recovering saved composer drafts

New bridge-owned conversation tabs can automatically remove a text-only draft only if it matches a completed local bridge receipt and the original submitted message is verified in the authenticated browser. Unknown drafts, attachments, unresolved requests, and drafts in existing conversations remain untouched. The recovery audit reference is stored in the local profile's bridge data directory, not in the repository. The short composer preparation/dispatch phase is serialized per profile; response generation and reads remain independent across lanes. If another send is preparing, retry only after confirming no request was created. No browser storage, cookies, or private API endpoints are modified.

Project sends reuse the freshly verified landing tab when a new conversation is needed, rather than reopening the same project. The sidebar identity, scoped URL, exact composer label, and route marker remain required; unused verification tabs are closed.

## Bundled Hermes skill

The plugin registers the read-only skill `chatgpt-bridge:collaborating-with-chatgpt` when enabled. Hermes exposes it in the skill catalog; load it with `skill_view` when relevant. No separate installation is required.

## Release automation

After the test jobs pass on `main`, the workflow runs `@semantic-release/core` with locked dependencies under `release/`. Conventional Commits determine the next stable version. A release updates the version stamps and changelog, then verifies the Git tag and GitHub release. CI and documentation changes alone do not require a version bump.

Run `node --test release/manifest.test.mjs` from the checkout root with Node.js 26 to check version handling without publishing. After a release, fast-forward a clean development checkout with `git pull --ff-only`. Update the installed plugin separately with `hermes plugins update chatgpt-bridge`.

If publication stops after a version commit, compare the tested commit, changelog, tag, Git notes and GitHub release before retrying. Restore only missing artifacts from the verified release commit. Never move a published tag.
