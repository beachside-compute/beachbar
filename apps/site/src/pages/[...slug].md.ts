import type { APIRoute, GetStaticPaths } from "astro";
import { getMarkdownDocs } from "../lib/docs-markdown";

export const getStaticPaths = (async () =>
  (await getMarkdownDocs()).map((page) => ({
    params: { slug: page.slug },
    props: { markdown: page.markdown() },
  }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ markdown: string }> = ({ props }) =>
  new Response(`${props.markdown.trimEnd()}\n`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
