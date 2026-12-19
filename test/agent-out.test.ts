import { describe, expect, test } from "bun:test";
import path from "node:path";
import { resolveAgentOut } from "../src/services/download.ts";

const ROOT = path.resolve("/tmp/coursera-root");

describe("resolveAgentOut (MCP `out`)", () => {
  test("accepts a folder inside an allowed root", () => {
    expect(resolveAgentOut(path.join(ROOT, "duke", "course-a"), [ROOT])).toBe(path.join(ROOT, "duke", "course-a"));
  });

  test("rejects a folder outside every allowed root", () => {
    expect(() => resolveAgentOut(path.resolve("/etc/somewhere"), [ROOT])).toThrow();
  });

  test("rejects climbing out with ..", () => {
    expect(() => resolveAgentOut(path.join(ROOT, "..", "elsewhere"), [ROOT])).toThrow();
  });

  test("rejects UNC paths", () => {
    expect(() => resolveAgentOut("\\\\server\\share\\x", [ROOT])).toThrow();
  });

  test("no out means the default folder (undefined)", () => {
    expect(resolveAgentOut(undefined, [ROOT])).toBeUndefined();
  });
});
