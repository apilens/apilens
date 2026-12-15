package ai.apilens;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Release and commit auto-detection from the environment.
 *
 * <p>When {@code release} / {@code commit} are not configured they are read from the environment:
 * the {@code APILENS_*} overrides first, then the commit SHA that CI and hosting platforms set on
 * their own. The release falls back to the commit, then to a platform deploy id. The Python and
 * TypeScript SDKs use the same lists in the same order (see the README table).
 */
public final class ReleaseDetection {
  /** Commit sources; the first non-empty wins. */
  public static final List<String> COMMIT_ENV_VARS =
      List.of(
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
          "COMMIT_REF"); // Netlify

  /** Platform deploy ids, used for the release only and only when no commit is set. */
  public static final List<String> DEPLOY_ID_ENV_VARS =
      List.of(
          "GAE_DEPLOYMENT_ID", // Google App Engine
          "K_REVISION", // Cloud Run, Knative
          "FLY_IMAGE_REF"); // Fly.io

  /** Release sources: APILENS_RELEASE, the commit sources, then the deploy ids. */
  public static final List<String> RELEASE_ENV_VARS;

  static {
    List<String> release = new ArrayList<>();
    release.add("APILENS_RELEASE");
    release.addAll(COMMIT_ENV_VARS);
    release.addAll(DEPLOY_ID_ENV_VARS);
    RELEASE_ENV_VARS = Collections.unmodifiableList(release);
  }

  private ReleaseDetection() {}

  /** The detected release, or {@code ""}. */
  public static String release(ApiLensEnv env) {
    return first(RELEASE_ENV_VARS, env);
  }

  /** The detected commit, or {@code ""}. */
  public static String commit(ApiLensEnv env) {
    return first(COMMIT_ENV_VARS, env);
  }

  private static String first(List<String> names, ApiLensEnv env) {
    for (String name : names) {
      String value = env.string(name);
      if (value != null) {
        return value;
      }
    }
    return "";
  }
}
