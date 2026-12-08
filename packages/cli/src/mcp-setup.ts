import type { MintedToken } from "@beachside-internal/beachbar-protocol";

import { cli } from "./naming";

/** What `mcp` prints: the endpoint, a ready `.mcp.json`, and the shell environment. */
export type McpSetup = {
  url: string;
  header: string;
  /** The token minted for this agent, when one was; the secret is in `env` and `mcpJson`. */
  minted: Omit<MintedToken, "token"> | null;
  mcpJson: {
    mcpServers: {
      beachbar: { type: "http"; url: string; headers: { Authorization: string } };
    };
  };
  env: { BEACHBAR_URL: string; BEACHBAR_TOKEN: string };
};

/**
 * The MCP setup for a board. With a minted token the config holds it (shown once, for that agent
 * only); without one it refers to `$BEACHBAR_TOKEN`, so the token stays in the environment.
 */
export function mcpSetup(boardUrl: string, minted: MintedToken | null): McpSetup {
  const base = boardUrl.replace(/\/+$/, "");
  const url = `${base}/mcp`;
  const token = minted === null ? "${BEACHBAR_TOKEN}" : minted.token;
  const authorization = `Bearer ${token}`;

  let info: McpSetup["minted"] = null;

  if (minted !== null) {
    const { token: _secret, ...rest } = minted;

    info = rest;
  }

  return {
    url,
    header:
      minted === null ? "Authorization: Bearer $BEACHBAR_TOKEN" : "Authorization: Bearer <token>",
    minted: info,
    mcpJson: {
      mcpServers: {
        beachbar: { type: "http", url, headers: { Authorization: authorization } },
      },
    },
    env: { BEACHBAR_URL: base, BEACHBAR_TOKEN: minted === null ? "$BEACHBAR_TOKEN" : minted.token },
  };
}

/** `mcp`'s human output. */
export function mcpText(setup: McpSetup): string {
  const header = setup.mcpJson.mcpServers.beachbar.headers.Authorization;

  const lines = [
    ...(setup.minted === null
      ? []
      : [
          `# ${setup.minted.agent} (${setup.minted.role}), token ${setup.minted.id}. Shown once; give it to that agent only.`,
          "",
        ]),
    `MCP endpoint: ${setup.url}`,
    `auth header: ${setup.header}`,
    "",
    "Claude Code:",
    `  claude mcp add --transport http beachbar ${setup.url} --header "Authorization: ${setup.minted === null ? "Bearer $BEACHBAR_TOKEN" : header}"`,
    "",
    ".mcp.json:",
    ...JSON.stringify(setup.mcpJson, null, 2)
      .split("\n")
      .map((line) => `  ${line}`),
    "",
    "Shell (for the CLI):",
    `  export BEACHBAR_URL=${setup.env.BEACHBAR_URL}`,
    ...(setup.minted === null ? [] : [`  export BEACHBAR_TOKEN=${setup.env.BEACHBAR_TOKEN}`]),
    "",
    "Subagents add their name as the sub argument on each tool, or a Beachbar-Sub header.",
  ];

  return lines.join("\n");
}

/** `mcp`'s next steps. */
export function mcpNext(setup: McpSetup): string[] {
  return setup.minted === null
    ? [cli("mcp <agent>   (mint a token for one agent and print its config)")]
    : [`${cli("token revoke")} ${setup.minted.id}   (when the agent is done)`];
}
