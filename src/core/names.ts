// What may name a tenant or a workspace: one rule for the service, the GitHub mapping and the client.
// No imports, so the packed client can use it too.

/** 1 to 40 lower-case letters, digits and hyphens, not starting or ending with a hyphen. */
export const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** 1 to 128 letters, digits, '.', '_' and '-', but not "." or "..", which a URL reads as steps in the path. */
export const WORKSPACE_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;

/** "." and "..": no URL can carry them as a name. */
export function isDotName(name: string): boolean {
  return name === "." || name === "..";
}
