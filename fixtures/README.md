# Fixture area

`approved-50-v1.json` is the **builder-approved** article fixture revision
(approved 2026-12-27; approver `ziadgit`).

- **50 records across 10 small-web sources**, five records per source.
- **Link-and-attribution only.** Each record stores the URL, title, domain, and
  source name. There is **no excerpt, no quoted passage, and no article body** —
  the builder approved the shelf on that explicit scope.
- Every source entry carries its attribution wording and the approved terms
  scope, with the approver and approval timestamp.
- The candidate list was reviewed before approval; the sources are
  `manuelmoreale.com`, `jamesg.blog`, `blog.tobiasrevell.com`,
  `chriswiegman.com`, `ohhelloana.blog`, `andregarzia.com`, `www.manton.org`,
  `sarajoy.dev`, `andrewdoran.uk`, and `curtismchale.ca`.

This directory holds versioned fixture **source** files only. It must never
contain article bodies, credentials, or fetched content.

`npm run import:local -- validate fixtures/approved-50-v1.json` checks the
revision against the fixture-v1 validator: 50/50 rows accepted, zero issues.
`npm run import:verify` runs that exact revision through the local Convex-test
import boundary, then repeats the same content-addressed batch and checks the
exact 50-record public projection. The verification uses a fake administrator,
makes no source/model/metered request, and creates no Convex deployment.

FP-009 supplies the fixture-v1 validator and a synthetic 50-row fixture in the
local test suite. That synthetic fixture is test evidence, not source approval
and not an importable real-world shelf.
