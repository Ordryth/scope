# Licensing and releases

The repository's [Apache license](../LICENSE) and [NOTICE](../NOTICE) travel with redistributions of SCOPE. Keep upstream licenses and attribution when shipping third-party components. The [brand license](../BRAND-LICENSE.md) covers the SCOPE name and logos. Software copyright stays with the respective contributors.

| Distribution | Where to find the terms |
| --- | --- |
| Source checkout and provider runner source archive | Root `LICENSE`, `NOTICE`, and `BRAND-LICENSE.md` |
| Installable CLI | `LICENSE` and `NOTICE` in the npm tarball |
| Dashboard | `/licenses/scope.txt` and `/licenses/third-party.txt` in a built dashboard |
| GPU launcher and example model images | `/usr/share/doc/scope/LICENSE` and `/usr/share/doc/scope/NOTICE` |

## Publish a CLI update

Before publishing, run the README quick start from a fresh checkout. Run lint, typecheck, tests, the build, and migrations on an empty database. Review dependency and secret scans and document any outstanding high-severity findings. Keep provider status labels and evidence current. [Quick start](../README.md#quick-start) · [Changelog](../CHANGELOG.md) · [Threat model](threat-model.md)

1. Set the next version in `apps/cli/package.json`. If the current version is available on the hosted site, preserve the exact published tarball in `apps/frontend/public/downloads/`. Add that version to the exceptions in the frontend `.gitignore` and `Dockerfile.dockerignore`. Existing installers can have the old file's integrity value in a lockfile.
2. From the repository root run `pnpm install --frozen-lockfile`, then `pnpm --filter @scope/dashboard build`. The build writes `scope-cli-<version>.tgz` into the downloads directory. In a disposable directory, install the generated tarball and run `scope --version`.
3. The root `pnpm build` includes the downloadable runner and AWS stack. If you built individual packages, run `pnpm package:runner` from the repository root to generate the archive. Run `node scripts/check-distributions.mjs` to check the source, CLI, and dashboard distribution notices.
4. Publish the source commit on GitHub. After CI passes, download the `scope-cli` artifact from that commit's Actions run. Create a GitHub release tagged `cli-v<version>` at the same commit and attach the tested tarball. Users can install it with `npm install --global <tarball-url>`.
5. For the hosted service, use the public source commit for the image build and record it with the image digests. Follow the [hosted deployment guide](../deploy/hosted/README.md) for deployment and rollback. After rollout, compare the public archive with the release artifact and verify an earlier version still downloads.
