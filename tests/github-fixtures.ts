// Loads the GitHub fixtures (tests/fixtures/github) and fills in their placeholders.

import checkRunRerequested from "./fixtures/github/check_run.rerequested.json";
import checkSuiteRerequested from "./fixtures/github/check_suite.rerequested.json";
import installationCreated from "./fixtures/github/installation.created.json";
import installationDeleted from "./fixtures/github/installation.deleted.json";
import installationReposRemoved from "./fixtures/github/installation_repositories.removed.json";
import ping from "./fixtures/github/ping.json";
import pullRequestClosed from "./fixtures/github/pull_request.closed.json";
import pullRequestOpened from "./fixtures/github/pull_request.opened.json";
import pullsFiles from "./fixtures/github/pulls.files.json";
import pullsGet from "./fixtures/github/pulls.get.json";

const FIXTURES = {
  ping,
  "pull_request.opened": pullRequestOpened,
  "pull_request.closed": pullRequestClosed,
  "check_suite.rerequested": checkSuiteRerequested,
  "check_run.rerequested": checkRunRerequested,
  "installation.created": installationCreated,
  "installation.deleted": installationDeleted,
  "installation_repositories.removed": installationReposRemoved,
  "pulls.get": pullsGet,
  "pulls.files": pullsFiles,
} as const;

export type FixtureName = keyof typeof FIXTURES;

/** The repository every fixture belongs to. */
export const REPO = { id: 1001, fullName: "example-org/example-repo", installationId: 4242 } as const;
export const HEAD_SHA = "1111111111111111111111111111111111111111";

/** A deep copy of a fixture with `{{AGENT_A}}` replaced. */
export function fixture(name: FixtureName, agentId = "agent-a"): any {
  return JSON.parse(JSON.stringify(FIXTURES[name]).replaceAll("{{AGENT_A}}", agentId));
}

/** The webhook event name for a payload fixture ("pull_request.opened" -> "pull_request"). */
export function eventOf(name: FixtureName): string {
  return name.split(".")[0];
}
