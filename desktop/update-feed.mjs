/**
 * Where the desktop app looks for updates.
 *
 * The public repository is the release home. `latest/download/` is a stable
 * prefix that always resolves to the newest release's assets, so the shipped
 * `app-update.yml` never changes between versions. `latest-mac.yml` lives at
 * that prefix but addresses its archives by absolute `v<version>` URL: the
 * updater derives the previous sequence's blockmap by swapping the version in
 * that path, which only works when the path names the release.
 *
 * `desktop/app-update.yml` must carry the same URL; `dist.mjs` checks this
 * before packaging.
 */
export const HERMIT_REPO = 'nfreeness/hermit';

export const FEED_BASE = `https://github.com/${HERMIT_REPO}/releases/latest/download/`;

/** Absolute asset directory for one released version. */
export function releaseAssetBase(version) {
  return `https://github.com/${HERMIT_REPO}/releases/download/v${version}/`;
}
