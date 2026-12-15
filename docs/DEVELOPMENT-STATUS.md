# Emdash to Buffer Plugin Status

## Current Release: `emdash-to-buffer-plugin@1.1.3-beta.1`

MVP: Emdash CMS plugin that sends published `posts` entries to Buffer, queues them on discovered/enabled channels, and prefers the content canonical URL with `/posts/{slug}` as fallback. Posts include title, excerpt, URL, and featured/OG image when available. Supported channels include LinkedIn, Facebook, and Google Business.

---

## Revision History

- 1.1.3-beta.1: Adds saved-post delivery controls, per-channel claims and outcomes, confirmed resend, and encrypted token settings. Automatic delivery now fails closed when first publication cannot be established. Requires EmDash 1.7.1 or newer.
- 1.1.2-beta.1: Regression fix for first-publish gating when `updatedAt` is later than `publishedAt`; release-prep validation also runs formatting and Fallow unused-code checks.
- 1.1.1: Stable cut of first-publish-only Buffer delivery. Skip sends when EmDash re-fires `content:afterPublish` for already-live posts (`state:watchSince` watermark + delivery claim); optional `repostOnRepublish` settings toggle. Graduates `1.1.1-beta.1` / `1.1.1-beta.2`.
- 1.1.1-beta.2: Prerelease validation of the first-publish-only gate on a live site.
- 1.1.1-beta.1: First-publish-only default. Skip Buffer sends when EmDash re-fires `content:afterPublish` for already-live posts (observation watermark + delivery claim); optional `repostOnRepublish` settings toggle.
- 1.1.0-beta.1: Prerelease of the 1.1.0 install-shape / EmDash 0.30+ / publish-hook contract update.
- 1.1.0: Breaking install-shape update (default export, drop `/native`), EmDash 0.30+ peer, publish-hook contract fix (`content:afterPublish` primary + delivery claim; no republish-after-unpublish by default), packaging via `emdash-plugin` CLI + `emdash-plugin.jsonc`.
- 1.0.1: Patch release aligning plugin descriptor/native versions with package.json and tightening admin interaction typing (unreleased / superseded by 1.1.0).
- 1.0.0: Stable release cut after validating the native wrapper, sandbox entrypoint, Buffer image handling, and first-publish gating.
- 0.1.7-beta.3: Sandboxed entrypoint now exports the shared plugin object directly for EmDash 0.13.0 compatibility.
- 0.1.7-beta.3: Added a native wrapper entrypoint for sites that want the same plugin in native mode.
- 0.1.7-beta.2: Default post text is newline-separated (`{title}\n{excerpt}\n{url}`) for clearer Buffer previews.
- 0.1.7-beta.2: Featured image extraction now handles MediaValue/local-media objects, not just bare URLs.
- 0.1.7-beta.2: Relative featured and OG image URLs continue to resolve against the site origin.
- 0.1.7-beta.1: `ctx.site.url` now takes priority for origin resolution, with admin `siteUrl` as fallback.
- 0.1.7-beta.1: Canonical-first post URLs still fall back to `https://<site-origin>/posts/{slug}` when needed.
- 0.1.7-beta.1: Google Business posts now include `detailsWhatsNew` plus a `learn_more` button.
- 0.1.6-beta.3: Delivery logs added with 200-entry retention and clear action.
- 0.1.6-beta.3: Channel discovery, channel toggles, and Buffer GraphQL publishing.
- 0.1.6-beta.3: Facebook / Google Business metadata added for network-specific posts.

---

Working:

- Automatically sends posts created in the published state; publish events without reliable previous-state evidence are skipped by default.
- Atomic per-channel claims prevent simultaneous automatic and manual sends. Existing post-level claims remain authoritative where channel evidence is absent.
- The republish setting (default off) opts into delivery on publish events, deduplicated per revision.
- Saved-post controls show per-channel outcomes and offer normal send or confirmed resend.
- Delivery logs capture queued, failed, skipped, and unknown outcomes; clearing them preserves claims.
- Settings page shows discovered channels with on/off toggles.
- Channel discovery is automatic once the Buffer token is saved.
- Canonical URL is preferred; `/posts/{slug}` is the fallback.
- `ctx.site.url` is preferred as the site origin, with admin `siteUrl` as fallback.
- Featured image / OG image fallback is implemented and handles local MediaValue objects.
- Relative image URLs resolve against the site origin.
- Default post text is title, excerpt, and URL on separate lines.
- Google Business posts include `detailsWhatsNew` metadata and a learn-more button.

---

Current Issues:

- An unknown outcome may already have been accepted by Buffer; confirmed resend can create a duplicate.
- Interrupted in-flight claims are not automatically reclaimed and require operator intervention.
- Rolling back to an older plugin version loses per-channel deduplication guarantees.
- Follow-up: `ctx.url()` / `trailingSlash` alignment.
- Marketplace publish needs confirmation that `publisher` DID in `emdash-plugin.jsonc` matches Atmosphere publisher identity.

---

Debugging:

- Publish attempts log `hook`, `collection`, `contentId`, `contentStatus`, and `isNew`.
- The saved-post panel displays the reason when automatic delivery was skipped because first publication could not be confirmed.
- Image extraction logs `contentKeys`, `dataKeys`, `seoKeys`, `pickedImageUrl`, and the resolved post URL.
- Delivery log retention is capped at 200 rows.

### Running host tests on Linux

Use `pnpm test:host` for the Workerd integration suite. If D1 migrations exhaust the 30-second test timeout on a disk-backed `/tmp`, run with a temporary directory on `/dev/shm`:

```sh
(
  dir=$(mktemp -d /dev/shm/buffer-host.XXXXXXXX) || exit 1
  trap 'rmdir "$dir"' EXIT
  TMPDIR="$dir" pnpm test:host
)
```

In the reproduced timeout, Workerd was waiting on ext4 journal commits during migrations, before the editor route ran. With the temporary database on `/dev/shm`, all 11 host tests passed on three consecutive runs.

---

Of Scope of MVP:

- Confirmed support for other channels: Twitter, Threads, Bluesky.
- Prep to submit to Emdash Plugin Marketplace.
- Per-site URL builder settings beyond canonical + `/posts/{slug}` fallback.
