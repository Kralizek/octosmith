import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { stringify } from "@std/yaml";
import {
  FetchGitHubClient,
  type GitHubClient,
} from "../../packages/octosmith/github/client.ts";

export const E2E_OWNER_TYPE = Deno.env.get("E2E_OWNER_TYPE") ?? "Organization";
export const E2E_PERSONAL_OWNER = Deno.env.get("E2E_PERSONAL_OWNER") ?? "";
export const E2E_OWNER = E2E_OWNER_TYPE === "User"
  ? E2E_PERSONAL_OWNER
  : "octosmith-tests";

// SHA-1 of the canonical empty Git tree (git hash-object -t tree --stdin).
// GitHub's Trees API may return 404 for this object even when a root commit
// referencing it is present and the repository has been bootstrapped.
const EMPTY_GIT_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export function isEmptyGitTree(sha: string): boolean {
  return sha === EMPTY_GIT_TREE_SHA;
}

export interface ResourceEntry {
  readonly name: string;
  readonly fullName: string;
  readonly id?: number;
}

export interface SourceFile {
  readonly target: string;
  readonly fixture?: string;
  readonly content?: string;
}

export interface Scenario {
  readonly name: string;
  readonly files?: readonly SourceFile[];
  readonly absent?: readonly string[];
  readonly commands?: readonly {
    readonly command: string;
    readonly args: readonly string[];
  }[];
  readonly fragment?: boolean;
  readonly assisted?: boolean;
  readonly expectFailure?: "before-create" | "after-create";
}

interface AgentsReport {
  readonly repositories: {
    readonly items: {
      readonly type: string;
      readonly status: string;
      readonly details: { readonly name?: string; readonly action?: string };
    }[];
  }[];
}

function describeItem(item: AgentsReport["repositories"][0]["items"][0]) {
  return item.type + " " + item.details.name + " " + item.details.action;
}

interface Repository {
  readonly id: number;
  readonly name: string;
  readonly full_name: string;
  readonly private: boolean;
  readonly default_branch: string | null;
}

export function runPrefix(owner: string, runId: string): string {
  if (
    !owner || owner !== E2E_OWNER ||
    (E2E_OWNER_TYPE === "User" && !E2E_PERSONAL_OWNER) ||
    !/^[0-9]+-[0-9]+$/.test(runId)
  ) {
    throw new Error(
      "Refusing E2E operations outside a dedicated GitHub Actions run",
    );
  }
  return "octosmith-e2e-" + runId + "-";
}

export function safeRepository(
  prefix: string,
  repository: Pick<Repository, "name" | "full_name">,
  owner = E2E_OWNER,
): boolean {
  return repository.name.startsWith(prefix) &&
    repository.name !== "fixtures" &&
    repository.full_name.toLowerCase() ===
      owner.toLowerCase() + "/" + repository.name.toLowerCase();
}

export function canDeleteRepository(
  prefix: string,
  repository: Pick<Repository, "id" | "name" | "full_name">,
  recordedId: number | undefined,
  owner = E2E_OWNER,
): boolean {
  return recordedId !== undefined && recordedId === repository.id &&
    safeRepository(prefix, repository, owner);
}

export class E2ERuntime {
  readonly #client: GitHubClient;
  readonly #prefix: string;
  readonly #results: string;
  readonly #fixtures: string;
  readonly #registry: string;

  private constructor(
    client: GitHubClient,
    prefix: string,
    results: string,
    fixtures: string,
  ) {
    this.#client = client;
    this.#prefix = prefix;
    this.#results = results;
    this.#fixtures = fixtures;
    this.#registry = join(results, "repositories.json");
  }

  static fromEnvironment(): E2ERuntime {
    const owner = Deno.env.get("E2E_OWNER") ?? "";
    const runId = Deno.env.get("E2E_RUN_ID") ?? "";
    const results = Deno.env.get("E2E_RESULTS") ?? "";
    const fixtures = Deno.env.get("E2E_FIXTURES") ?? "";
    const token = Deno.env.get("GITHUB_TOKEN") || Deno.env.get("GH_TOKEN");
    const prefix = runPrefix(owner, runId);
    if (
      !results || !fixtures || !token ||
      (E2E_OWNER_TYPE !== "Organization" && E2E_OWNER_TYPE !== "User") ||
      (E2E_OWNER_TYPE === "User" && E2E_OWNER !== E2E_PERSONAL_OWNER)
    ) {
      throw new Error(
        "Missing E2E_RESULTS, E2E_FIXTURES, or authorized GitHub token/account configuration",
      );
    }
    return new E2ERuntime(
      new FetchGitHubClient({ token }),
      prefix,
      results,
      fixtures,
    );
  }

  async verifyInstallation(): Promise<void> {
    const owner = await this.#client.get<{ type: string; login: string }>(
      "/users/" + E2E_OWNER,
    );
    assertEquals(owner.type, E2E_OWNER_TYPE);
    assertEquals(owner.login.toLowerCase(), E2E_OWNER.toLowerCase());
    if (E2E_OWNER_TYPE === "User") {
      const authenticated = await this.#client.get<{ login: string }>("/user");
      assertEquals(authenticated.login.toLowerCase(), E2E_OWNER.toLowerCase());
      await this.#client.get("/repos/octosmith-tests/fixtures");
    } else {
      const installation = await this.#client.get<{
        repositories: { full_name: string }[];
      }>("/installation/repositories");
      assert(
        installation.repositories.some((r) =>
          r.full_name.toLowerCase() ===
            (E2E_OWNER + "/fixtures").toLowerCase()
        ),
        "GitHub App installation must include fixtures",
      );
    }
  }

  async #repository(name: string): Promise<Repository | undefined> {
    return await this.#client.request<Repository | undefined>(
      "GET",
      "/repos/" + E2E_OWNER + "/" + name,
      { allowNotFound: true },
    );
  }

  async #readRegistry(): Promise<ResourceEntry[]> {
    try {
      return JSON.parse(
        await Deno.readTextFile(this.#registry),
      ) as ResourceEntry[];
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    }
  }

  async #saveRegistry(entries: ResourceEntry[]): Promise<void> {
    await Deno.mkdir(this.#results, { recursive: true });
    await Deno.writeTextFile(
      this.#registry,
      JSON.stringify(entries, null, 2) + "\n",
    );
  }

  async #register(name: string): Promise<void> {
    if (!name.startsWith(this.#prefix) || name === "fixtures") {
      throw new Error("Unsafe E2E repository name");
    }
    if (await this.#repository(name)) {
      throw new Error("Refusing to adopt an existing repository: " + name);
    }
    const entries = await this.#readRegistry();
    if (entries.some((entry) => entry.name === name)) {
      throw new Error("Repository already registered: " + name);
    }
    entries.push({ name, fullName: E2E_OWNER + "/" + name });
    await this.#saveRegistry(entries);
  }

  async #recordId(name: string, id: number): Promise<void> {
    const entries = await this.#readRegistry();
    await this.#saveRegistry(
      entries.map((entry) => entry.name === name ? { ...entry, id } : entry),
    );
  }

  async #execute(
    args: string[],
    env: Readonly<Record<string, string>> = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "packages/cli/mod.ts", ...args],
      stdout: "piped",
      stderr: "piped",
      env: { GIT_TERMINAL_PROMPT: "0", ...env },
    }).output();
    return {
      code: child.code,
      stdout: new TextDecoder().decode(child.stdout),
      stderr: new TextDecoder().decode(child.stderr),
    };
  }

  // util-linux script allocates the real PTY required by --assisted.
  // Arguments are fixed by the test; the repository name is run-prefixed.
  async #executeTerminal(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const quoted = [
      Deno.execPath(),
      "run",
      "-A",
      "packages/cli/mod.ts",
      ...args,
    ]
      .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
      .join(" ");
    const child = await new Deno.Command("script", {
      args: ["-q", "-e", "-c", quoted, "/dev/null"],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: { GIT_TERMINAL_PROMPT: "0" },
    }).output();
    return {
      code: child.code,
      stdout: new TextDecoder().decode(child.stdout),
      stderr: new TextDecoder().decode(child.stderr),
    };
  }

  async #prepare(scenario: Scenario, name: string): Promise<string> {
    const root = join(this.#results, "workspaces", scenario.name);
    await Deno.mkdir(join(root, "templates"), { recursive: true });
    await Deno.mkdir(join(root, "files"), { recursive: true });
    const files: Record<string, unknown> = {};
    for (const source of scenario.files ?? []) {
      const path = "files/" + source.target;
      const target = join(root, path);
      await Deno.mkdir(
        join(root, "files", ...source.target.split("/").slice(0, -1)),
        {
          recursive: true,
        },
      );
      if (source.fixture) {
        await Deno.copyFile(join(this.#fixtures, source.fixture), target);
      } else {
        await Deno.writeTextFile(target, source.content ?? "");
      }
      files[source.target] = { ensure: "exact", source: path };
    }
    for (const path of scenario.absent ?? []) {
      files[path] = { ensure: "absent" };
    }

    const repository: Record<string, unknown> = {
      settings: {
        visibility: "private",
        default_branch: "main",
        has_issues: false,
      },
      ...(scenario.commands && { post_create_commands: scenario.commands }),
      ...(Object.keys(files).length > 0 && { files }),
    };
    const template: Record<string, unknown> = {
      version: 1,
      kind: "repository",
      match: { include: { names: [name] } },
      repository,
    };
    if (scenario.fragment) {
      await Deno.mkdir(join(root, "fragments"), { recursive: true });
      await Deno.writeTextFile(
        join(root, "fragments", "base.yml"),
        stringify({
          version: 1,
          kind: "fragment",
          resource: "repository",
          repository: { settings: { has_wiki: false } },
        }),
      );
      template.includes = ["../fragments/base.yml"];
    }
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      stringify({
        version: 1,
        [E2E_OWNER_TYPE === "User" ? "owner" : "organization"]: E2E_OWNER,
        repositories: {
          scope: { include: { names: [name], visibility: "private" } },
          file_changes: { mode: "direct" },
        },
      }),
    );
    await Deno.writeTextFile(
      join(root, "templates", "scenario.yml"),
      stringify(template),
    );
    return root;
  }

  async #inspect(
    name: string,
    expected: ReadonlyMap<string, Uint8Array>,
  ): Promise<void> {
    const repo = await this.#repository(name);
    assert(repo, "Repository not found after successful creation");
    assert(
      safeRepository(this.#prefix, repo, E2E_OWNER),
      "Unexpected repository identity",
    );
    assertEquals(repo.private, true);
    await this.#recordId(name, repo.id);
    assert(repo.default_branch, "Repository has no default branch");
    const branch = await this.#client.get<{ commit: { sha: string } }>(
      "/repos/" + E2E_OWNER + "/" + name + "/branches/" +
        repo.default_branch,
    );
    const commit = await this.#client.get<{
      parents: unknown[];
      tree: { sha: string };
    }>(
      "/repos/" + E2E_OWNER + "/" + name + "/git/commits/" +
        branch.commit.sha,
    );
    assertEquals(
      commit.parents.length,
      0,
      "Bootstrap must have exactly one root commit",
    );
    let paths: string[];
    if (isEmptyGitTree(commit.tree.sha)) {
      // A canonical empty tree is fully identified by its content hash.
      // GitHub can return 404 when fetching the empty tree through REST.
      paths = [];
    } else {
      const tree = await this.#client.get<{
        tree: { path: string; type: string }[];
      }>("/repos/" + E2E_OWNER + "/" + name + "/git/trees/" + commit.tree.sha, {
        recursive: 1,
      });
      paths = tree.tree.filter((entry) => entry.type === "blob").map((
        entry,
      ) => entry.path).sort();
    }
    assertEquals(
      paths,
      [...expected.keys()].sort(),
      "Unexpected remote Git tree",
    );

    for (const [path, bytes] of expected) {
      const uri = path.split("/").map(encodeURIComponent).join("/");
      const remote = await this.#client.get<
        { content: string; encoding: string }
      >(
        "/repos/" + E2E_OWNER + "/" + name + "/contents/" + uri,
      );
      assertEquals(remote.encoding, "base64");
      const decoded = Uint8Array.from(
        atob(remote.content.replace(/\s/g, "")),
        (c) => c.charCodeAt(0),
      );
      assertEquals(decoded, bytes, "Unexpected remote bytes for " + path);
    }
  }

  async runCreation(scenario: Scenario): Promise<void> {
    const name = this.#prefix + scenario.name;
    await this.#register(name);
    try {
      const path = await this.#prepare(scenario, name);
      const creationArgs = [
        "resource",
        "create",
        "scenario",
        "--path",
        path,
        "--name",
        name,
        "--visibility",
        "private",
        ...(scenario.assisted ? ["--assisted"] : ["--format", "json"]),
      ];
      const creation = scenario.assisted
        ? await this.#executeTerminal(creationArgs)
        : await this.#execute(creationArgs);
      await Deno.writeTextFile(
        join(this.#results, scenario.name + "-creation.json"),
        creation.stdout ||
          JSON.stringify({ exit: creation.code, stderr: creation.stderr }),
      );
      if (scenario.expectFailure) {
        assert(creation.code !== 0, "Expected creation to fail");
        const remote = await this.#repository(name);
        if (scenario.expectFailure === "before-create") {
          assertEquals(
            remote,
            undefined,
            "Preflight failure created a repository",
          );
        } else {
          assert(remote, "Expected partial repository after bootstrap failure");
          assert(safeRepository(this.#prefix, remote, E2E_OWNER));
          await this.#recordId(name, remote.id);
        }
        return;
      }
      assertEquals(
        creation.code,
        0,
        "Octosmith creation failed: " + creation.stderr,
      );
      if (scenario.assisted) {
        assert(
          creation.stdout.includes("Repository creation: completed"),
          "Assisted CLI did not report successful completion",
        );
      } else {
        const outcome = JSON.parse(creation.stdout);
        assertEquals(outcome.status, "completed");
      }

      const expected = new Map<string, Uint8Array>();
      for (const source of scenario.files ?? []) {
        expected.set(
          source.target,
          source.fixture
            ? await Deno.readFile(join(this.#fixtures, source.fixture))
            : new TextEncoder().encode(source.content ?? ""),
        );
      }
      if (scenario.commands) {
        expected.set(
          "generator-output.txt",
          new TextEncoder().encode("generated\n"),
        );
      }
      await this.#inspect(name, expected);
      const plan = await this.#execute([
        "plan",
        "--path",
        path,
        "--format",
        "json",
      ]);
      await Deno.writeTextFile(
        join(this.#results, scenario.name + "-plan.json"),
        plan.stdout,
      );
      assertEquals(plan.code, 0, "Post-creation plan failed: " + plan.stderr);
      const report = JSON.parse(plan.stdout) as {
        repositories: {
          repository: string;
          status: string;
          items: { status: string }[];
        }[];
      };
      assertEquals(
        report.repositories.length,
        1,
        "Wrong number of selected repositories",
      );
      assertEquals(report.repositories[0].repository, name);
      assertEquals(
        report.repositories[0].items.filter((item) =>
          item.status === "planned"
        ),
        [],
        "Repository still has outstanding operations",
      );
    } finally {
      const repository = await this.#repository(name);
      if (repository) {
        assert(
          safeRepository(this.#prefix, repository, E2E_OWNER),
          "Unexpected repository identity during scenario cleanup",
        );
        await this.#recordId(name, repository.id);
      }
      await this.cleanup();
    }
  }

  /**
   * Exercise repository Agents secrets and variables end to end: creation,
   * pagination past GitHub's 30-variable page cap, explicit ownership, strict
   * removal and value updates. The secret value is random per run and must
   * never appear in any output or evidence file.
   */
  async runAgentsLifecycle(): Promise<void> {
    const scenario = "agents";
    const name = this.#prefix + scenario;
    await this.#register(name);
    const secretValue = "e2e-agents-" + crypto.randomUUID();
    const env = {
      E2E_AGENTS_SECRET: secretValue,
      E2E_AGENTS_FEED: "https://feed.e2e.test/" + this.#prefix,
    };
    const outputs: string[] = [];
    const run = async (step: string, args: string[]) => {
      const result = await this.#execute(args, env);
      outputs.push(result.stdout, result.stderr);
      await Deno.writeTextFile(
        join(this.#results, scenario + "-" + step + ".json"),
        result.stdout ||
          JSON.stringify({ exit: result.code, stderr: result.stderr }),
      );
      return result;
    };
    const bulk = Array.from({ length: 31 }, (_, index) => ({
      name: "BULK_" + String(index).padStart(2, "0"),
      value: "value-" + index,
    }));
    const root = join(this.#results, "workspaces", scenario);
    try {
      await this.#writeAgentsConfiguration(root, name, "explicit", {
        secrets: [{ from: "E2E_AGENTS_SECRET", to: "FEED_CLIENT_ID" }],
        variables: [
          { name: "REGION", value: "eu-north-1" },
          { from: "E2E_AGENTS_FEED", to: "FEED_URI_PREFIX" },
          ...bulk,
        ],
      });

      const creation = await run("creation", [
        "resource",
        "create",
        "scenario",
        "--path",
        root,
        "--name",
        name,
        "--visibility",
        "private",
        "--format",
        "json",
      ]);
      if (creation.code !== 0) {
        // Creation omits provider error messages by design. An ordinary plan
        // against the retained repository reports the underlying reason,
        // such as a missing Agent secrets or Agent variables permission.
        const diagnosis = await this.#repository(name)
          ? await run("diagnosis", ["plan", "--path", root, "--format", "json"])
          : undefined;
        const reason = diagnosis &&
          (JSON.parse(diagnosis.stdout || "{}") as {
            repositories?: { error?: string }[];
          }).repositories?.[0]?.error;
        throw new Error(
          "Agents creation failed: " +
            (reason ?? (creation.stderr || "see agents-creation.json")),
        );
      }
      assertEquals(JSON.parse(creation.stdout).status, "completed");
      const repo = await this.#repository(name);
      assert(repo && safeRepository(this.#prefix, repo, E2E_OWNER));
      await this.#recordId(name, repo.id);

      assertEquals(await this.#agentsSecrets(name), ["FEED_CLIENT_ID"]);
      assertEquals(
        await this.#agentsVariables(name),
        new Map([
          ["REGION", "eu-north-1"],
          ["FEED_URI_PREFIX", env.E2E_AGENTS_FEED],
          ...bulk.map((item) => [item.name, item.value] as const),
        ]),
        "Created Agents variables",
      );

      // Secrets are written on every apply because GitHub never returns
      // values; every variable, including those past the first 30-item
      // page, must be recognized as current.
      assertEquals(
        await this.#plannedItems(run, "replan", root),
        ["agents-secret FEED_CLIENT_ID set"],
      );

      await this.#client.request(
        "POST",
        "/repos/" + E2E_OWNER + "/" + name + "/agents/variables",
        { body: { name: "UNMANAGED", value: "hand-made" } },
      );
      await this.#writeAgentsConfiguration(root, name, "strict", {
        secrets: [],
        variables: [
          { name: "REGION", value: "eu-west-1" },
          { from: "E2E_AGENTS_FEED", to: "FEED_URI_PREFIX" },
          ...bulk,
        ],
      });
      const strict = await run("strict-apply", [
        "apply",
        "--path",
        root,
        "--format",
        "json",
      ]);
      assertEquals(
        strict.code,
        0,
        "Strict Agents apply failed: " + strict.stderr,
      );
      const applied = (JSON.parse(strict.stdout) as AgentsReport)
        .repositories[0].items
        .filter((item) => item.status === "applied")
        .map(describeItem)
        .sort();
      assertEquals(applied, [
        "agents-secret FEED_CLIENT_ID remove",
        "agents-variable REGION update",
        "agents-variable UNMANAGED remove",
      ]);
      assertEquals(await this.#agentsSecrets(name), []);
      const variables = await this.#agentsVariables(name);
      assertEquals(variables.get("REGION"), "eu-west-1");
      assertEquals(variables.has("UNMANAGED"), false);
      assertEquals(variables.size, 33, "Bulk variables must survive strict");

      assertEquals(await this.#plannedItems(run, "final-plan", root), []);

      const evidence = [...outputs];
      for await (const entry of Deno.readDir(this.#results)) {
        if (entry.isFile && entry.name.startsWith(scenario + "-")) {
          evidence.push(
            await Deno.readTextFile(join(this.#results, entry.name)),
          );
        }
      }
      assert(
        evidence.every((text) => !text.includes(secretValue)),
        "Agents secret value leaked into output or evidence",
      );
    } finally {
      const repository = await this.#repository(name);
      if (repository) {
        assert(
          safeRepository(this.#prefix, repository, E2E_OWNER),
          "Unexpected repository identity during scenario cleanup",
        );
        await this.#recordId(name, repository.id);
      }
      await this.cleanup();
    }
  }

  async #writeAgentsConfiguration(
    root: string,
    name: string,
    collections: "explicit" | "strict",
    agents: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await Deno.mkdir(join(root, "templates"), { recursive: true });
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      stringify({
        version: 1,
        [E2E_OWNER_TYPE === "User" ? "owner" : "organization"]: E2E_OWNER,
        repositories: {
          scope: { include: { names: [name], visibility: "private" } },
          settings: { collection_management: collections },
          file_changes: { mode: "direct" },
        },
      }),
    );
    await Deno.writeTextFile(
      join(root, "templates", "scenario.yml"),
      stringify({
        version: 1,
        kind: "repository",
        match: { include: { names: [name] } },
        repository: {
          settings: {
            visibility: "private",
            default_branch: "main",
            has_issues: false,
          },
          agents,
        },
      }),
    );
  }

  async #plannedItems(
    run: (
      step: string,
      args: string[],
    ) => Promise<{ code: number; stdout: string; stderr: string }>,
    step: string,
    root: string,
  ): Promise<string[]> {
    const plan = await run(step, ["plan", "--path", root, "--format", "json"]);
    assertEquals(plan.code, 0, "Agents plan failed: " + plan.stderr);
    const report = JSON.parse(plan.stdout) as AgentsReport;
    assertEquals(report.repositories.length, 1);
    return report.repositories[0].items
      .filter((item) => item.status === "planned")
      .map(describeItem)
      .sort();
  }

  async #agentsSecrets(name: string): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1;; page++) {
      const response = await this.#client.get<{
        total_count: number;
        secrets: { name: string }[];
      }>("/repos/" + E2E_OWNER + "/" + name + "/agents/secrets", {
        per_page: 30,
        page,
      });
      names.push(...response.secrets.map((secret) => secret.name));
      if (
        response.secrets.length === 0 || names.length >= response.total_count
      ) {
        return names.sort();
      }
    }
  }

  async #agentsVariables(name: string): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (let page = 1;; page++) {
      const response = await this.#client.get<{
        total_count: number;
        variables: { name: string; value: string }[];
      }>("/repos/" + E2E_OWNER + "/" + name + "/agents/variables", {
        per_page: 30,
        page,
      });
      for (const variable of response.variables) {
        values.set(variable.name, variable.value);
      }
      if (
        response.variables.length === 0 ||
        values.size >= response.total_count
      ) {
        return values;
      }
    }
  }

  async cleanup(): Promise<void> {
    const entries = await this.#readRegistry();
    const ids = new Map(entries.map((entry) => [entry.name, entry.id]));
    const names = new Set(entries.map((entry) => entry.name));
    for (let page = 1;; page++) {
      const repositories = await this.#client.get<Repository[]>(
        E2E_OWNER_TYPE === "User"
          ? "/user/repos"
          : "/orgs/" + E2E_OWNER + "/repos",
        {
          per_page: 100,
          page,
          ...(E2E_OWNER_TYPE === "User"
            ? { affiliation: "owner" }
            : { type: "all" }),
        },
      );
      for (const repo of repositories) {
        if (safeRepository(this.#prefix, repo, E2E_OWNER)) names.add(repo.name);
      }
      if (repositories.length < 100) break;
    }
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const name of [...names].sort()) {
      if (!name.startsWith(this.#prefix) || name === "fixtures") {
        failed.push("Refused unsafe name: " + name);
        continue;
      }
      try {
        const repo = await this.#repository(name);
        if (!repo) continue;
        if (
          !canDeleteRepository(this.#prefix, repo, ids.get(name), E2E_OWNER)
        ) {
          throw new Error("Owner/name/recorded-ID mismatch; refusing deletion");
        }
        await this.#client.request<void>("DELETE", "/repos/" + repo.full_name);
        deleted.push(repo.full_name);
      } catch (error) {
        failed.push(name + ": " + String(error));
      }
    }
    await Deno.mkdir(this.#results, { recursive: true });
    const evidencePath = join(this.#results, "cleanup.json");
    let previous: {
      deleted?: string[];
      attempts?: { deleted: string[]; failed: string[] }[];
    } = {};
    try {
      previous = JSON.parse(await Deno.readTextFile(evidencePath));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const evidence = {
      deleted: [...new Set([...(previous.deleted ?? []), ...deleted])],
      failed,
      attempts: [...(previous.attempts ?? []), { deleted, failed }],
    };
    await Deno.writeTextFile(
      evidencePath,
      JSON.stringify(evidence, null, 2) + "\n",
    );
    if (failed.length) {
      throw new Error("E2E cleanup incomplete: " + failed.join("; "));
    }
  }
}
