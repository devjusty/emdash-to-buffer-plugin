# emdash-to-buffer

[EmDash](https://github.com/emdash-cms/emdash) plugin that queues first-time published `posts` entries to [Buffer](https://buffer.com/).

This plugin is under active development. It is currently only confirmed to work with LinkedIn, Google Business, and Facebook. If you use another channel and hit an error, please [open an issue on GitHub](https://github.com/devjusty/emdash-to-buffer-plugin/issues). Contributions are welcome.

## Features

- Automatically queues posts created directly in the published state
- Skips other publish events by default when the first publication cannot be confirmed
- Optional `Send again when a published post is republished` toggle allows automatic delivery on publish events, deduplicated per revision
- Saved-post editor panel shows channel delivery status and provides manual send and confirmed resend actions
- Multi-channel fan-out
- Automatic channel discovery from your Buffer account
- Settings UI with discoverable channel table and on/off channel toggles
- Delivery log table (latest attempts) with clear-log action
- Template tags: `{title}`, `{excerpt}`, `{url}` on separate lines by default
- Canonical URL fallback to `/posts/{slug}`
- Featured image fallback to Open Graph image
- Records uncertain Buffer outcomes without automatically retrying a potentially accepted request

## Install

Requires EmDash `>=1.7.1`.

```bash
pnpm add emdash-to-buffer-plugin
```

## Usage

```ts
import { defineConfig } from "astro/config";
import emdash from "emdash";
import emdashToBuffer from "emdash-to-buffer-plugin";

export default defineConfig({
  integrations: [
    emdash({
      // Trusted / in-process (all platforms, including Node)
      plugins: [emdashToBuffer],
      // Or sandboxed isolates on Cloudflare:
      // sandboxed: [emdashToBuffer],
    }),
  ],
});
```

Configure plugin settings in EmDash admin (`Plugins` → `emdash-to-buffer` → `Settings`):

- Buffer access token
- Discover channels and toggle enabled channels
- View recent delivery attempts and clear the log
- Message template
- Enable/disable switch
- Resend-on-republish switch (off by default)

Set `EMDASH_ENCRYPTION_KEY` in the EmDash environment before saving a new
Buffer token. Existing plaintext settings remain readable; saving a new token
without the key fails rather than replacing the existing value.

For local Cloudflare projects using `cloudflare.config.ts`, declare
`EMDASH_ENCRYPTION_KEY: bindings.secret()` in `worker.env` and keep the key
value in the project's `.env` file. Restart the development server after
changing the configuration. For deployed Workers, configure the key as a
Worker secret and keep a backup; do not put its value in the config file.

The default message is `{title}: {excerpt}\n{url}`; the colon is omitted when
the excerpt is empty. Existing saved templates are preserved and can be
changed in settings.

Local testing confirmed Buffer accepted queued posts for Twitter/X, Threads,
and Bluesky. Queue acceptance does not confirm publication on those networks.
Localhost post and image URLs are not publicly reachable; localhost images are
omitted from Buffer requests.

## Delivery and recovery

The normal **Send** action targets enabled channels that have not been sent or
that failed definitively. **Resend** requires confirmation and targets channels
that were already queued or whose outcome is unknown. A lost response can mean
Buffer accepted the post, so check Buffer before confirming a resend. A post
with both kinds of channel may need both actions.

Existing post-level delivery claims are preserved. Where an older claim has no
per-channel details, its channels are treated as unknown rather than unsent;
review Buffer before choosing a confirmed resend. Clearing the delivery log
does not clear delivery claims. An interrupted in-flight claim is not reclaimed
automatically; it requires operator intervention.

EmDash does not provide enough prior-state information to identify every first
publication from a publish event. Consequently, publishing an existing draft
is skipped by default; send it from the saved-post panel, or explicitly enable
the republish setting if automatic delivery on those events is desired.

Rollback to an older plugin version does not preserve the newer per-channel
deduplication guarantees. Back up plugin data and check Buffer and delivery
history before rolling back or sending again.

## Breaking changes in 1.1.0

- Install uses a **default export** (no `emdashToBufferPlugin()` factory).
- The `emdash-to-buffer-plugin/native` entrypoint was removed. Use the standard export in `plugins:` or `sandboxed:`.
- This release now requires `emdash >= 1.7.1`.

## Development

```bash
pnpm install
pnpm test
pnpm test:host
pnpm validate
pnpm build
pnpm fallow
```

Pull requests run Fallow's changed-code audit in CI. To run that check locally
against a base commit or branch:

```bash
FALLOW_AUDIT_BASE=<ref> pnpm fallow:audit
```
