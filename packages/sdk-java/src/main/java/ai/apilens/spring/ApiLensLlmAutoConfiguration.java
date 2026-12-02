package ai.apilens.spring;

import ai.apilens.ApiLensClient;
import ai.apilens.http.ApiLensOkHttpInterceptor;
import ai.apilens.llm.ApiLensExecutors;
import ai.apilens.llm.ApiLensLlm;
import java.lang.reflect.Field;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.task.SimpleAsyncTaskExecutor;
import org.springframework.core.task.TaskDecorator;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.util.ReflectionUtils;

/**
 * LLM call capture (ADR 0011): captures the calls to LLM providers made through the HTTP clients
 * {@link ApiLensHttpClientAutoConfiguration} instruments, adds an LLM-only interceptor to {@code
 * OkHttpClient} beans, and composes a task decorator into the application's task executors (and
 * {@code @Async}) so tasks keep the attribution of the request that submitted them. Off with
 * {@code apilens.capture-llm-calls=false} (or env {@code APILENS_CAPTURE_LLM_CALLS=false}).
 */
@AutoConfiguration(after = {
    ApiLensAutoConfiguration.class, ApiLensWebFluxAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class})
@EnableConfigurationProperties(ApiLensProperties.class)
public class ApiLensLlmAutoConfiguration {
  /** Turns capture on for the client's lifetime. */
  @Bean(destroyMethod = "close")
  @ConditionalOnMissingBean(name = "apiLensLlmCalls")
  @ConditionalOnBean(ApiLensClient.class)
  public LlmCallCapture apiLensLlmCalls(
      ApiLensClient client,
      ApiLensProperties properties,
      ObjectProvider<ApiLensSpringOptionsCustomizer> optionsCustomizers) {
    ApiLensSpringOptions.Builder builder = properties.toSpringOptions().toBuilder();
    optionsCustomizers.orderedStream().forEach(customizer -> customizer.customize(builder));
    ApiLensSpringOptions options = builder.build();
    // The body-field rules of apilens.redact-body-fields also mask captured tool arguments.
    ApiLensLlm.instrument(client, client.config().appId(), options.environment(), options.redactBodyFields());
    return new LlmCallCapture(client);
  }

  /** Capture of the client's LLM calls; closing it stops capture. */
  public static final class LlmCallCapture implements AutoCloseable {
    private final ApiLensClient client;

    LlmCallCapture(ApiLensClient client) {
      this.client = client;
    }

    @Override
    public void close() {
      ApiLensLlm.uninstrument(client);
    }
  }

  /**
   * False when env {@code APILENS_CAPTURE_LLM_CALLS} turns capture off. Read from the environment,
   * not from the client bean: a post-processor that looked the client up would create it while an
   * executor or HTTP client bean is being created (a circular-creation risk).
   */
  static boolean envAllowsCapture() {
    String raw = System.getenv(ai.apilens.ApiLensConfig.ENV_CAPTURE_LLM_CALLS);
    String value = raw == null ? "" : raw.trim().toLowerCase(java.util.Locale.ROOT);
    return !(value.equals("false") || value.equals("0") || value.equals("no") || value.equals("off"));
  }

  /**
   * Composes {@link ApiLensTaskDecorator} into every {@code ThreadPoolTaskExecutor}, {@code
   * ThreadPoolTaskScheduler} and {@code SimpleAsyncTaskExecutor} bean before it initialises,
   * around whatever decorator the executor already has. No {@code TaskDecorator} bean is
   * published: Spring Boot applies a decorator bean only when it is the only one, so a second
   * one would silently drop the application's. Whether capture is on is decided when a task is
   * decorated, never by looking the client up here.
   */
  @Configuration(proxyBeanMethods = false)
  @ConditionalOnBean(ApiLensClient.class)
  @ConditionalOnClass(name = "org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor")
  @ConditionalOnProperty(prefix = "apilens", name = {"propagate-thread-context", "capture-llm-calls"},
      matchIfMissing = true)
  static class Executors {
    @Bean
    static BeanPostProcessor apiLensTaskDecoratorPostProcessor() {
      return new BeanPostProcessor() {
        @Override
        public Object postProcessBeforeInitialization(Object bean, String beanName) {
          if ((bean instanceof ThreadPoolTaskExecutor || bean instanceof ThreadPoolTaskScheduler
              || bean instanceof SimpleAsyncTaskExecutor) && envAllowsCapture()) {
            compose(bean);
          }
          return bean;
        }
      };
    }

    private static void compose(Object executor) {
      try {
        Field field = ReflectionUtils.findField(executor.getClass(), "taskDecorator", TaskDecorator.class);
        if (field == null) {
          return;
        }
        ReflectionUtils.makeAccessible(field);
        TaskDecorator existing = (TaskDecorator) field.get(executor);
        if (existing instanceof ApiLensTaskDecorator) {
          return;
        }
        TaskDecorator composed = new ApiLensTaskDecorator(existing);
        if (executor instanceof ThreadPoolTaskExecutor pool) {
          pool.setTaskDecorator(composed);
        } else if (executor instanceof ThreadPoolTaskScheduler scheduler) {
          scheduler.setTaskDecorator(composed);
        } else if (executor instanceof SimpleAsyncTaskExecutor simple) {
          simple.setTaskDecorator(composed);
        }
      } catch (IllegalAccessException | RuntimeException ex) {
        // an executor this cannot decorate is left as it is
      }
    }
  }

  /**
   * The application's decorator (if any), with the LLM attribution of the submitting thread around
   * it while LLM capture is on (checked per task); otherwise only the application's.
   */
  public static final class ApiLensTaskDecorator implements TaskDecorator {
    private final TaskDecorator delegate;

    public ApiLensTaskDecorator(TaskDecorator delegate) {
      this.delegate = delegate;
    }

    @Override
    public Runnable decorate(Runnable runnable) {
      Runnable decorated = delegate == null ? runnable : delegate.decorate(runnable);
      return ApiLensLlm.isInstrumented() ? ApiLensExecutors.wrap(decorated) : decorated;
    }
  }

  /**
   * Framework GenAI spans (Spring AI, LangChain4j) as LLM calls of their request: a {@code
   * SpanProcessor} bean, which Spring Boot's OpenTelemetry tracing adds to its tracer provider.
   * Only when the app runs the OTel trace SDK.
   */
  @Configuration(proxyBeanMethods = false)
  @ConditionalOnBean(ApiLensClient.class)
  @ConditionalOnClass(name = "io.opentelemetry.sdk.trace.SpanProcessor")
  @ConditionalOnProperty(prefix = "apilens", name = "capture-llm-calls", matchIfMissing = true)
  static class OpenTelemetry {
    @Bean
    @ConditionalOnMissingBean
    ai.apilens.llm.otel.ApiLensGenAiSpanProcessor apiLensGenAiSpanProcessor() {
      return new ai.apilens.llm.otel.ApiLensGenAiSpanProcessor();
    }
  }

  /**
   * Adds an LLM-only {@link ApiLensOkHttpInterceptor} (no spans, no {@code traceparent}: other
   * hosts' traffic is untouched) to {@code OkHttpClient} beans. OkHttp clients are immutable, so
   * the bean is rebuilt with {@code newBuilder()} (same settings, pool and dispatcher); subclasses
   * of {@code OkHttpClient} are left as they are.
   */
  @Configuration(proxyBeanMethods = false)
  @ConditionalOnBean(ApiLensClient.class)
  @ConditionalOnClass(name = "okhttp3.OkHttpClient")
  @ConditionalOnProperty(prefix = "apilens", name = "capture-llm-calls", matchIfMissing = true)
  static class OkHttp {
    @Bean
    static BeanPostProcessor apiLensOkHttpClientPostProcessor() {
      return new BeanPostProcessor() {
        @Override
        public Object postProcessAfterInitialization(Object bean, String beanName) {
          if (bean instanceof okhttp3.OkHttpClient ok && bean.getClass() == okhttp3.OkHttpClient.class
              && ok.interceptors().stream().noneMatch(ApiLensOkHttpInterceptor.class::isInstance)
              && envAllowsCapture()) {
            return ok.newBuilder().addInterceptor(new ApiLensOkHttpInterceptor()).build();
          }
          return bean;
        }
      };
    }
  }
}
