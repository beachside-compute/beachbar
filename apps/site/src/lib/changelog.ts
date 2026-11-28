import source from "../../../../packages/cli/CHANGELOG.md?raw";

export const releases = {
  label: "GitHub releases",
  url: "https://github.com/beachside-compute/beachbar/releases",
};

export const changelog = {
  slug: "docs/changelog",
  title: "Changelog",
  description: "Version history for the Beachbar CLI.",
  markdown: () => `${source.trimEnd()}\n\n[${releases.label}](${releases.url})\n`,
};
