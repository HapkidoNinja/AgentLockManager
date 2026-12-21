---
title: "Tenant enrollment and recovery codes; remove operator credential rotation"
labels: [type:security, area:worker, priority:P0, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Today the operator can rotate any tenant's credential and so take the tenant over. A tenant must hold its own credential, and the operator must never receive it. This implements the tenant credential recovery policy in #68.

**Do**
- `createTenant` returns a one-time enrollment code (24 h TTL), never a credential.
- The tenant redeems the code for its admin credential plus a recovery code. Only hashes are stored.
- Remove operator rotate.
- The recovery code rotates the credential. Tenant rotation keeps the old credential valid for up to 24 h.

**Acceptance**
- Operator POST rotate gives 403.
- A second or expired redemption gives 401.
- A tenant whose code was already used sees a `tenant_enrolled` event naming the actor.
- The recovery code rotates the credential.
- The tenant-route test matrix passes.

**Built** (docs/design.md, "Tenants", "Enrollment and recovery"):
- `POST /v1/tenants` (operator) returns `{tenant, enrollment: {id, code, expiresAt}}`: an `almenroll_` code valid 24 hours, and no credential. [Do 1]
- `POST /v1/tenants/<t>/enroll {code}` (no bearer) redeems it once for `{credential, recoveryCode}`. Only hashes are stored. A second, expired or wrong redemption, or an unknown tenant, is the same 401. [Do 2]
- `POST /v1/tenants/<t>/rotate` is the tenant administrator's only, with its current credential; the operator gets 403. The replaced credential works for 24 hours. [Do 3, Do 4]
- `POST /v1/tenants/<t>/recover {recoveryCode}` (no bearer) replaces the credential and the recovery code, and ends every older credential at once. [Do 4]
- Events: `tenant_enrolled` names the actor `{"role":"enrollment_code","tenantId","codeId"}`, and a later attempt with the same code (or an expired one) writes `tenant_enrollment_refused`, both readable by the tenant. Also `tenant_enrollment_issued`, `tenant_recovery_code_issued`, `tenant_credential_recovered`.
- Added in scope: `POST /v1/tenants/<t>/enrollment` (operator) issues a new code only while the tenant has not enrolled, for a code that expired unused; `POST /v1/tenants/<t>/recovery-code` gives a tenant created before this issue its first recovery code with its current credential, once (409 after). Existing tenants keep their credentials with no action.
- Tests: `tests/tenancy.test.ts` ("enrollment (issue 070)", "recovery codes (issue 070)", operator rotation), `tests/runtime-operator/enrollment.test.ts` (every acceptance line and "the tenant-route matrix"), and the updated `tests/runtime-operator/tenancy.test.ts`.

**Gate:** A and B - required before design partners.

**Depends on:** #69. Effort: 3 days.

**Related:** #49, #71.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W2.
