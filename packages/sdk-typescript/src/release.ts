// Release and commit auto-detection. Every record carries the release and
// commit that produced it, so a release appears in APILens as soon as its
// first request arrives. When `release` / `commit` are not configured they are
// read from the environment: the APILENS_* overrides first, then the commit SHA
// that CI and hosting platforms set on their own. The Python and Java SDKs use
// the same lists in the same order (see the README table).

type Env = Record<string, string | undefined>;

// First non-empty wins. APILENS_COMMIT is the explicit override; the rest are
// the commit SHA as each CI / platform names it.
export const COMMIT_ENV_VARS = [
  "APILENS_COMMIT",
  "GIT_COMMIT", // Jenkins and generic
  "SOURCE_VERSION", // Heroku buildpacks, AWS CodeBuild
  "RENDER_GIT_COMMIT", // Render
  "VERCEL_GIT_COMMIT_SHA", // Vercel
  "HEROKU_BUILD_COMMIT", // Heroku
  "HEROKU_SLUG_COMMIT", // Heroku (dyno metadata)
  "GITHUB_SHA", // GitHub Actions
  "RAILWAY_GIT_COMMIT_SHA", // Railway
  "CODEBUILD_RESOLVED_SOURCE_VERSION", // AWS CodeBuild
  "CIRCLE_SHA1", // CircleCI
  "CI_COMMIT_SHA", // GitLab CI
  "BITBUCKET_COMMIT", // Bitbucket Pipelines
  "COMMIT_REF", // Netlify
] as const;

// Deploy ids some platforms set without a commit SHA: a release fallback only,
// used when no commit is found.
export const DEPLOY_ID_ENV_VARS = [
  "GAE_DEPLOYMENT_ID", // Google App Engine
  "K_REVISION", // Cloud Run, Knative
  "FLY_IMAGE_REF", // Fly.io
] as const;

// The release falls back to the commit, then to a platform deploy id.
export const RELEASE_ENV_VARS = [
  "APILENS_RELEASE",
  ...COMMIT_ENV_VARS,
  ...DEPLOY_ID_ENV_VARS,
] as const;

function processEnv(): Env {
  // Guarded so the SDK still loads in runtimes without `process` (edge workers).
  return typeof process !== "undefined" && process.env ? process.env : {};
}

function firstNonEmpty(names: readonly string[], env: Env): string {
  for (const name of names) {
    const value = String(env[name] ?? "").trim();
    if (value) {
      return value;
    }
  }
  return "";
}

export function detectRelease(env: Env = processEnv()): string {
  return firstNonEmpty(RELEASE_ENV_VARS, env);
}

export function detectCommit(env: Env = processEnv()): string {
  return firstNonEmpty(COMMIT_ENV_VARS, env);
}
