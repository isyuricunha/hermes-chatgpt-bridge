# Changelog

<!-- version list -->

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
