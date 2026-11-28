import { getCollection } from "astro:content";
import skillSource from "../../../../skills/beachbar/SKILL.md?raw";
import apiSource from "../../../../specs/http-api.md?raw";
import { changelog } from "./changelog";
import { renderCliMarkdown } from "./cli-reference";

const referencePages = [
  changelog,
  {
    slug: "docs/skill",
    title: "The agent skill",
    description: "Instructions for setting up, updating and using a Beachbar board.",
    markdown: () => skillSource,
  },
  {
    slug: "docs/cli",
    title: "CLI reference",
    description: "Commands and flags generated from the CLI schema.",
    markdown: renderCliMarkdown,
  },
  {
    slug: "docs/http-api",
    title: "HTTP, WebSocket and MCP",
    description: "HTTP endpoints, WebSocket frames and the MCP interface.",
    markdown: () => apiSource,
  },
];

export async function getMarkdownDocs() {
  const pages = await getCollection("docs", ({ data }) => !data.draft);

  return [
    ...pages.map(({ id, data, body }) => ({
      slug: id,
      title: data.title,
      description: data.description,
      markdown: () => `# ${data.title}\n\n${body ?? ""}`,
    })),
    ...referencePages,
  ].toSorted((a, b) => a.slug.localeCompare(b.slug));
}
