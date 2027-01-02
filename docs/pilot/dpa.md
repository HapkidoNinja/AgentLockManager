**DRAFT - for counsel review**

# Data processing terms (design-partner pilot)

These terms are part of the [design-partner agreement](agreement.md) and apply to personal data the Operator processes for the Partner in the Service. They are written with GDPR Article 28 in mind. [Counsel: confirm which laws apply to each partner (GDPR, UK GDPR, CCPA/CPRA, others) and adapt.]

Row ids such as W2 refer to the [data inventory](data-inventory.md).

## 1. Roles

The Partner decides which people's data goes into the Service and is the controller (or a processor for its own customers). The Operator is the processor. [Counsel: confirm the Operator's role for request logs (L9) and account records (R1 to R8), where it may be a controller.]

## 2. Instructions

The Operator processes personal data only on the Partner's documented instructions, which are the agreement, these terms, and what the Partner's administrators and agents do through the Service. If the law requires other processing, the Operator tells the Partner first, unless the law forbids it. The Operator tells the Partner if it believes an instruction breaks the law.

The Operator does not sell the data, use it for advertising, or use it to train models. [Operator to confirm before signing.]

## 3. Confidentiality

Only people who need access to run, secure or support the Service get it, and they are bound to confidentiality. The Operator has platform-level access to stored data, as [scope and limits](scope-and-limits.md#1-the-operator-has-platform-level-access) explains, and uses it only for those purposes.

## 4. Security

The Operator keeps at least the measures in [Annex B](#annex-b-security-measures), and does not weaken them during the pilot. The Partner has read them, including what is not in place, and has decided that they suit the data it will put in the Service.

## 5. Subprocessors

The Partner agrees to the subprocessors in [Annex C](#annex-c-subprocessors). The Operator gives [14] days' notice before adding or replacing one. If the Partner reasonably objects and there is no solution, it can end the pilot. The Operator is responsible for its subprocessors' processing as for its own.

## 6. Helping the Partner

**Requests from individuals.** The Operator passes on any request it receives and helps the Partner answer it. The Partner can read most of the data itself through the API. **The Service cannot correct or delete one person's data inside a workspace.** Data in agent records and token labels (W2, W3) goes only when the workspace is deleted; ledger entries (W9, and W25 for those about approvals) go at the end of their retention periods, and those that explain the present state of an approval stay until it changes. The Partner should avoid entering names, and can delete and recreate a workspace if needed. [Counsel: is this acceptable, or is an erasure feature needed before signing?]

**Assessments.** The Operator gives reasonable help with data protection impact assessments and with questions from authorities.

## 7. Personal data breaches

The Operator tells the Partner without undue delay, and within [48] hours, after becoming aware of a breach affecting the Partner's personal data. The notice says what is known about its nature, the data and people affected, the likely consequences and the measures taken. More follows as it becomes known. Logs last at most 7 days, which can limit what an investigation finds.

## 8. Deletion and return

- **During the pilot** the Partner can delete a workspace or its tenant itself, and set how long the ledger (W9), its entries about approvals (W25) and retry results (W5) are kept.
- **At the end** the Partner deletes its tenant, or the Operator does within [14] days.
- **Recovery window.** Deleted data can be recovered from the platform's point-in-time history for **up to 30 days**, and not after that. The same is true of ledger rows and daily usage counts removed at their age limit. The Operator does not restore deleted data unless the Partner asks in writing or the law requires it.
- **Logs** (L1 to L9) are kept for **at most 7 days** and are not removed earlier.
- **What stays:** one record with the tenant id, the time, the role that deleted it and counts (R5). It holds no personal data unless the tenant id names a person.
- **Return.** There is no one-step export. The Partner can read its data through the API before deleting it, and the Operator gives reasonable help.
- **Proof.** The Service's reply to a deletion states that no rows are left in the workspace. The Operator confirms deletion in writing on request.

## 9. Information and audit

The Operator gives the Partner the information needed to show compliance with these terms. The Service's source is available to read. The Partner can audit once during the pilot, or after a breach, with [14] days' notice, at its own cost, and without access to other partners' data. There is no SOC 2 report or independent audit to share.

## 10. International transfers

The Service does not restrict the region where data is stored or processed. [Counsel: transfer mechanism, such as standard contractual clauses and module, the Operator's location, and Cloudflare's own terms. If a partner needs regional storage, that is a product change.]

## 11. Liability and precedence

Liability follows section 11 of the agreement. [Counsel.] For personal data, these terms come before the agreement.

## Annex A: The processing

| | |
|---|---|
| **Subject and purpose** | Coordinating the Partner's software agents: leases, audit trail, merge check, support |
| **Duration** | The pilot, then the deletion periods in section 8 |
| **People** | The Partner's developers, administrators and contractors; authors of pull requests in connected repositories, including outside contributors |
| **Sensitive data** | None intended. The Partner agrees not to enter special categories of data, payment card data, health data or secrets |

| Personal data | Inventory rows | Kept for |
|---|---|---|
| GitHub logins of agents' owners | W2 (`meta.github`) | Until the workspace is deleted |
| GitHub logins of pull request authors | W13 | While the pull request is open, or longer if GitHub's notice of its closing is missed |
| GitHub account names, alone or in repository and workspace names | W13, W19, R2, R4, R6, R7, L9, X5, X7 | As the inventory says for each row |
| Names or details typed into free text (names, labels, purposes, reasons, notes, descriptions) | W1, W2, W3, W4, W5, W8, W9, W21, W23, W24, W25, R1, R4, R5, R7, R10, X7 | As the inventory says for each row |
| Activity of agents that belong to one person (times, resources, days active, last contact) | W4, W5, W7, W8, W9, W12, W20, W21, W22, X7 | W9: 30 days by default, its entries about approvals 1 year (W25). W20: 30 days. W7: 90 days. W5: 24 hours by default. W12: until revoked. W21 and W22: as the inventory says |
| Personal data in branch names and file paths | W4, W5, W7, W9, W13, W14, W20, W21, W22, X7 | As the inventory says for each row |
| IP address, approximate location, client details | L9; the IP address alone also in M5 | L9: at most 7 days. M5: not stored; counted over 10-second periods |
| Pull request descriptions and diffs | M1, M2 | Not stored; in memory while handled |

## Annex B: Security measures

**In place, in the code:**

- Every route except the health check, the static dashboard page, GitHub's signed webhook, and enrollment and recovery with a one-time code needs a bearer credential. A deployment without its operator secret serves nothing.
- Tokens, credentials and codes are 256-bit random values, stored only as SHA-256 hashes. The exceptions are the signing secrets of probes (W11) and of the Partner's security webhook (R9, R10), stored readable because the Service signs with them, and the address of the Partner's Slack channel (W11), if it set one, stored readable because the Service sends to it.
- Agent tokens expire after 90 days by default. Tokens can be revoked at once.
- Tenants are separated by two independent checks, in the router and in each workspace. Refusals are logged.
- The operator credential cannot open a tenant's workspaces or reset its credential.
- GitHub deliveries are checked by signature. GitHub access tokens are short-lived and not stored: the merge check's are limited to one repository, and the hourly comparison with GitHub uses a read-only one for the repositories the Partner gave the App.
- Text from agents is limited in length, checked for hidden characters, and marked as untrusted when shown to other agents.
- Requests are limited per token, workspace, tenant and client IP address. Each tenant has quotas.
- Administrative changes are recorded with the credential that made them. The operator must give a reason for each change to a tenant.
- If the Partner sets a security webhook, the Service sends it a signed notice of each such change and of changes to the tenant's credentials.
- Deletion is checked: the Service counts remaining rows before reporting success.

**Provided by the platform:** transport encryption, encryption at rest and physical security, under Cloudflare's terms. [Operator: confirm and cite Cloudflare's current documents.]

**To be confirmed by the Operator before signing:** [multi-factor authentication and a list of people with access to the Cloudflare and GitHub accounts; where the operator secret and App key are kept; device security.]

**Not in place:** customer-held encryption keys; a record visible to the Partner of platform-level access; single sign-on; a rehearsed restore (it is built, but the drill on the deployed service has not been run); an independent audit.

## Annex C: Subprocessors

| Who | What for | Data | Where |
|---|---|---|---|
| Cloudflare, Inc. | Hosting, storage, recovery history, logs | All rows | Not restricted by the Service |
| GitHub, Inc. | Sends pull request notifications and receives check results, if the Partner installs the App | W13, W14, W19, X1 | GitHub's terms. [Counsel: subprocessor, or the Partner's own provider?] |
| Slack (Slack Technologies, LLC) | Receives messages about waiting agents, if the Partner sets the address of a channel | X7 | Slack's terms with the Partner. [Counsel: subprocessor, or the Partner's own provider?] |
| [Support channel provider] | Support messages | What the Partner sends | [LOCATION] |
