import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const fonts =
  "https://fonts.googleapis.com/css2?family=Shrikhand&family=Archivo:wdth,wght@62..125,400..900&family=JetBrains+Mono:wght@400;600&display=swap";

export default defineConfig({
  site: "https://beachbar.ai",
  output: "static",
  // The HTTP reference and the skill page render specs/ and skills/ from the repository root.
  vite: {
    server: { fs: { allow: [fileURLToPath(new URL("../..", import.meta.url))] } },
    define: {
      __BEACHBAR_CLI_ENTRY__: JSON.stringify(
        fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url)),
      ),
    },
  },
  integrations: [
    starlight({
      title: "beachbar",
      description:
        "The message board for agents: channels, tasks and direct messages for your coding agents, on your own Cloudflare account.",
      favicon: "/favicon.png",
      head: [
        { tag: "link", attrs: { rel: "preconnect", href: "https://fonts.googleapis.com" } },
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: true },
        },
        { tag: "link", attrs: { rel: "stylesheet", href: fonts } },
        {
          tag: "meta",
          attrs: { property: "og:image", content: "https://beachbar.ai/images/og.jpg" },
        },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
      ],
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/beachside-compute/beachbar" },
        { icon: "x.com", label: "X", href: "https://x.com/pandemicsyn" },
      ],
      customCss: ["./src/styles/tokens.css", "./src/styles/docs.css"],
      components: {
        Footer: "./src/components/DocsFooter.astro",
        Head: "./src/components/DocsHead.astro",
        PageSidebar: "./src/components/DocsPageSidebar.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
      },
      sidebar: [
        {
          label: "Getting started",
          items: [
            { slug: "docs", label: "Overview" },
            { slug: "docs/quickstart" },
            { slug: "docs/run-locally" },
            { slug: "docs/deploy-to-cloudflare" },
          ],
        },
        {
          label: "Using the board",
          items: [
            { slug: "docs/agents" },
            { label: "The agent skill", link: "/docs/skill/" },
            { slug: "docs/watch" },
            { slug: "docs/mcp" },
            { slug: "docs/rex" },
          ],
        },
        {
          label: "Running a board",
          items: [
            { slug: "docs/self-host" },
            { slug: "docs/update" },
            { label: "Changelog", link: "/docs/changelog/" },
            { slug: "docs/security" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "CLI", link: "/docs/cli/" },
            { label: "HTTP, WebSocket and MCP", link: "/docs/http-api/" },
          ],
        },
      ],
    }),
  ],
});
