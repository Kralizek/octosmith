import { assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml";

Deno.test("action metadata delegates to the CLI package", async () => {
  const action = parse(await Deno.readTextFile("action.yml")) as Record<
    string,
    unknown
  >;
  const runs = action.runs as Record<string, unknown>;
  const steps = runs.steps as readonly Record<string, unknown>[];

  assertEquals(runs.using, "composite");
  assertEquals(
    steps.some((step) => step.uses === "denoland/setup-deno@v2"),
    true,
  );

  const runStep = steps.find((step) => step.name === "Run Octosmith");
  assertEquals(
    (runStep?.env as Record<string, string>)?.GITHUB_TOKEN,
    "${{ inputs.github-token }}",
  );
  const inputs = action.inputs as Record<string, Record<string, string>>;
  for (
    const [input, variable, fallback] of [
      ["continue-on-conflict", "OCTOSMITH_CONTINUE_ON_CONFLICT", "false"],
      ["retry-conflicts", "OCTOSMITH_RETRY_CONFLICTS", "0"],
      ["retry-delay", "OCTOSMITH_RETRY_DELAY", ""],
    ]
  ) {
    assertEquals(inputs[input]?.default, fallback);
    assertEquals(
      (runStep?.env as Record<string, string>)?.[variable],
      "${{ inputs." + input + " }}",
    );
  }
  assertStringIncludes(
    String(runStep?.run ?? ""),
    "$GITHUB_ACTION_PATH/scripts/run-action.sh",
  );

  const script = await Deno.readTextFile("scripts/run-action.sh");
  assertStringIncludes(script, "jsr:@octosmith/cli@");
  assertStringIncludes(script, "packages/cli/deno.json");
  assertStringIncludes(script, "OCTOSMITH_CLI_ENTRYPOINT");
  assertEquals(script.includes("$GITHUB_ACTION_PATH/action/mod.ts"), false);
});

Deno.test("action wrapper resolves the released CLI version", async () => {
  const result = await runActionWrapper(
    { OCTOSMITH_MODE: "validate" },
    { releasedCli: true },
  );

  assertEquals(result.code, 0);
  assertEquals(result.args.slice(0, 6), [
    "run",
    "--quiet",
    "--minimum-dependency-age",
    "0",
    "-A",
    "jsr:@octosmith/cli@0.1.0",
  ]);
});

Deno.test("action wrapper maps trimmed inputs to CLI arguments", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: " apply ",
    OCTOSMITH_PATH: " ./configuration ",
    OCTOSMITH_RESOURCE: " api-service ",
    OCTOSMITH_FORMAT: " json ",
    OCTOSMITH_VERBOSE: " TrUe ",
    OCTOSMITH_TRACE: " true ",
    OCTOSMITH_EVENTS_OUTPUT: " /tmp/octosmith-events ",
  });

  assertEquals(result.code, 0);
  assertEquals(result.args, [
    "run",
    "--quiet",
    "--minimum-dependency-age",
    "0",
    "-A",
    `${Deno.cwd()}/packages/cli/mod.ts`,
    "apply",
    "api-service",
    "--path",
    "./configuration",
    "--format",
    "json",
    "--verbose",
    "--trace",
    "--events-output",
    "/tmp/octosmith-events",
  ]);
});

for (const value of ["true", "false"]) {
  Deno.test(`action wrapper maps include-secrets=${value}`, async () => {
    const result = await runActionWrapper({
      OCTOSMITH_MODE: "apply",
      OCTOSMITH_INCLUDE_SECRETS: value,
    });
    assertEquals(result.code, 0);
    assertEquals(
      result.args.includes("--include-secrets=true"),
      value === "true",
    );
  });
}

Deno.test("action wrapper maps conflict inputs for apply", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "apply",
    OCTOSMITH_CONTINUE_ON_CONFLICT: " TRUE ",
    OCTOSMITH_RETRY_CONFLICTS: " 02 ",
    OCTOSMITH_RETRY_DELAY: " 45s ",
  });

  assertEquals(result.code, 0, result.stderr);
  assertEquals(result.args.slice(-5), [
    "--continue-on-conflict",
    "--retry-conflicts",
    "2",
    "--retry-delay",
    "45s",
  ]);
});

Deno.test("action wrapper leaves the retry delay to the CLI default", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "apply",
    OCTOSMITH_RETRY_CONFLICTS: "3",
  });

  assertEquals(result.code, 0, result.stderr);
  assertEquals(result.args.slice(-2), ["--retry-conflicts", "3"]);
});

Deno.test("action wrapper omits conflict flags with default inputs", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "apply",
    OCTOSMITH_CONTINUE_ON_CONFLICT: "false",
    OCTOSMITH_RETRY_CONFLICTS: "0",
    OCTOSMITH_RETRY_DELAY: "",
  });

  assertEquals(result.code, 0, result.stderr);
  assertEquals(result.args.slice(-5), [
    "apply",
    "--path",
    ".",
    "--format",
    "text",
  ]);
});

Deno.test("action wrapper supports offline validate", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "validate",
  });

  assertEquals(result.code, 0);
  assertEquals(result.args.slice(-6), [
    "template",
    "validate",
    "--path",
    ".",
    "--format",
    "text",
  ]);
});

Deno.test("action wrapper defaults whitespace-only format to text", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "plan",
    OCTOSMITH_FORMAT: "   ",
  });

  assertEquals(result.code, 0);
  assertEquals(result.args.slice(-5), [
    "plan",
    "--path",
    ".",
    "--format",
    "text",
  ]);
});

Deno.test("action wrapper applies optional input defaults", async () => {
  const result = await runActionWrapper({
    OCTOSMITH_MODE: "plan",
  });

  assertEquals(result.code, 0);
  assertEquals(result.args.slice(-5), [
    "plan",
    "--path",
    ".",
    "--format",
    "text",
  ]);
});

for (
  const [name, env, message] of [
    [
      "include-secrets for validate",
      { OCTOSMITH_MODE: "validate", OCTOSMITH_INCLUDE_SECRETS: "true" },
      "include-secrets is not supported for validate",
    ],
    [
      "resource for validate",
      { OCTOSMITH_MODE: "validate", OCTOSMITH_RESOURCE: "api-service" },
      "resource is not supported for validate",
    ],
    [
      "verbose for validate",
      { OCTOSMITH_MODE: "validate", OCTOSMITH_VERBOSE: "true" },
      "verbose is not supported for validate",
    ],
    [
      "trace for validate",
      { OCTOSMITH_MODE: "validate", OCTOSMITH_TRACE: "true" },
      "trace is not supported for validate",
    ],
    [
      "events-output for validate",
      {
        OCTOSMITH_MODE: "validate",
        OCTOSMITH_EVENTS_OUTPUT: "/tmp/octosmith-events",
      },
      "events-output is not supported for validate",
    ],
    [
      "continue-on-conflict for plan",
      { OCTOSMITH_MODE: "plan", OCTOSMITH_CONTINUE_ON_CONFLICT: "true" },
      "continue-on-conflict is only supported for apply",
    ],
    [
      "continue-on-conflict for validate",
      { OCTOSMITH_MODE: "validate", OCTOSMITH_CONTINUE_ON_CONFLICT: "true" },
      "continue-on-conflict is only supported for apply",
    ],
    [
      "retry-conflicts for plan",
      { OCTOSMITH_MODE: "plan", OCTOSMITH_RETRY_CONFLICTS: "2" },
      "retry-conflicts is only supported for apply",
    ],
    [
      "retry-delay without retry-conflicts",
      { OCTOSMITH_MODE: "apply", OCTOSMITH_RETRY_DELAY: "30s" },
      "retry-delay requires retry-conflicts",
    ],
  ] as const
) {
  Deno.test(`action wrapper rejects ${name}`, async () => {
    const result = await runActionWrapper(env);
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, message);
  });
}

for (
  const [name, env, message] of [
    [
      "include-secrets",
      { OCTOSMITH_MODE: "apply", OCTOSMITH_INCLUDE_SECRETS: "maybe" },
      "include-secrets must be either 'true' or 'false'",
    ],
    [
      "mode",
      { OCTOSMITH_MODE: "invalid" },
      "mode must be 'validate', 'plan', or 'apply'",
    ],
    [
      "format",
      { OCTOSMITH_MODE: "plan", OCTOSMITH_FORMAT: "xml" },
      "format must be either 'text' or 'json'",
    ],
    [
      "verbose",
      { OCTOSMITH_MODE: "plan", OCTOSMITH_VERBOSE: "maybe" },
      "verbose must be either 'true' or 'false'",
    ],
    [
      "trace",
      { OCTOSMITH_MODE: "plan", OCTOSMITH_TRACE: "maybe" },
      "trace must be either 'true' or 'false'",
    ],
    [
      "continue-on-conflict",
      { OCTOSMITH_MODE: "apply", OCTOSMITH_CONTINUE_ON_CONFLICT: "maybe" },
      "continue-on-conflict must be either 'true' or 'false'",
    ],
    [
      "retry-conflicts (not a number)",
      { OCTOSMITH_MODE: "apply", OCTOSMITH_RETRY_CONFLICTS: "two" },
      "retry-conflicts must be an integer from 0 to 10",
    ],
    [
      "retry-conflicts (too many)",
      { OCTOSMITH_MODE: "apply", OCTOSMITH_RETRY_CONFLICTS: "11" },
      "retry-conflicts must be an integer from 0 to 10",
    ],
    [
      "retry-delay",
      {
        OCTOSMITH_MODE: "apply",
        OCTOSMITH_RETRY_CONFLICTS: "1",
        OCTOSMITH_RETRY_DELAY: "soon",
      },
      "retry-delay must be a duration",
    ],
  ] as const
) {
  Deno.test(`action wrapper rejects invalid ${name}`, async () => {
    const result = await runActionWrapper(env);
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, message);
  });
}

async function runActionWrapper(
  env: Record<string, string>,
  options: { releasedCli?: boolean } = {},
): Promise<{ code: number; args: string[]; stderr: string }> {
  const root = await Deno.makeTempDir();

  try {
    const bin = `${root}/bin`;
    const capture = `${root}/args.txt`;
    await Deno.mkdir(bin);

    const deno = `${bin}/deno`;
    await Deno.writeTextFile(
      deno,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "eval" ]]; then
  printf '0.1.0\\n'
  exit 0
fi
printf '%s\\n' "$@" > "$OCTOSMITH_TEST_ARGS"
`,
    );
    await Deno.chmod(deno, 0o755);

    const command = new Deno.Command("bash", {
      args: ["scripts/run-action.sh"],
      env: {
        ...env,
        GITHUB_ACTION_PATH: Deno.cwd(),
        ...(options.releasedCli ? {} : {
          OCTOSMITH_CLI_ENTRYPOINT: env.OCTOSMITH_CLI_ENTRYPOINT ??
            `${Deno.cwd()}/packages/cli/mod.ts`,
        }),
        OCTOSMITH_TEST_ARGS: capture,
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      },
      stdout: "piped",
      stderr: "piped",
    });

    const output = await command.output();
    const stderr = new TextDecoder().decode(output.stderr);
    let args: string[] = [];

    try {
      args = (await Deno.readTextFile(capture)).trimEnd().split("\n");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    return { code: output.code, args, stderr };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
