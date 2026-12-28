# Publish a free Gomsoon plugin

1. Put the plugin in a public GitHub repository. It may occupy the root or an independent subfolder. Follow the [plugin guide](../packages/plugin-sdk/README.md).
2. Include the English listing in `gomsoon-plugin.json`. Commit the files and create a stable release tag that matches the version. Keep setup commands in `build`.
3. From the owner's GitHub account, [submit the repository, folder and tag](https://github.com/gomsoon-org/gomsoon/issues/new?template=plugin-submit.yml). Keep the title prefix and field headings. Check the issue for the result. For organizations the bot must be able to verify an active GitHub organization owner. Inaccessible membership goes to a maintainer.
4. After publication, tag new releases in the same format. The bot checks every six hours. It reviews one new tag per plugin per scan, oldest first, up to four decisions per run. Use `v1.0.0` for a shared release cycle or `word-count-v1.0.0` for an independent one. Branch pushes alone do nothing. The prior approved revision stays available while the next one is pending.

```json
{
  "id": "word-count",
  "name": "Word count",
  "description": "Count words in a selection.",
  "requirements": { "gomsoon": ">=0.1.0" },
  "version": "1.0.0",
  "marketplace": {
    "free": true,
    "category": "Writing",
    "overview": "Select text and run Word count to see its length.",
    "cover": "media/cover.png",
    "screenshots": ["media/result.webp"]
  }
}
```

For `requirements.gomsoon`, automatic review accepts `*`, a full stable version such as `1.2.3`, a single comparator (`=`, `>`, `>=`, `<`, `<=`, `^` or `~`) with a full version, or a lower bound followed by an upper bound such as `>=0.1.0 <2.0.0`. Other npm range formats need maintainer review. The daemon still checks compatibility with the installed Gomsoon version.

The cover and screenshots are optional. Use up to ten screenshots. Commit PNG, JPEG or WebP files under the plugin folder and use relative paths. Media links in the catalog point to that exact commit. Use letters, digits, underscores, periods and hyphens in file and folder names. The ID `marketplace` is reserved.

The review reads the tagged Git tree and checks blob hashes without checking out the plugin, importing it, installing dependencies or executing commands. The complete installed folder goes to the configured reviewer, including images, setup commands and any public report text. Do not include secrets. Automatic review supports up to 64 files, 128 KiB of UTF-8 text and 3 MiB overall. Links, submodules, Git LFS pointers, unexpected binaries, incomplete trees, oversized requests and unverifiable releases need maintainer attention. Use short setup commands and include dependency locks. Review can miss harmful behavior. Plugins and setup programs run with the user's access.

## Report a revision

Use **Report plugin** in Gomsoon or [open a report](https://github.com/gomsoon-org/gomsoon/issues/new?template=plugin-report.yml) with the ID, full commit and evidence. For security vulnerabilities use [private reporting](https://github.com/gomsoon-org/gomsoon/security/advisories/new). Public reports may be read by anyone.

The bot locates the exact approved release in [history.json](history.json), even after an update. Report counts and reactions have no role. A proposed block needs a source citation and a second matching finding from a fresh review without the report or first answer. An unclear result leaves the catalog unchanged and flags the issue for maintainers. A merged block removes only the matching listing and adds the ID, commit and reason to [catalog.json](catalog.json). Other versions stay available. The site and daemon consume the catalog from `main` after merge.

## Review budget

All submissions, tagged releases, reports and manual runs share three model calls per Melbourne calendar day and per rolling 24 hours. The monthly ceiling is 99 calls, with at most 93 possible in a 31-day month. Unused slots do not carry over. A second assessment needs its own slot, and failed calls consume their reservations.

The website reserves each call in one SQLite statement on the shared catalog Durable Object. Only timestamps and calendar buckets are stored. Missing credentials, an unavailable counter or an exhausted budget stop the model call. New tags wait for the next scheduled scan. For held submissions or reports, rerun the review workflow with the issue number after capacity returns.

## Operator setup

Provision the same dedicated random `MARKET_QUOTA_KEY` as a Worker secret and a repository Actions secret. Never reuse the provider key. Keep model credentials out of old workflow runs that predate the quota gate.


Review is **off by default**. No review requests or publication jobs run until a maintainer opts in. The checked-in catalog starts empty. Do not submit production data or enable a billable service without approval.

1. Keep `main` protected with required CI and no bypass for the publisher. Keep squash merging enabled. Create the `marketplace: needs review` issue label. Keep the [marketplace checks](../.github/workflows/marketplace-checks.yml) workflow enabled.
2. Use a dedicated [GitHub App](https://github.com/actions/create-github-app-token) installed only on this repository, with read and write access for Contents, Issues and Pull requests and read access for Checks and Commit statuses. Set repository variable `MARKET_APP_ID`. Put the private key in environment secret `MARKET_APP_PRIVATE_KEY` under `marketplace-publisher`, restricted to `main`. Do not grant administration or branch protection bypass rights.
3. Configure a trusted HTTPS Chat Completions endpoint, including the endpoint path, in `MARKET_REVIEW_URL`, a model in `MARKET_REVIEW_MODEL` and a scoped key in Actions secret `MARKET_CAPPED_REVIEW_KEY` (leave the legacy `MARKET_REVIEW_KEY` unset). Use a model that supports JSON object responses, image inputs and the full review size. Disable tools, network access and code execution on the model service. Set a hard budget and rate limits before enabling public submissions. Each candidate or report may invoke the service twice. Check data retention and any charges for the chosen service and Actions account.
4. Set repository variable `MARKET_ENABLED` to `true` last. Run [Marketplace review](../.github/workflows/marketplace.yml) on `main` with an issue number to reprocess a request or with an empty input to check tags. Only newly opened forms start an issue review automatically. Edited issues can be retried by maintainers after checking the edits.

The read-only job handles the submitted Git objects and reviewer. A separate runner checks out the same trusted Gomsoon commit. It validates bounded decisions, comments on the issue, and proposes changes only to the two fixed JSON files on a fresh branch. The App creates a PR so normal CI runs. The publisher waits up to 15 minutes for successful `verify`, `relay-stack`, `marketplace-checks` and any other checks or statuses. It checks branch protection, the base and head commits, reviews and comments before requesting a squash merge at the exact reviewed head. It does not require GitHub's auto-merge setting.

If checks time out, the base moves, reviews are pending or a job fails, inspect the Actions run and any open PR before retrying. Resolve open comments and CI failures through the normal protected PR process. Check issues labeled `marketplace: needs review` for withheld releases, ownership changes and reports that need human review. For a held update, check the commit in the bot comment and use the submission form with that tag to request a fresh review. Later tags can still be reviewed. An unavailable model never approves a release. Disable `MARKET_ENABLED` to pause new runs.

For local verification use Node 22 and `node --test marketplace/*.test.mjs`. The fixtures use in-memory Git objects and mock API responses. No live issue, model or repository write is needed.
