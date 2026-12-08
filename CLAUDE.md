# CLAUDE.md

Library and CLI that run Stripe billing scenarios (trial converts, trial canceled, renewal fails, dispute) on Stripe Test Clocks.

## Commands

- `npm run build` cleans `dist/` and compiles `src/` with `tsc -p tsconfig.json`. This is also the typecheck.
- `npm test` builds, compiles `tests/` into `build-tests/`, then runs the unit tests with `node --test`. It uses an in-memory fake and never calls Stripe.
- `RUN_STRIPE_INTEGRATION=1 STRIPE_TEST_SECRET_KEY=sk_test_... npm run test:integration` runs the integration tests against real Stripe in test mode.
- There is no lint script.

## CI

- `ci.yml` runs `npm ci` and `npm test` on push to `main` and on pull requests, on Node 20, 22 and 24.
- `integration.yml` ("Stripe integration") runs on push to `main` and on `workflow_dispatch`, on Node 22. It runs only when the `STRIPE_TEST_KEY` secret (or `STRIPE_TEST_SECRET_KEY`) is set, refuses any key that is not `sk_test_` or `rk_test_`, and sweeps leftover clocks at the end.

## Release

- Published to npm as `stripe-clock-scenarios` (0.1.0 on 2026-12-08, from her account). No release workflow yet.
- `prepublishOnly` runs `npm test`.

## Rules

- Test mode only. Never weaken the checks that refuse a non test mode key (`src/lib/guard.ts`).
- The CLI reads the key only from `STRIPE_TEST_SECRET_KEY`. Do not add a flag for it, and never print a key.
- `npm test` must never talk to Stripe, even with a key in the environment.
- Keep the `stripe >=14.0.0 <24` peer range and Node `>=20` working.
- Source is TypeScript in `src/`. Do not edit `dist/` or `build-tests/`.
