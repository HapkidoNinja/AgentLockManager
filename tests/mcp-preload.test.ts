/// <reference types="node" />
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The first /mcp request in a test file loads src/mcp/server.ts, the MCP SDK and zod through Vitest's
// module runner: over a second alone and several times that on a busy machine. Inside a test that time
// counts against the test's 5 s; at the top of the file it does not. So every runtime test file that
// can reach /mcp loads the module itself, before its first test (issue #109).

const files = Object.fromEntries(
  ["runtime", "runtime-operator", "redteam"].flatMap((dir) =>
    readdirSync(`tests/${dir}`).filter((f) => f.endsWith(".test.ts")).map((f) => [`${dir}/${f}`, readFileSync(`tests/${dir}/${f}`, "utf8")]),
  ),
);
/** The MCP client, an /mcp/ URL, or `alm doctor`, which calls /mcp itself. */
const REACHES_MCP = /@modelcontextprotocol\/client|\/mcp\/|\brunDoctor\b/;
/** `import "…"` at the top, or `await import("…")` in a beforeAll. */
const LOADS_MCP = /import[ (]"\.\.\/\.\.\/src\/mcp\/server"/;

describe("runtime test files that reach /mcp", () => {
  const reaching = Object.keys(files).filter((f) => REACHES_MCP.test(files[f].replace(LOADS_MCP, "")));

  it("are found", () => {
    expect(reaching).toContain("runtime/mcp.test.ts");
    expect(reaching).toContain("runtime-operator/doctor.test.ts");
  });

  it.each(reaching)("%s loads the MCP server before its tests", (file) => {
    expect(files[file], 'add: import "../../src/mcp/server";').toMatch(LOADS_MCP);
  });
});
