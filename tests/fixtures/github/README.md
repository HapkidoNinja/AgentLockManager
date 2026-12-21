# GitHub fixtures

Webhook payloads and REST responses for the merge check tests (docs/issues/007), in the shape GitHub documents for each event and endpoint, trimmed to the fields that matter. The names are placeholders: `example-org/example-repo`, installation `4242` (`4343` after a reinstall: GitHub gives a new id), App `12345`.

`installation.deleted`, `installation.created` and `installation_repositories.removed` are the uninstall, reinstall and repository removal of docs/issues/076. These payloads have no `repository`, only lists of them.

`{{AGENT_A}}` is replaced by a real agent id before a test signs and sends a payload, because agent ids are issued by the service.

The description in `pull_request.opened.json` carries a line that tries to give instructions. It is there on purpose: pull request text is data, and the check must neither act on it nor render it as anything but quoted text.
