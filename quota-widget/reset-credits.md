# Local TeamCodex reset adapter

`createResetHandlers()` retains the `status`, `prepare` and `consume` interface
used by the existing widget confirmation dialog. It calls only the localhost
TeamCodex management endpoints. No Paseo module, AA discovery or authentication
file is used. `startServer` derives the adapter target from its already validated
local quota upstream; the default remains port 3457.

Node HTTP supplies the correct Host header. POSTs include JSON, Content-Length and
`X-TeamCodex-Reset: 1`. Requests have a 35-second total timeout (three upstream stages at 10 seconds each, plus response margin) and a 64-KiB response
cap. Transport failures during consumption return `ok: false, uncertain: true`
without retrying. Response fields are whitelisted, IDs are exact `codex-1..4`, and
status always includes four rows. Zero counts remain zero; malformed counts and
failed lookups remain null. The existing explicit confirmation UI is unchanged.

The proxy owns the five-minute, one-use confirmation and final credit check.
Adapter tests use only ephemeral localhost mock servers:
`node --test quota-widget/reset-credits.test.mjs`.
