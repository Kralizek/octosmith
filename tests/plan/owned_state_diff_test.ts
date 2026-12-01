import { assertEquals } from "@std/assert";
import { diffOwnedCurrentState } from "../../packages/octosmith/mod.ts";

Deno.test("owned-state diff is empty for equal projections", () => {
  assertEquals(
    diffOwnedCurrentState(
      { settings: { hasIssues: true }, rulesets: [{ name: "main" }] },
      { rulesets: [{ name: "main" }], settings: { hasIssues: true } },
    ),
    [],
  );
});

Deno.test("owned-state diff names nested keys and collection members", () => {
  assertEquals(
    diffOwnedCurrentState(
      {
        repository: "repo-a",
        settings: { hasIssues: true, merge: { allowSquash: true } },
        rulesets: [
          { name: "protect-default-branch", enforcement: "active" },
          { name: "release", enforcement: "active" },
        ],
        teams: [{ team: "example-team", permission: "push" }],
        filesBaseSha: "commit-1",
      },
      {
        repository: "repo-a",
        settings: { hasIssues: true, merge: { allowSquash: false } },
        rulesets: [
          { name: "protect-default-branch", enforcement: "disabled" },
          { name: "tags", enforcement: "active" },
        ],
        teams: [{ team: "example-team", permission: "push" }],
        filesBaseSha: "commit-2",
      },
    ),
    [
      "filesBaseSha",
      "rulesets[protect-default-branch].enforcement",
      "rulesets[release]",
      "rulesets[tags]",
      "settings.merge.allowSquash",
    ],
  );
});

Deno.test("owned-state diff reports paths without leaking values", () => {
  const changed = diffOwnedCurrentState(
    {
      actions: {
        variables: [{ name: "EXAMPLE_VARIABLE", value: "before-value" }],
        secrets: ["EXAMPLE_SECRET"],
      },
      files: [{ path: "managed.yml", exists: true, content: "before-body" }],
    },
    {
      actions: {
        variables: [{ name: "EXAMPLE_VARIABLE", value: "after-value" }],
        secrets: ["EXAMPLE_SECRET", "OTHER_SECRET"],
      },
      files: [{ path: "managed.yml", exists: true, content: "after-body" }],
    },
  );

  assertEquals(changed, [
    "actions.secrets",
    "actions.variables[EXAMPLE_VARIABLE].value",
    "files[managed.yml].content",
  ]);
  for (const value of ["before-value", "after-value", "after-body"]) {
    assertEquals(JSON.stringify(changed).includes(value), false);
  }
});

Deno.test("owned-state diff reports added and removed top-level keys", () => {
  assertEquals(
    diffOwnedCurrentState(
      { repository: "repo-a", bootstrapFile: { sha: "a" } },
      { repository: "repo-a", replay: { files: [] } },
    ),
    ["bootstrapFile", "replay"],
  );
});

Deno.test("owned-state diff does not collapse duplicate member identities", () => {
  assertEquals(
    diffOwnedCurrentState(
      { rules: [{ type: "x", value: 1 }, { type: "x", value: 2 }] },
      { rules: [{ type: "x", value: 3 }, { type: "x", value: 2 }] },
    ),
    ["rules"],
  );
  assertEquals(
    diffOwnedCurrentState(
      { rules: [{ type: "x", value: 1 }] },
      { rules: [{ type: "x", value: 1 }, { type: "x", value: 2 }] },
    ),
    ["rules"],
  );
});

Deno.test("owned-state diff reports reordered arrays", () => {
  assertEquals(
    diffOwnedCurrentState(
      { rules: [{ type: "a", value: 1 }, { type: "b", value: 2 }] },
      { rules: [{ type: "b", value: 2 }, { type: "a", value: 1 }] },
    ),
    ["rules"],
  );
  assertEquals(
    diffOwnedCurrentState(
      { settings: { topics: ["a", "b"] } },
      { settings: { topics: ["b", "a"] } },
    ),
    ["settings.topics"],
  );
  assertEquals(
    diffOwnedCurrentState([{ name: "a" }, { name: "b" }] as never, [
      { name: "b" },
      { name: "a" },
    ] as never),
    ["(state)"],
  );
});
