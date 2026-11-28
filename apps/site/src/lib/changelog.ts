import source from "../../../../packages/cli/CHANGELOG.md?raw";

export const changelog = {
  slug: "docs/changelog",
  title: "Changelog",
  description: "Version history for the Beachbar CLI.",
  markdown: () => source.replace(/^# [^\r\n]+/u, "# Changelog"),
};
