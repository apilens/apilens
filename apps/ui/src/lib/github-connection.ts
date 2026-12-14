// The optional GitHub connection of a project (ADR 0026): Project settings › Integrations. The
// server reads commits CI did not send and blames suspect lines through it; without it, commits
// come only from CI and the suspect is found by file.

/** `GET /projects/{slug}/repository-connection`. */
export interface RepositoryConnectionState {
  /** Whether the server has a GitHub App set up (integrations.github_app). */
  configured: boolean;
  app_slug?: string;
  connection: {
    provider: "github";
    owner: string;
    repo: string;
    installation_id: number;
    connected_at: string;
    connected_by: string;
  } | null;
}

/** Where the docs explain setting up the GitHub App on a self-hosted server. */
export const GITHUB_DOCS_URL = "https://apilens.ai/docs/dashboard/releases#github";

/** What the row says about the connection. */
export function connectionSummary(state: RepositoryConnectionState): string {
  if (!state.configured) return "GitHub isn’t set up on this server. Commits come only from CI and the suspect commit is found by file.";
  if (state.connection) return `Connected as ${state.connection.owner} · ${state.connection.owner}/${state.connection.repo}. Fills commits CI did not send and blames the suspect line.`;
  return "Optional. Fills commits CI did not send and blames the suspect line.";
}

/** The sentence for `?github=<result>` after GitHub sends the browser back; null for none or unknown. */
export function callbackNotice(result: string | string[] | undefined): { tone: "ok" | "err"; text: string } | null {
  switch (Array.isArray(result) ? result[0] : result) {
    case "connected":
      return { tone: "ok", text: "GitHub connected." };
    case "not_allowed":
      return { tone: "err", text: "GitHub wasn’t connected: your GitHub account can’t see that installation, or an organization owner still has to approve it." };
    case "no_repository":
      return { tone: "err", text: "GitHub wasn’t connected: the App can’t read the project’s repository. Add it to the installation on GitHub and try again." };
    case "invalid_state":
      return { tone: "err", text: "GitHub wasn’t connected: the link expired. Try again." };
    case "failed":
      return { tone: "err", text: "GitHub wasn’t connected: GitHub didn’t answer. Try again." };
    case "not_configured":
      return { tone: "err", text: "GitHub isn’t set up on this server." };
    default:
      return null;
  }
}

/** The sentence a failed connect or disconnect shows. */
export function connectionError(code: string | undefined): string {
  switch (code) {
    case "forbidden":
      return "Only project admins can connect or disconnect GitHub.";
    case "conflict":
      return "GitHub isn’t set up on this server.";
    case "not_found":
      return "The project has no GitHub connection.";
    default:
      return "Couldn’t reach the server. Try again.";
  }
}

/** Whether `url` is an https GitHub App install link the browser may be sent to. */
export function isInstallUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && /\/apps\/[^/]+\/installations\/new$/.test(u.pathname);
  } catch {
    return false;
  }
}
