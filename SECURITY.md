# Security policy

Agent Lock Manager is a coordination service: a flaw can let one agent overwrite another's work, so we treat correctness bugs in lease, fencing or takeover logic as security issues.

## Reporting

Please report privately through GitHub's **Report a vulnerability** (Security → Advisories) on this repository. Do not open a public issue. We aim to acknowledge within 3 business days.

## Scope

- Bypassing ranked acquisition, fencing, or the takeover conditions
- Cross-workspace access, or acting as another agent
- Text from one agent being interpreted as instructions by another agent's tooling (coordination text is data; see docs/design.md)
- Denial of service against a single workspace's coordinator

## Supported versions

Pre-1.0: only the latest `main` is supported.
