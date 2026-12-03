# Behavior and recovery

The bridge persists request receipts and completed responses outside the plugin install tree, in the active Hermes profile. A request ID identifies an existing request, not a new submission.

- Use `bind_project` to select a verified Project for a Hermes session; `new_chat` starts a fresh conversation within that Project on the next submission.
- Use `read` or `status` with the original request ID after a timeout. Never resend an uncertain submission. Unverifiable or missing DOM history remains pending rather than being guessed.
- Completed requests are archived before the route advances. Historical requests remain readable by ID when a snapshot exists.
- The bridge verifies composer text and attachments before dispatch, rejects unrelated drafts, and never sends merely because files have been attached.
- A read-only recovery probe can materialize a missing transcript in a temporary tab; it never sends a message.
- Optional reply watchers persist jobs, honor session reset and stop, and reserve at most one gateway notification attempt. A wake already admitted by the gateway cannot be recalled.

For setup, storage layout, migration, and current verification instructions see the [README](../README.md).
