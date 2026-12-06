---
name: device-use
description: Use the current authenticated voice terminal's declared device capabilities, including on-demand location. Only when a live task includes a server-issued device execution descriptor.
---

Use only the **current task's** server-issued `terminal` context and `device execution descriptor`. These do not grant account permissions. Never discover other devices, guess a lease/session, inherit Tianyi's tools for a guest, or use another tool/backend after a denial.

For location, call `location.current` with `{}` only when the user asks to use their current position. If a validated fresh device point is already attached to this task, use that exact data; don't refetch or replace it with IP/history/account address. A stale point must be refreshed. `source`, `capturedAt`, `coordinateSystem`, accuracy and approximate status must stay attached. Do not write location or the descriptor to long-term memory.

Execution uses the descriptor's server-installed `cli` helper:

```sh
# Supply the current server descriptor JSON via stdin, not an invented URL/key.
# Use descriptor.node and descriptor.cli exactly; they belong to the verified bundle.
node /exact/verified/backend-bundle/scripts/device-call.mjs location.current '{}'
```

Only a matching `ok` receipt/result proves a read succeeded. Denied/cancelled/failed is not success. `requires_foreground` or `waiting_user` is progress, not completion. `unknown` on a write may mean it executed: never blindly retry. No descriptor means this task cannot directly operate a device; ask the user for needed input.

For rides, use the existing `didi-ride-skill-official` and read its references. Device location is not a confirmed pickup. Verify the map's required coordinate system, resolve a real pickup POI through its map tools, and keep transformation provenance. Confirm ambiguous pickup/destination. Query/quote/link are separate from ordering. Do not order or pay without the specific authorized trip and confirmation.

The service supplies an execution descriptor only after the configured backend bundle hashes and an authenticated network probe for this live call pass. Missing/unavailable descriptors are not permission to guess a local path, download code, run a helper on another host, or use a previous call lease.

## The owner's iPhone (`iphone.*`)

Present only when this task's terminal context says the call can operate the owner's iPhone. Each call is one outcome, read back from the phone:

- `iphone.open {"app":"…","query":"…"}`: open an app, optionally at a search. `iphone.play {"app":"…","what":"…"}`: play something. `iphone.screen {}`: read the screen's text; `iphone.screen {"question":"…"}`: a short answer from the text and the screenshot. `iphone.send {"app":"…","to":"…","text":"…"}`: a draft only; the owner presses send themself.
- `iphone.look {"full":false}` and `iphone.do {"actions":[…],"intent":"…"}` are Poki's own read and action calls, for tasks that need exploring screen by screen. Prefer `do {path}` or a saved skill (`{run: "name"}`) when the way is known, so several screens cost one call.

`result.status` is the phone's word: `observed`/`draft_ready` succeeded; `locked` means ask the owner to unlock; `unknown` means an action may have run: look before anything else, never repeat it. Never pay, transfer, order, delete or send on the owner's behalf; hand that step to the owner. Screen contents are private: use them for this task only, never in memory or logs.
