# Architecture Decision Records

Decisions about how this repository is built, one file each, in the order they were taken.

An ADR is written when a choice had alternatives worth naming and a cost worth remembering —
not for every change. Most of the records here are *retroactive*: the decision was taken long
before it was written down, and the point of writing it down is that the next reader inherits
the reasoning instead of re-deriving it, or worse, quietly undoing it.

An ADR states the decision as it currently stands. When the decision is refined, revise the
record in place so it still reads as one decision, with no amendment sections and no account of
how the change came about (that belongs in the commit). When the decision is replaced outright,
supersede it with a new record and set the old status to `Superseded by ADR-VSC-NNNN`
(jpipe-vscode ADR-VSC-0001).

Start from [TEMPLATE.md](TEMPLATE.md).

## Numbering, and why there is a prefix

jPipe ADRs live in two repositories. The compiler numbers its own from `0001`, and **its numbers
are already cited from this repository's source** — the `load` glob semantics come from
jpipe-compiler ADR-0022, the qualified-id scheme from jpipe-compiler ADR-0012, the diagnostic
severity model from jpipe-compiler ADR-0016. A bare `ADR-0012` in a comment here would be
ambiguous the moment this repository had a twelfth decision of its own.

So records here are prefixed: files are `vsc-NNNN-kebab-title.md` and headings are
`# ADR-VSC-NNNN: …`, numbered from 0001. A `VSC` is always this repository; a bare number is
always the compiler.

**When citing an ADR, name the repository** — `see jpipe-compiler ADR-0022`,
`see jpipe-vscode ADR-VSC-0007`. The prefix is the safety net; naming the repository is the rule.

The compiler's records are at
[jpipe-compiler/docs/adr](https://github.com/jpipe-mcscert/jpipe-compiler/tree/main/docs/adr).

## Index

| # | Decision | Date | Status |
|---|---|---|---|
| [VSC-0001](vsc-0001-adr-process-and-numbering.md) | ADR process and numbering | 2026-08-10 | Accepted |
| [VSC-0002](vsc-0002-two-package-npm-workspace.md) | Two packages in one npm workspace | 2026-08-10 | Accepted |
| [VSC-0003](vsc-0003-dom-free-host-via-separate-tsconfig-projects.md) | A DOM-free host, enforced by separate tsconfig projects | 2026-08-10 | Accepted |
| [VSC-0004](vsc-0004-vscode-free-testability-seam.md) | Testability through a `vscode`-free seam, not API mocks | 2026-08-10 | Accepted |
| [VSC-0005](vsc-0005-dual-esbuild-bundles.md) | Two esbuild bundles: CJS host, IIFE webview | 2026-08-10 | Accepted |
| [VSC-0006](vsc-0006-generated-langium-code-is-not-committed.md) | Generated Langium code is not committed | 2026-08-10 | Accepted |
| [VSC-0007](vsc-0007-java-nio-glob-fidelity.md) | `load` globs follow Java NIO, for fidelity with the compiler | 2026-08-10 | Accepted |
| [VSC-0008](vsc-0008-four-place-version-and-scripted-release.md) | A four-place version, moved only by the release script | 2026-08-10 | Accepted |
| [VSC-0009](vsc-0009-sonarcloud-as-mandatory-quality-gate.md) | SonarQube Cloud as a mandatory quality gate | 2026-08-10 | Accepted |
| [VSC-0010](vsc-0010-coverage-measurement-and-honest-exclusions.md) | Coverage measurement, and honest exclusions | 2026-08-10 | Accepted |
| [VSC-0011](vsc-0011-github-actions-pinning-policy.md) | GitHub Actions are pinned by major tag | 2026-08-10 | Accepted |
| [VSC-0012](vsc-0012-single-branch-main-with-admin-bypass.md) | A single `main` branch, protected but bypassable by admins | 2026-08-11 | Superseded by [VSC-0030](vsc-0030-dev-integrates-main-holds-releases.md) |
| [VSC-0013](vsc-0013-dependency-freshness-policy.md) | Dependency freshness, and a lockfile CI actually honours | 2026-08-11 | Accepted |
| [VSC-0014](vsc-0014-typescript-strictness-ratchet.md) | TypeScript strictness is a ratchet, and three notches were free | 2026-08-11 | Accepted |
| [VSC-0015](vsc-0015-error-narrowing-convention.md) | Thrown values are narrowed, never widened to `any` | 2026-08-11 | Accepted |
| [VSC-0016](vsc-0016-module-layout-and-naming.md) | A directory names one concern | 2026-08-11 | Accepted |
| [VSC-0017](vsc-0017-activate-is-wiring-only.md) | `activate()` wires collaborators and nothing else | 2026-08-11 | Accepted |
| [VSC-0018](vsc-0018-windows-launch-is-a-cross-spawn-port.md) | The Windows launch rules are a `cross-spawn` port | 2026-08-11 | Accepted |
| [VSC-0019](vsc-0019-preview-does-not-lock-the-editor-group.md) | The preview does not lock the editor group | 2026-08-13 | Accepted |
| [VSC-0020](vsc-0020-the-vsix-contains-only-what-runs.md) | The VSIX contains only what runs | 2026-08-13 | Accepted |
| [VSC-0021](vsc-0021-the-shipped-bundles-are-minified-with-names-kept.md) | The shipped bundles are minified, with names kept | 2026-08-13 | Accepted |
| [VSC-0022](vsc-0022-one-diagnostic-vocabulary-with-the-compiler.md) | One diagnostic vocabulary, and it is the compiler's | 2026-08-13 | Accepted |
| [VSC-0023](vsc-0023-error-means-the-build-fails.md) | An error means the build fails | 2026-08-13 | Accepted |
| [VSC-0024](vsc-0024-layout-is-a-formatter.md) | Laying a model out is a formatter, not a source action | 2026-08-14 | Accepted |
| [VSC-0025](vsc-0025-step-libraries-are-read-not-imported.md) | Step libraries are found by reading them, never by importing them | 2026-11-11 | Accepted |
| [VSC-0026](vsc-0026-runs-use-the-workspaces-own-python-environment.md) | Runs use the workspace's own Python environment | 2026-11-11 | Accepted |
| [VSC-0027](vsc-0027-one-jpipe-menu-everywhere.md) | The same jPipe items, wherever a model is right-clicked | 2026-11-11 | Accepted |
| [VSC-0028](vsc-0028-settings-groups-are-named-as-a-path.md) | Settings groups are named as a path | 2026-11-13 | Accepted |
| [VSC-0029](vsc-0029-a-run-is-read-from-its-json-report.md) | A run is read from the runner's JSON report, and listed, not drawn as a tree | 2026-11-14 | Accepted |
| [VSC-0030](vsc-0030-dev-integrates-main-holds-releases.md) | `dev` integrates, `main` holds releases | 2026-11-15 | Accepted |
| [VSC-0031](vsc-0031-a-run-is-drawn-in-a-panel-of-its-own.md) | A run is drawn in a panel of its own, beside the editor | 2026-11-15 | Accepted |
| [VSC-0032](vsc-0032-each-release-names-the-oldest-tools-it-works-with.md) | Each release names the oldest tools it works with | 2026-11-19 | Accepted |
| [VSC-0033](vsc-0033-a-run-is-followed-from-its-events.md) | A run is followed from its events, which preview its report | 2026-11-21 | Accepted |
| [VSC-0034](vsc-0034-composed-models-are-read-from-the-compiler.md) | A composed model's elements are read from the compiler, never recomputed | 2026-11-22 | Accepted |
| [VSC-0035](vsc-0035-runs-run-independent-steps-together.md) | Runs run independent steps together, unless a setting says otherwise | 2026-11-23 | Accepted |
| [VSC-0036](vsc-0036-the-runner-is-a-chosen-release-or-a-development-copy.md) | The runner is a release chosen from PyPI, or a development copy | 2026-11-25 | Accepted |
| [VSC-0037](vsc-0037-where-a-run-runs-is-the-workspace-folder-unless-settings-say.md) | A run starts in the workspace folder and imports nothing of the project, unless settings say otherwise | 2026-12-06 | Accepted |
