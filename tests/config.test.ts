import { describe, expect, it } from "vitest";
import { flag, isHosted, isNotConfigured, isSecured, requiresTenant } from "../src/core/config";

// Deployment mode (docs/issues/069). Pure functions of the environment.

describe("deployment config", () => {
  it("reads a flag as on only for exactly 'true' or '1'", () => {
    expect(flag("true")).toBe(true);
    expect(flag("1")).toBe(true);
    for (const v of [undefined, "", "false", "0", "TRUE", "yes", " true"]) expect(flag(v)).toBe(false);
  });

  it("fails closed: no secret and no ALLOW_OPEN_MODE is not configured", () => {
    expect(isNotConfigured({})).toBe(true);
    expect(isNotConfigured({ API_TOKEN: "" })).toBe(true);
    expect(isNotConfigured({ ALLOW_OPEN_MODE: "false" })).toBe(true);
    expect(isNotConfigured({ ALLOW_OPEN_MODE: "true" })).toBe(false);
    expect(isNotConfigured({ API_TOKEN: "s" })).toBe(false);
    expect(isNotConfigured({ API_TOKEN: "s", ALLOW_OPEN_MODE: "true" })).toBe(false);
  });

  it("is secured only when a secret is set, whatever ALLOW_OPEN_MODE says", () => {
    expect(isSecured({})).toBe(false);
    expect(isSecured({ ALLOW_OPEN_MODE: "true" })).toBe(false);
    expect(isSecured({ API_TOKEN: "s", ALLOW_OPEN_MODE: "true" })).toBe(true);
  });

  it("hosted mode forces the tenant requirement", () => {
    expect(isHosted({})).toBe(false);
    expect(requiresTenant({})).toBe(false);
    expect(requiresTenant({ GITHUB_REQUIRE_TENANT: "true" })).toBe(true);
    expect(requiresTenant({ HOSTED_MODE: "true" })).toBe(true);
    expect(requiresTenant({ HOSTED_MODE: "true", GITHUB_REQUIRE_TENANT: "false" })).toBe(true);
  });
});
