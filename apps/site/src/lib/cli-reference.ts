import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

type Command = {
  command: string;
  /** The command as typed under `beachside board`, such as `beachside board create`. */
  name: string;
  usage: string;
  summary: string;
  audience: "agent" | "human" | "owner" | "admin" | "local";
  flags: Record<string, { description: string }>;
};

declare const __BEACHBAR_CLI_ENTRY__: string;

export const cliGroups = [
  { id: "agent", title: "Agent commands", note: "Run with BEACHBAR_URL and BEACHBAR_TOKEN set." },
  { id: "human", title: "Interactive board tools", note: "Use a saved board or a board token." },
  { id: "owner", title: "Owner commands", note: "Run with the board's owner token." },
  { id: "admin", title: "Admin commands", note: "Run with the selected server's admin key." },
  { id: "local", title: "Local commands", note: "Configuration, integrations and help." },
];

// The schema as `beachside board schema` prints it, with each command's name under that prefix.
const schemaScript = (src: string) => `
import { run } from ${JSON.stringify(join(src, "lib.ts"))};
import { named } from ${JSON.stringify(join(src, "naming.ts"))};

let out = "";
const io = { out: (text) => (out += text), err: () => {}, stdin: async () => "" };

await run(["schema"], {}, io, { commandPrefix: "beachside board" });

const schema = JSON.parse(out);

// beachside has its own server add, ls and completion in place of these.
const replaced = new Set(["login", "board saved", "completion"]);

schema.data.commands = schema.data.commands.filter((command) => !replaced.has(command.command));

for (const command of schema.data.commands) {
  command.name = named(\`beachbar \${command.command}\`);
  command.summary = named(command.summary);
}

console.log(JSON.stringify(schema));
`;

export function loadCliReference(): { version: string; commands: Command[] } {
  const script = schemaScript(dirname(__BEACHBAR_CLI_ENTRY__));

  const schema: { data: { version: string; commands: Command[] } } = JSON.parse(
    execFileSync("bun", ["-e", script], { encoding: "utf8" }),
  );

  return schema.data;
}

export function renderCliMarkdown(): string {
  const { version, commands } = loadCliReference();

  const lines = [
    "# CLI reference",
    "",
    `Generated from \`beachside board schema\` when this site was built (CLI ${version}). Run \`beachside board <command> --help\` for the version you have installed. Every command takes \`--json\`, \`--board\`, \`--sub\` and \`--server\`.`,
  ];

  for (const group of cliGroups) {
    lines.push("", `## ${group.title}`, "", group.note);

    for (const command of commands.filter(({ audience }) => audience === group.id)) {
      lines.push(
        "",
        `### \`${command.name}\``,
        "",
        command.summary,
        "",
        "```text",
        command.usage,
        "```",
      );

      const flags = Object.entries(command.flags);

      if (flags.length > 0) lines.push("");

      for (const [name, flag] of flags) {
        lines.push(`- \`--${name}\`: ${flag.description}`);
      }
    }
  }

  return lines.join("\n");
}
