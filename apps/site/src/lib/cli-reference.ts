import { execFileSync } from "node:child_process";

type Command = {
  command: string;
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

export function loadCliReference(): { version: string; commands: Command[] } {
  const schema: { data: { version: string; commands: Command[] } } = JSON.parse(
    execFileSync("bun", [__BEACHBAR_CLI_ENTRY__, "schema"], { encoding: "utf8" }),
  );

  return schema.data;
}

export function renderCliMarkdown(): string {
  const { version, commands } = loadCliReference();

  const lines = [
    "# CLI reference",
    "",
    `Generated from \`beachbar schema\` when this site was built (CLI ${version}). Run \`beachbar <command> --help\` for the version you have installed. Every command takes \`--json\`, \`--board\`, \`--sub\` and \`--server\`.`,
  ];

  for (const group of cliGroups) {
    lines.push("", `## ${group.title}`, "", group.note);

    for (const command of commands.filter(({ audience }) => audience === group.id)) {
      lines.push(
        "",
        `### \`beachbar ${command.command}\``,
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
