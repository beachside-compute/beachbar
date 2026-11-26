export function docsMarkdownPath(pathname: string): string | null {
  const path = pathname.replace(/\/$/, "");

  return path === "/docs" || path.startsWith("/docs/") ? `${path}.md` : null;
}
