# Changelog

<!-- version list -->

## v1.2.1 (2026-12-10)

### Bug Fixes

- **routing**: Revalidate project identity after renames
  ([`de27fcd`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/de27fcd04b27d8788580187c505c2aed70d79131))


## v1.2.0 (2026-12-04)

### Features

- **skills**: Bundle native Hermes usage skill
  ([`9758666`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/9758666c15bf75f15c47243c021a31175056e666))


## v1.1.7 (2026-12-03)

### Bug Fixes

- **routing**: Reuse verified project landing for first dispatch
  ([`b793053`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/b7930530859eaceffde9d780225f8aa28d5d481c))


## v1.1.6 (2026-12-03)

### Bug Fixes

- **drafts**: Recover proven submitted drafts on bridge-owned landing tabs
  ([`25f6928`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/25f6928b883643563edf753957793792919a1ae5))


## v1.1.5 (2026-12-03)

### Bug Fixes

- **recovery**: Exclude verified expansion controls from long-message digests
  ([`5d66288`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/5d662884f3d5b99d6841a3cc03bd2a0b91d05c1d))


## v1.1.4 (2026-12-03)

### Bug Fixes

- **browser**: Wait for editable composer hydration before routed dispatch
  ([`c8ea4c6`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/c8ea4c691adfe1f54bb22d3077b79d2d0d70ae48))


## v1.1.3 (2026-12-03)

### Bug Fixes

- **discovery**: List current projects in a single authenticated sidebar snapshot
  ([`0c80693`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/0c806938cbfdb04b2ed315e248206a60aecd5440))


## v1.1.2 (2026-12-03)

### Bug Fixes

- **config**: Use native effective Hermes configuration for the reply watcher
  ([`3cddd13`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/3cddd1320e87bbcbcaeef1cd7d0fc19fa8146433))

- **discovery**: Verify project names against the current authenticated sidebar
  ([`6e75c8d`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/6e75c8d9fb4c2d08ebd17430bc8c6f951f8b661a))

- **dispatch**: Revalidate composer and attachments immediately before sending
  ([`0276f22`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/0276f22dbe3800e8411f5f826769caa81af38164))

- **isolation**: Enforce verified ownership of session-bound routes
  ([`fe0ae0d`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/fe0ae0d50c86802af3b57a008911926148e31409))

- **isolation**: Prevent concurrent routes from sharing a live conversation
  ([`48f84ad`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/48f84ad872f1be8b9a0eb1195a68aded27d3a1b5))

- **privacy**: Redact CDP endpoints and credentials from browser errors
  ([`5ce2479`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/5ce2479b8c1b8099a6c26b7aadbbcb00717279cc))

- **recovery**: Identify delayed image-only replies by exact attachment chips
  ([`d2a3dff`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/d2a3dff2fde6aabd97d71506fc5ad7f25314cdc6))

- **storage**: Durably replace request and binding records before dispatch
  ([`ff21987`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/ff219873f77e1917f5d85529544dc586a6a6647c))

- **storage**: Write watcher records with private permissions from creation
  ([`183ec7e`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/183ec7e4a12b7c8f867108308aa884582d7f3d4a))

- **uploads**: Validate open file descriptors and bound attachment reads
  ([`20550bf`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/20550bf8c3f3785769caf589986f2419ae85202c))

- **watcher**: Fence retired monitors before gateway notification
  ([`4370d8d`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/4370d8d0fcd5cb019b4e5cffbe44f76fcf749e4b))

- **watcher**: Recheck consent, expiry and route identity after polling
  ([`2c0ed9c`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/2c0ed9cf30eaa1e1d0574921edcff7b30f0039df))

### Documentation

- Document audited privacy, routing and browser regression tests
  ([`5ef5df1`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/5ef5df1c6bdd1c76705a811553ef94edcb648ac7))

### Testing

- **browser**: Exercise real Chromium with isolated synthetic conversations
  ([`ef20716`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/ef2071672a65313c77762bbfcf7d4950da87b579))

- **concurrency**: Verify kernel lock recovery after actual process termination
  ([`1cceee8`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/1cceee871ed104ee9d5a7e7a11e9781b59479999))


## v1.1.1 (2026-12-03)

### Bug Fixes

- **ci**: Generate and publish verified release changelogs
  ([`81331b1`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/81331b10cd2840b9cfb153096a3875a6a25d6108))

- **concurrency**: Replace unsafe stale lock deletion with kernel locks
  ([`fec5231`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/fec52316c301b46d59a68b561babd7d34e8b8d8e))

- **config**: Decouple Project mode from legacy conversation settings
  ([`77593fb`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/77593fb90a15a4e534c1760969f67c8069cd3fc1))

- **privacy**: Pass bridge requests over standard input
  ([`61a38f8`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/61a38f8f6d34a7c2166efdb6f108cdfbd56438d5))

- **recovery**: Verify full message identity before attributing replies
  ([`9c0c59c`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/9c0c59c6d92a39e8c466d27fa3e13355c08f8a6a))

- **routing**: Persist unique tab markers for each new conversation
  ([`6a1c5a6`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/6a1c5a6d95cfa862ea08d9b2763c4d34d8ec3bc4))

- **routing**: Recover first-send navigation from the marked Project tab
  ([`c612d49`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/c612d498859fa75651cb56fec8a263ff9094a9d9))

- **routing**: Reload lane state only after acquiring its writer lock
  ([`e543bfc`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/e543bfc6f56eb40c42b3b5541ac5f5ef3e080326))

- **runtime**: Align routed operation budgets and reject unbound receipt access
  ([`4575a39`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/4575a399ac4744667753297cbb06a480fd2c2c4e))

- **validation**: Reject malformed tool arguments and session context
  ([`7a00f42`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/7a00f4224cef68df5ac907176c27dd45f0dcb5b6))

- **watcher**: Validate receipt and job identifiers before filesystem access
  ([`9e67c6c`](https://github.com/isyuricunha/hermes-chatgpt-bridge/commit/9e67c6c47b17510aa089a0ecf04ca01932bc5232))


## v1.1.0

- Public standalone source distribution; runtime settings and conversation history remain local.
- Profile-specific durable state with fail-closed legacy compatibility.
- Project routing, request receipts, historical reads and opt-in reply watcher.
- Pinned Playwright dependency, automated contract tests and release workflow.
