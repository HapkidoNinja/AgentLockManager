**DRAFT - for counsel review**

# Design-partner agreement

Text in [brackets] is to be completed or decided. This draft is not an offer and binds nobody until both parties sign a final version.

**Between** [OPERATOR LEGAL NAME, ADDRESS] ("**Operator**") **and** [PARTNER LEGAL NAME, ADDRESS] ("**Partner**"). **Start date:** [DATE].

## 1. What this is

The Operator runs a hosted pilot of Agent Lock Manager (the "**Service**"), which coordinates software agents working on shared resources. The Partner will use it with its own teams and tell the Operator whether it is useful. The Service is a pre-release product, and the purpose of the pilot is to learn.

These documents are part of this agreement:

- [Scope and limitations](scope-and-limits.md)
- [Support and incident escalation](support.md)
- [Data processing terms](dpa.md)

The [privacy notice](privacy.md) and [data inventory](data-inventory.md) describe the data involved. If documents conflict, the data processing terms come first for personal data, then this agreement, then the others.

## 2. Term

The pilot lasts [8 to 12] weeks from the start date. The parties can extend it in writing. Either party can end it at any time with [7] days' written notice, or at once for a serious breach or security risk.

## 3. What each party does

**The Operator will:**

- provide one tenant on a deployment shared with other design partners;
- give the onboarding help and support described in the support document;
- tell the Partner before a change that removes a feature the Partner uses, stores new kinds of data or keeps data longer;
- tell the Partner about security incidents as the data processing terms say.

**The Partner will:**

- name one tenant administrator and one backup contact;
- keep its credential, recovery code and agent tokens secret, and revoke a token it believes has leaked;
- keep its existing safeguards (reviews, backups, deploy approvals) in place and not rely on the Service as the only one;
- install the GitHub App only on repositories it is entitled to connect;
- not put secrets, or personal data beyond what is needed, in the Service's text fields;
- not try to reach another tenant's data or overload the Service. Good-faith security reports under the [security policy](../../SECURITY.md) are welcome;
- meet the Operator for about [30 minutes every two weeks], and review with it which reported conflicts were real.

## 4. Fees

The pilot is [free of charge]. Neither party has to enter into a paid agreement afterwards. [Paid-pilot alternative: FEE AND TERMS.]

## 5. Credentials and recovery

The Operator creates the tenant and passes the Partner a one-time enrollment code. The Partner exchanges it for an administrator credential and a recovery code, which are shown once, to the Partner only.

**Recovery policy:**

> Tenant credential recovery policy: the operator cannot reset tenant credentials. Losing both the credential and the recovery code means deletion and re-onboarding.

In practice:

- If the credential is lost or stolen, the recovery code replaces both. Every earlier credential stops working at once.
- If both are lost, nobody can administer the tenant. The Operator deletes it on the Partner's written request, after checking that the request comes from [the Partner's named contacts], and onboards the Partner again. The old tenant's workspaces, agents, settings and ledger are lost.
- The Partner should store the two in separate entries of a password manager that more than one trusted person can open.

## 6. What the Partner accepts

The Partner has read the scope and limitations, and in particular understands that:

- the Operator has platform-level access to the deployment, including stored data;
- the Operator sees each enrollment code once;
- the MCP tools and the GitHub merge check are advisory;
- the Claude Code hook fails closed: edits are blocked while the Service is unreachable;
- Cursor is advisory only;
- merge queues are not supported.

## 7. Data

The Partner's data stays the Partner's. The Operator uses it only to run, secure, support and measure the pilot, as the data processing terms and privacy notice say. The Operator can use counts and timings that identify neither the Partner nor any person to improve the product and describe the pilot's results.

## 8. Confidentiality

Each party keeps the other's non-public information confidential, uses it only for the pilot, and protects it with reasonable care, for the term and [2] years after. This does not cover information that is public, already known, independently developed, or that the law requires to be disclosed. The Operator does not name the Partner publicly without written consent.

## 9. Feedback and intellectual property

The Operator owns the Service. The Partner owns its data, code and systems. The Operator can use the Partner's feedback freely, without identifying the Partner. The source-available code is licensed separately under [FSL-1.1-ALv2](../../LICENSE.md); this agreement does not change that license.

## 10. No warranty

The Service is provided **as is**, for evaluation. The Operator does not promise that it is error-free, always available or able to prevent every conflict between agents. [Counsel: warranty disclaimer in the form required by the governing law.]

## 11. Liability

[Counsel: limitation of liability, including the cap for a free pilot, excluded losses, carve-outs for confidentiality and data protection, and liabilities that cannot be limited by law.]

## 12. When it ends

- The Partner can delete its tenant itself at any time. If it has not done so within [14] days after the end, the Operator deletes it.
- The Partner should first read out anything it wants to keep. There is no one-step export.
- **Deletion is final after the 30-day recovery window.** Until then the Operator can technically recover the data, and will do so only if the Partner asks in writing or the law requires it. Logs last up to 7 days. One record that the tenant was deleted is kept.
- The Partner uninstalls the GitHub App, stops requiring the merge check, and removes the hook and MCP settings from its machines. Until it does, the hook blocks edits and a required check stays pending.
- Sections 5 (recovery policy), 7 to 11 and 13 continue.

## 13. General

[Counsel: governing law and courts, notices, assignment, entire agreement, changes in writing, export control, insurance if any.]

## Signatures

| | Operator | Partner |
|---|---|---|
| Name | | |
| Title | | |
| Date | | |
| Signature | | |

**Partner contacts:** tenant administrator [NAME, CONTACT]; backup [NAME, CONTACT]; security and privacy [NAME, CONTACT].
