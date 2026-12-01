import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type {
  CurrentRepositorySettings,
  DesiredState,
} from "@octosmith/octosmith";
import {
  GitHubRequestError,
  readCurrentState,
  type RepositoryStateSource,
} from "@octosmith/octosmith";
import { currentRepositorySettings } from "../plan/fixtures.ts";

class FakeStateSource implements RepositoryStateSource {
  readonly calls: string[] = [];
  readonly fileBranches: (string | undefined)[] = [];

  getRepositorySettings(repository: string) {
    this.calls.push("settings:" + repository);
    return Promise.resolve(currentRepositorySettings());
  }

  getCustomProperties(repository: string) {
    this.calls.push("properties:" + repository);
    return Promise.resolve({
      keep: "yes",
      extra: "preserve-only-in-strict",
    });
  }

  getActionsSettings(repository: string) {
    this.calls.push("actions:" + repository);
    return Promise.resolve({
      enabled: true,
      allowedActions: "all" as const,
      shaPinningRequired: false,
    });
  }

  getActionsOidcSettings(repository: string) {
    this.calls.push("actions-oidc:" + repository);
    return Promise.resolve({
      subjectClaimTemplate: { source: "organization" as const },
      immutableSubject: true,
    });
  }

  getTeams(repository: string) {
    this.calls.push("teams:" + repository);
    return Promise.resolve([
      {
        team: "owned",
        permission: { kind: "built-in" as const, name: "pull" as const },
      },
      {
        team: "extra",
        permission: { kind: "built-in" as const, name: "push" as const },
      },
    ]);
  }

  getLabels(repository: string) {
    this.calls.push("labels:" + repository);
    return Promise.resolve([
      { name: "Security", color: "b60205", description: "managed" },
      { name: "unmanaged", color: "ffffff", description: "leave alone" },
    ]);
  }

  getActionsSecrets(repository: string) {
    this.calls.push("actions-secrets:" + repository);
    return Promise.resolve(["OWNED", "EXTRA"]);
  }

  getActionsVariables(repository: string) {
    this.calls.push("actions-variables:" + repository);
    return Promise.resolve([
      { name: "OWNED", value: "1" },
      { name: "EXTRA", value: "2" },
    ]);
  }

  getDependabotSecrets(repository: string) {
    this.calls.push("dependabot-secrets:" + repository);
    return Promise.resolve(["OWNED_DEPENDABOT", "EXTRA_DEPENDABOT"]);
  }

  getRulesets(repository: string) {
    this.calls.push("rulesets:" + repository);
    return Promise.resolve([
      {
        id: 1,
        name: "owned",
        target: "push" as const,
        enforcement: "active" as const,
        bypassActors: [],
        rules: [],
      },
      {
        id: 2,
        name: "extra",
        target: "push" as const,
        enforcement: "active" as const,
        bypassActors: [],
        rules: [],
      },
    ]);
  }

  getEnvironments(repository: string) {
    this.calls.push("environments:" + repository);
    return Promise.resolve([
      {
        name: "owned",
        secrets: ["OWNED_SECRET", "EXTRA_SECRET"],
        variables: [
          { name: "OWNED_VARIABLE", value: "1" },
          { name: "EXTRA_VARIABLE", value: "2" },
        ],
      },
      { name: "extra", secrets: [], variables: [] },
    ]);
  }

  getBranchHead(repository: string, branch: string) {
    this.calls.push("branch:" + repository + ":" + branch);
    return Promise.resolve("head");
  }

  getFile(repository: string, path: string, branch?: string) {
    this.calls.push("file:" + repository + ":" + path);
    this.fileBranches.push(branch);

    return Promise.resolve(
      path === "exists.txt"
        ? { path, content: "current", sha: "sha" }
        : undefined,
    );
  }
}

Deno.test("labels are read only when declared and explicit ownership is case-insensitive", async () => {
  const source = new FakeStateSource();
  const base = { repository: "sample", template: "issues" };
  await readCurrentState(source, base);
  assertEquals(source.calls.includes("labels:sample"), false);
  const desired = { ...base, labels: [{ name: "security", color: "b60205" }] };
  const explicit = await readCurrentState(source, desired);
  assertEquals(explicit.labels, [{
    name: "Security",
    color: "b60205",
    description: "managed",
  }]);
  const strict = await readCurrentState(source, {
    ...desired,
    collections: "strict",
  });
  assertEquals(strict.labels?.length, 2);
});

Deno.test("authoritative files use an immutable snapshot even with no managed paths", async () => {
  const source = new FakeStateSource();
  const desired = { repository: "sample", template: "code", files: [] };
  const empty = await readCurrentState(source, desired, undefined, {
    authoritativeFiles: true,
  });
  assertEquals(empty.filesBaseSha, "head");
  assertEquals(empty.filesBranch, "main");
  assertEquals(source.calls, ["settings:sample", "branch:sample:main"]);
  await readCurrentState(
    source,
    {
      ...desired,
      files: [{ path: "exists.txt", ensure: "exact", content: "desired" }],
    },
    undefined,
    { authoritativeFiles: true },
  );
  assertEquals(source.fileBranches, ["head"]);
});

Deno.test("current-state reader fetches only desired resource families", async () => {
  const source = new FakeStateSource();

  const state = await readCurrentState(source, {
    repository: "sample",
    template: "code",
    settings: { hasIssues: true },
    actions: { variables: [{ name: "OWNED", value: "1" }] },
    files: [
      { path: "exists.txt", ensure: "exact", content: "desired" },
      { path: "missing.txt", ensure: "exists", content: "seed" },
    ],
  });

  assertEquals(state.actions.variables, [{ name: "OWNED", value: "1" }]);
  assertEquals(state.files, [{
    path: "exists.txt",
    content: "current",
    sha: "sha",
  }]);
  assertEquals(source.calls.sort(), [
    "actions-variables:sample",
    "branch:sample:main",
    "file:sample:exists.txt",
    "file:sample:missing.txt",
    "settings:sample",
  ]);
});

Deno.test("file reads use the desired execution branch and saved operations override it", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "code",
    defaultBranchDrift: "enforce",
    settings: { defaultBranch: "release" },
    files: [{ path: "exists.txt", ensure: "exists", content: "seed" }],
  };
  const freshSource = new FakeStateSource();
  const fresh = await readCurrentState(freshSource, desired);
  assertEquals(fresh.filesBranch, "release");
  assertEquals(freshSource.fileBranches, ["release"]);

  const replaySource = new FakeStateSource();
  const replay = await readCurrentState(replaySource, desired, [
    {
      type: "update-repository-settings",
      settings: { defaultBranch: "reviewed" },
    },
    { type: "delete-file", path: "replay-only.txt", sha: "reviewed-sha" },
  ]);
  assertEquals(replay.filesBranch, "reviewed");
  assertEquals(replaySource.fileBranches, ["reviewed", "reviewed"]);
  assertEquals(
    replaySource.calls.includes("file:sample:replay-only.txt"),
    true,
  );
});

Deno.test("OIDC-only ownership reads only the OIDC endpoint family", async () => {
  const source = new FakeStateSource();

  const state = await readCurrentState(source, {
    repository: "sample",
    template: "code",
    actions: {
      oidc: {
        subjectClaimTemplate: { source: "organization" },
      },
    },
  });

  assertEquals(state.actions.oidc, {
    subjectClaimTemplate: { source: "organization" },
    immutableSubject: true,
  });
  assertEquals(source.calls.sort(), [
    "actions-oidc:sample",
    "settings:sample",
  ]);
});

Deno.test("explicit current-state reading keeps only named owned members", async () => {
  const source = new FakeStateSource();
  const state = await readCurrentState(source, fullDesired());

  assertEquals(state.customProperties, { keep: "yes" });
  assertEquals(state.teams.map((item) => item.team), ["owned"]);
  assertEquals(state.actions.secrets, ["OWNED"]);
  assertEquals(state.actions.variables.map((item) => item.name), ["OWNED"]);
  assertEquals(state.rulesets.map((item) => item.name), ["owned"]);
  assertEquals(state.environments, [{
    name: "owned",
    secrets: ["OWNED_SECRET"],
    variables: [{ name: "OWNED_VARIABLE", value: "1" }],
  }]);
});

Deno.test("explicit current-state reading preserves members for explicit clears", async () => {
  const source = new FakeStateSource();
  const state = await readCurrentState(source, {
    repository: "sample",
    template: "code",
    environments: [{
      name: "owned",
      secrets: [],
      variables: [],
    }],
  });

  assertEquals(state.environments, [{
    name: "owned",
    secrets: ["OWNED_SECRET", "EXTRA_SECRET"],
    variables: [
      { name: "OWNED_VARIABLE", value: "1" },
      { name: "EXTRA_VARIABLE", value: "2" },
    ],
  }]);
});

Deno.test("strict current-state reading preserves complete named collections", async () => {
  const source = new FakeStateSource();
  const state = await readCurrentState(source, {
    ...fullDesired(),
    collections: "strict",
  });

  assertEquals(state.customProperties, {
    keep: "yes",
    extra: "preserve-only-in-strict",
  });
  assertEquals(state.teams.map((item) => item.team), ["owned", "extra"]);
  assertEquals(state.actions.secrets, ["OWNED", "EXTRA"]);
  assertEquals(
    state.actions.variables.map((item) => item.name),
    ["OWNED", "EXTRA"],
  );
  assertEquals(
    state.dependabot.secrets,
    ["OWNED_DEPENDABOT", "EXTRA_DEPENDABOT"],
  );
  assertEquals(state.rulesets.map((item) => item.name), ["owned", "extra"]);
  assertEquals(
    state.environments.map((item) => item.name),
    ["owned", "extra"],
  );
});

Deno.test("repository settings are always loaded", async () => {
  const source = new FakeStateSource();
  const state = await readCurrentState(source, {
    repository: "sample",
    template: "code",
  });

  assertEquals(
    state.settings as CurrentRepositorySettings,
    currentRepositorySettings(),
  );
  assertEquals(source.calls, ["settings:sample"]);
});

function fullDesired(): DesiredState {
  return {
    repository: "sample",
    template: "code",
    customProperties: { keep: "yes" },
    actions: {
      enabled: true,
      secrets: [{ name: "OWNED", source: "OWNED_SOURCE" }],
      variables: [{ name: "OWNED", value: "1" }],
    },
    dependabot: {
      secrets: [{ name: "OWNED_DEPENDABOT", source: "DEPENDABOT_SOURCE" }],
    },
    teams: [{
      team: "owned",
      permission: { kind: "built-in", name: "pull" },
    }],
    rulesets: [{ name: "owned" }],
    environments: [{
      name: "owned",
      secrets: [{ name: "OWNED_SECRET", source: "ENV_SECRET_SOURCE" }],
      variables: [{ name: "OWNED_VARIABLE", value: "1" }],
    }],
  };
}

class AgentsStateSource extends FakeStateSource {
  getAgentsSecrets(repository: string) {
    this.calls.push("agents-secrets:" + repository);
    return Promise.resolve(["OWNED_AGENT", "EXTRA_AGENT"]);
  }

  getAgentsVariables(repository: string) {
    this.calls.push("agents-variables:" + repository);
    return Promise.resolve([
      { name: "OWNED_AGENT", value: "1" },
      { name: "EXTRA_AGENT", value: "2" },
    ]);
  }
}

const agentsDesired: DesiredState = {
  repository: "sample",
  template: "code",
  agents: {
    secrets: [{ name: "OWNED_AGENT", source: "OWNED_AGENT" }],
    variables: [{ name: "OWNED_AGENT", value: "1" }],
  },
};

Deno.test("Agents values are read only when declared", async () => {
  const source = new AgentsStateSource();
  const state = await readCurrentState(source, {
    repository: "sample",
    template: "code",
    actions: { secrets: [] },
  });

  assertEquals(state.agents, undefined);
  assertEquals(
    source.calls.some((call) => call.startsWith("agents-")),
    false,
  );

  const secretsOnly = new AgentsStateSource();
  const secretsState = await readCurrentState(secretsOnly, {
    repository: "sample",
    template: "code",
    agents: { secrets: [] },
  });
  // Explicit mode owns only declared names, so an empty list owns nothing.
  assertEquals(secretsState.agents, { secrets: [], variables: [] });
  assertEquals(secretsOnly.calls.sort(), [
    "agents-secrets:sample",
    "settings:sample",
  ]);
});

Deno.test("Agents values follow explicit and strict collection ownership", async () => {
  assertEquals(
    (await readCurrentState(new AgentsStateSource(), agentsDesired)).agents,
    {
      secrets: ["OWNED_AGENT"],
      variables: [{ name: "OWNED_AGENT", value: "1" }],
    },
  );
  assertEquals(
    (await readCurrentState(new AgentsStateSource(), {
      ...agentsDesired,
      collections: "strict",
    })).agents,
    {
      secrets: ["OWNED_AGENT", "EXTRA_AGENT"],
      variables: [
        { name: "OWNED_AGENT", value: "1" },
        { name: "EXTRA_AGENT", value: "2" },
      ],
    },
  );
});

Deno.test("unavailable Agents settings report a clear error", async () => {
  for (
    const [status, kind] of [[403, "variables"], [404, "secrets"]] as const
  ) {
    class UnavailableSource extends AgentsStateSource {
      override getAgentsSecrets(repository: string) {
        return kind === "secrets"
          ? Promise.reject(
            new GitHubRequestError(
              status,
              "Not Found",
              JSON.stringify({ message: "Not Found" }),
            ),
          )
          : super.getAgentsSecrets(repository);
      }

      override getAgentsVariables(repository: string) {
        return kind === "variables"
          ? Promise.reject(
            new GitHubRequestError(
              status,
              "Forbidden",
              JSON.stringify({
                message:
                  "Agent variables are not available for this organization",
              }),
            ),
          )
          : super.getAgentsVariables(repository);
      }
    }

    const error = await assertRejects(
      () => readCurrentState(new UnavailableSource(), agentsDesired),
      Error,
      "Cannot read Agents " + kind + " for repository sample",
    );
    assertStringIncludes(error.message, "GitHub returned " + status);
    assertStringIncludes(
      error.message,
      "read access to the " +
        (kind === "secrets" ? "Agent secrets" : "Agent variables") +
        " repository permission",
    );
    if (kind === "variables") {
      assertStringIncludes(
        error.message,
        "Agent variables are not available for this organization",
      );
    }
    assertEquals(error.cause instanceof GitHubRequestError, true);
  }

  class FailingSource extends AgentsStateSource {
    override getAgentsSecrets() {
      return Promise.reject(new GitHubRequestError(500, "Server Error", ""));
    }
  }
  await assertRejects(
    () => readCurrentState(new FailingSource(), agentsDesired),
    GitHubRequestError,
  );
});

Deno.test("sources without Agents support reject Agents ownership", async () => {
  await assertRejects(
    () => readCurrentState(new FakeStateSource(), agentsDesired),
    Error,
    "does not support Agents secrets and variables",
  );
});
