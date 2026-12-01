package ai.apilens;

import ai.apilens.llm.ApiLensLlm;
import ai.apilens.llm.LlmContext;
import java.util.concurrent.Callable;

/**
 * Short entry points for attributing LLM calls; see {@link ApiLensLlm} for the full API.
 *
 * <pre>{@code
 * try (var job = ApiLens.job("nightly_digest")) {
 *   summariseEverything();
 * }
 * ApiLens.setConversation("chat-123");
 * ApiLens.setAgent("support-bot");
 * }</pre>
 */
public final class ApiLens {
  private ApiLens() {}

  /** Attributes the LLM calls made on this thread to the background job {@code name} until the scope closes. */
  public static LlmContext.Scope job(String name) {
    return ApiLensLlm.job(name);
  }

  /** Runs {@code task} as the background job {@code name}. */
  public static void job(String name, Runnable task) {
    ApiLensLlm.job(name, task);
  }

  /** Runs {@code task} as the background job {@code name} and returns its result. */
  public static <T> T job(String name, Callable<T> task) throws Exception {
    return ApiLensLlm.job(name, task);
  }

  /** Groups the LLM calls of the current request (or thread) into one conversation. */
  public static void setConversation(String conversationId) {
    ApiLensLlm.setConversation(conversationId);
  }

  /** Names the agent making the LLM calls of the current request (or thread). */
  public static void setAgent(String name) {
    ApiLensLlm.setAgent(name);
  }
}
