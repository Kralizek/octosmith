import { assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml";
import { usage, VERSION } from "../packages/cli/mod.ts";

interface OpenCliFlag {
  readonly name: string;
  readonly aliases?: readonly string[];
}

interface OpenCliCommand {
  readonly kind?: "action" | "group";
  readonly args?: readonly {
    readonly name: string;
    readonly type: string;
    readonly required?: boolean;
    readonly summary: string;
  }[];
  readonly flags?: readonly (OpenCliFlag & {
    readonly default?: string | number;
    readonly choices?: readonly { readonly value: string }[];
  })[];
  readonly examples?: readonly {
    readonly title: string;
    readonly content: string;
  }[];
}

interface OpenCliExitCode {
  readonly code: number;
  readonly status: string;
}

interface OpenCliDocument {
  readonly opencliVersion: string;
  readonly info: {
    readonly binary: string;
    readonly version: string;
  };
  readonly global?: {
    readonly flags?: readonly OpenCliFlag[];
    readonly exitCodes?: readonly OpenCliExitCode[];
  };
  readonly commands: Readonly<Record<string, OpenCliCommand>>;
}

async function loadContract(): Promise<OpenCliDocument> {
  return parse(
    await Deno.readTextFile("opencli.ocs.yaml"),
  ) as OpenCliDocument;
}

Deno.test("OpenCLI contract tracks the implemented root command surface", async () => {
  const document = await loadContract();

  assertEquals(document.opencliVersion, "1.0.0-alpha.14");
  assertEquals(document.info.binary, "octosmith");
  assertEquals(document.info.version, VERSION);
  assertEquals(
    Object.keys(document.commands),
    [
      "octosmith plan",
      "octosmith apply",
      "octosmith resource",
      "octosmith resource list",
      "octosmith resource create",
      "octosmith template",
      "octosmith template print",
      "octosmith template list",
      "octosmith template validate",
      "octosmith template permissions",
    ],
  );

  const help = usage();
  for (const command of ["plan", "apply", "resource", "template"]) {
    assertStringIncludes(help, command);
  }
});

Deno.test("OpenCLI contract reserves -v for verbose and omits a short version alias", async () => {
  const document = await loadContract();
  const globalFlags = document.global?.flags ?? [];

  assertEquals(
    globalFlags.some((flag) => flag.name === "version"),
    true,
  );
  assertEquals(
    globalFlags.some((flag) =>
      flag.name === "version" && flag.aliases?.includes("v")
    ),
    false,
  );

  for (const commandName of ["octosmith plan", "octosmith apply"]) {
    const command = document.commands[commandName];
    assertEquals(
      command.flags?.some((flag) =>
        flag.name === "verbose" && flag.aliases?.includes("v")
      ),
      true,
    );
  }
});

Deno.test("OpenCLI contract exposes runtime exclusions for plan and direct apply", async () => {
  const document = await loadContract();
  for (const commandName of ["octosmith plan", "octosmith apply"]) {
    assertEquals(
      document.commands[commandName].flags?.some((flag) =>
        flag.name === "skip-missing-values"
      ),
      true,
    );
  }
});

Deno.test("OpenCLI contract exposes continue-on-conflict only for apply", async () => {
  const document = await loadContract();
  const hasFlag = (commandName: string) =>
    document.commands[commandName].flags?.some((flag) =>
      flag.name === "continue-on-conflict"
    ) ?? false;

  assertEquals(hasFlag("octosmith apply"), true);
  assertEquals(hasFlag("octosmith plan"), false);
});

Deno.test("OpenCLI contract exposes conflict retries only for apply", async () => {
  const document = await loadContract();
  const retryFlags = document.commands["octosmith apply"].flags?.filter((
    item,
  ) => item.name.startsWith("retry-"));
  assertEquals(
    retryFlags?.map((item) => [item.name, item.default]),
    [["retry-conflicts", 0], ["retry-delay", "30s"]],
  );
  for (const flag of ["retry-conflicts", "retry-delay"]) {
    assertEquals(
      document.commands["octosmith apply"].flags?.some((item) =>
        item.name === flag
      ),
      true,
    );
    assertEquals(
      document.commands["octosmith plan"].flags?.some((item) =>
        item.name === flag
      ) ?? false,
      false,
    );
  }
});

Deno.test("OpenCLI contract gives resource list configuration and output flags", async () => {
  const document = await loadContract();
  const command = document.commands["octosmith resource list"];

  assertEquals(
    command.flags?.some((flag) =>
      flag.name === "path" && flag.aliases?.includes("p")
    ),
    true,
  );
  assertEquals(
    command.flags?.some((flag) => flag.name === "format"),
    true,
  );
  assertEquals(
    command.flags?.some((flag) => flag.name === "trace"),
    true,
  );
});

Deno.test("OpenCLI contract exposes explicit resource creation visibility", async () => {
  const document = await loadContract();
  const command = document.commands["octosmith resource create"];
  assertEquals(
    command.flags?.map((flag) => flag.name),
    [
      "name",
      "visibility",
      "assisted",
      "dry-run",
      "include-secrets",
      "skip-missing-values",
      "path",
      "format",
    ],
  );
  assertEquals(
    command.flags?.[1].choices?.map(({ value }) => value),
    ["public", "private", "internal"],
  );
  assertStringIncludes(
    command.examples?.map(({ content }) => content).join("\n") ?? "",
    "--visibility private",
  );
  assertStringIncludes(
    command.examples?.map(({ content }) => content).join("\n") ?? "",
    "--dry-run --format json",
  );
  assertStringIncludes(
    command.examples?.map(({ content }) => content).join("\n") ?? "",
    "--assisted",
  );
  assertStringIncludes(
    command.examples?.map(({ content }) => content).join("\n") ?? "",
    "--skip-missing-values --dry-run",
  );
});

Deno.test("OpenCLI contract documents help alias and current exit behavior", async () => {
  const document = await loadContract();
  const globalFlags = document.global?.flags ?? [];

  assertEquals(
    globalFlags.some((flag) =>
      flag.name === "help" && flag.aliases?.includes("h")
    ),
    true,
  );
  assertEquals(
    document.global?.exitCodes?.map(({ code, status }) => ({ code, status })),
    [
      { code: 0, status: "OK" },
      { code: 1, status: "INTERNAL_CLI_ERROR" },
      { code: 3, status: "CANCELED_ERROR" },
    ],
  );
});

Deno.test("OpenCLI contract includes representative canonical examples", async () => {
  const document = await loadContract();

  for (
    const commandName of [
      "octosmith plan",
      "octosmith apply",
      "octosmith resource list",
      "octosmith resource create",
      "octosmith template list",
      "octosmith template print",
      "octosmith template validate",
      "octosmith template permissions",
    ]
  ) {
    assertEquals(
      (document.commands[commandName].examples?.length ?? 0) > 0,
      true,
    );
  }
});

Deno.test("OpenCLI template list options match the implemented command", async () => {
  const document = await loadContract();
  const command = document.commands["octosmith template list"];
  assertEquals(
    command.flags?.map((flag) => flag.name),
    ["path", "format"],
  );
  assertEquals(command.flags?.[0].aliases, ["p"]);
  assertEquals(
    command.flags?.[1].choices?.map(({ value }) => value),
    ["text", "json"],
  );
});

Deno.test("OpenCLI template print documents the required argument and formats", async () => {
  const document = await loadContract();
  const command = document.commands["octosmith template print"];

  assertEquals(command.args, [{
    name: "template",
    type: "string",
    required: true,
    summary: "Template name or repository identity.",
  }]);
  assertEquals(
    command.flags?.map((flag) => flag.name),
    ["path", "format"],
  );
  assertEquals(command.flags?.[0].aliases, ["p"]);
  assertEquals(command.flags?.[1].default, "yaml");
  assertEquals(
    command.flags?.[1].choices?.map(({ value }) => value),
    ["yaml", "json"],
  );
});

Deno.test("OpenCLI permission options match the implemented template command", async () => {
  const document = await loadContract();
  const command = document.commands["octosmith template permissions"];
  assertEquals(
    command.flags?.map((flag) => flag.name),
    ["path", "format", "creation"],
  );
  assertEquals(command.flags?.[0].aliases, ["p"]);
  assertEquals(
    command.flags?.[1].choices?.map(({ value }) => value),
    ["text", "json", "github-output"],
  );
  assertStringIncludes(
    command.examples?.map(({ content }) => content).join("\n") ?? "",
    "--format github-output",
  );
  assertStringIncludes(
    usage(),
    "template",
  );
});
