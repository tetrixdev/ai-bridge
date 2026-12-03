---
status: accepted
date: 2026-12-03
supersedes:
superseded_by:
revisit_when: npm drops or changes trusted publishing, the package moves to another repository or workflow file, or releases need a person's approval per version (staged publishing)
---
# Releases publish to npm by trusted publishing, without an npm token

## Context
The publish job signed in to npm with a long-lived granular access token
(`NPM_TOKEN`, bypassing 2FA). That token expired on 2026-12-03, and npm is
restricting such tokens: since August 2026 they can no longer change package
settings, and from about January 2027 they can no longer publish directly
([GitHub changelog, 8 Jul 2026](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/)).
Renewing it would buy at most a few months and keep a publish secret in the
repository's settings.

## Decision
`@tetrixdev/ai-bridge` has a trusted publisher on npmjs.com: GitHub Actions,
repository `tetrixdev/ai-bridge`, workflow `ci.yml`, no environment, allowed
to `npm publish` (set up by the package owner on 2026-12-03). The publish job
signs in over OIDC (`id-token: write`, already there for provenance) with
npm 11 (trusted publishing needs npm 11.5.1 or later and Node 22.14.0 or
later; Node 22 ships npm 10, and `node-version: 22` takes the newest 22.x),
no `NODE_AUTH_TOKEN` is set, and the publish job uses no dependency cache. The release flow itself is unchanged (decision
0001): publishing a GitHub release `vX.Y.Z` on main publishes that version.

## Consequences
- No npm secret to renew or leak; `NPM_TOKEN` can be deleted from the
  repository's secrets and the token revoked on npm.
- Renaming `ci.yml`, moving the publish job to another workflow file, or
  moving the repository breaks publishing until the trusted publisher on
  npmjs.com is changed to match.
- npm marks a new trusted publisher "pending validation" until the first
  publish through it, and drops it if nothing is published within 2 days
  (for this one: before 2026-12-05 21:31 UTC); the first release after this
  change validates it.
- npm is pinned to major 11 in the publish job, because npm 12 blocks
  dependency install scripts unless they are allowed (`npm approve-scripts`);
  moving to 12 is its own change.
