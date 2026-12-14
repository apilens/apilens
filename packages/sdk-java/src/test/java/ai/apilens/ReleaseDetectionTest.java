package ai.apilens;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Release / commit auto-detection; the same table as the Python and TypeScript SDKs. */
class ReleaseDetectionTest {
  private static final List<String> EXPECTED_COMMIT_ORDER =
      List.of(
          "APILENS_COMMIT",
          "GIT_COMMIT",
          "SOURCE_VERSION",
          "RENDER_GIT_COMMIT",
          "VERCEL_GIT_COMMIT_SHA",
          "HEROKU_BUILD_COMMIT",
          "HEROKU_SLUG_COMMIT",
          "GITHUB_SHA",
          "RAILWAY_GIT_COMMIT_SHA",
          "CODEBUILD_RESOLVED_SOURCE_VERSION",
          "CIRCLE_SHA1",
          "CI_COMMIT_SHA",
          "BITBUCKET_COMMIT",
          "COMMIT_REF");

  private static ApiLensEnv env(Map<String, String> variables) {
    return ApiLensEnv.of(variables);
  }

  @Test
  void listsMatchTheSharedTable() {
    assertEquals(EXPECTED_COMMIT_ORDER, ReleaseDetection.COMMIT_ENV_VARS);
    assertEquals(
        List.of("GAE_DEPLOYMENT_ID", "K_REVISION", "FLY_IMAGE_REF"),
        ReleaseDetection.DEPLOY_ID_ENV_VARS);
    assertEquals("APILENS_RELEASE", ReleaseDetection.RELEASE_ENV_VARS.get(0));
    assertEquals(
        EXPECTED_COMMIT_ORDER, ReleaseDetection.RELEASE_ENV_VARS.subList(1, 15));
    assertEquals(18, ReleaseDetection.RELEASE_ENV_VARS.size());
  }

  @Test
  void eachCommitVariableIsReadAndBecomesTheRelease() {
    for (String name : ReleaseDetection.COMMIT_ENV_VARS) {
      ApiLensEnv env = env(Map.of(name, " sha-" + name + " "));
      assertEquals("sha-" + name, ReleaseDetection.commit(env), name);
      assertEquals("sha-" + name, ReleaseDetection.release(env), name);
    }
  }

  @Test
  void earlierVariablesWin() {
    Map<String, String> variables = new HashMap<>();
    for (int i = EXPECTED_COMMIT_ORDER.size() - 1; i >= 0; i--) {
      String name = EXPECTED_COMMIT_ORDER.get(i);
      variables.put(name, name.toLowerCase());
      assertEquals(name.toLowerCase(), ReleaseDetection.commit(env(variables)));
    }
    variables.put("APILENS_RELEASE", "v2");
    assertEquals("v2", ReleaseDetection.release(env(variables)));
    assertEquals("apilens_commit", ReleaseDetection.commit(env(variables)));
  }

  @Test
  void deployIdsAreAReleaseFallbackOnly() {
    for (String name : ReleaseDetection.DEPLOY_ID_ENV_VARS) {
      assertEquals("rev-7", ReleaseDetection.release(env(Map.of(name, "rev-7"))));
      assertEquals("", ReleaseDetection.commit(env(Map.of(name, "rev-7"))));
      assertEquals(
          "abc", ReleaseDetection.release(env(Map.of(name, "rev-7", "GITHUB_SHA", "abc"))));
    }
  }

  @Test
  void blankValuesAreSkipped() {
    assertEquals("", ReleaseDetection.release(env(Map.of())));
    assertEquals("", ReleaseDetection.commit(env(Map.of())));
    assertEquals(
        "c1", ReleaseDetection.commit(env(Map.of("APILENS_COMMIT", "  ", "CIRCLE_SHA1", "c1"))));
  }

  @Test
  void configDetectsAndExplicitWins() {
    ApiLensConfig detected =
        ApiLensConfig.builderFromEnv(Map.of("VERCEL_GIT_COMMIT_SHA", "v1sha")).apiKey("k").build();
    assertEquals("v1sha", detected.release());
    assertEquals("v1sha", detected.commit());

    ApiLensConfig named =
        ApiLensConfig.builderFromEnv(
                Map.of("APILENS_RELEASE", "2026.12.14", "VERCEL_GIT_COMMIT_SHA", "v1sha"))
            .apiKey("k")
            .build();
    assertEquals("2026.12.14", named.release());
    assertEquals("v1sha", named.commit());

    ApiLensConfig explicit =
        ApiLensConfig.builderFromEnv(Map.of("GITHUB_SHA", "env"))
            .apiKey("k")
            .release("cfg")
            .commit("c0ffee")
            .build();
    assertEquals("cfg", explicit.release());
    assertEquals("c0ffee", explicit.commit());
  }
}
