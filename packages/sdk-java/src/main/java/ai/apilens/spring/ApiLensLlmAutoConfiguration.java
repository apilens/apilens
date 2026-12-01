package ai.apilens.spring;

import ai.apilens.ApiLensClient;
import ai.apilens.http.ApiLensHttpTracing;
import ai.apilens.http.ApiLensOkHttpInterceptor;
import ai.apilens.llm.ApiLensExecutors;
import ai.apilens.llm.ApiLensLlm;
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
import org.springframework.core.task.TaskDecorator;

/**
 * LLM call capture (ADR 0011): captures the calls to LLM providers made through the HTTP clients
 * {@link ApiLensHttpClientAutoConfiguration} instruments, adds the API Lens interceptor to
 * {@code OkHttpClient} beans, and registers a {@code TaskDecorator} so tasks run by the
 * application's executors (and {@code @Async}) keep the attribution of the request that submitted
 * them. Off with {@code apilens.capture-llm-calls=false} (or env {@code
 * APILENS_CAPTURE_LLM_CALLS=false}).
 */
@AutoConfiguration(after = {
    ApiLensAutoConfiguration.class, ApiLensWebFluxAutoConfiguration.class, ApiLensHttpClientAutoConfiguration.class},
    beforeName = "org.springframework.boot.autoconfigure.task.TaskExecutionAutoConfiguration")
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
    ApiLensLlm.instrument(client, client.config().appId(), builder.build().environment());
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
   * Tasks run by the auto-configured executors carry the LLM attribution of the thread that
   * submitted them. Backs off when the app defines its own {@code TaskDecorator} (Spring Boot uses
   * a single one); wrap tasks with {@link ApiLensExecutors#wrap(Runnable)} inside it instead.
   */
  @Configuration(proxyBeanMethods = false)
  @ConditionalOnBean(ApiLensClient.class)
  @ConditionalOnClass(name = "org.springframework.core.task.TaskDecorator")
  @ConditionalOnProperty(prefix = "apilens", name = "propagate-thread-context", matchIfMissing = true)
  static class Executors {
    @Bean
    @ConditionalOnMissingBean(TaskDecorator.class)
    TaskDecorator apiLensTaskDecorator() {
      return ApiLensExecutors::wrap;
    }
  }

  /** Adds the interceptor to {@code OkHttpClient} beans (rebuilt with it, same settings otherwise). */
  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(name = "okhttp3.OkHttpClient")
  static class OkHttp {
    @Bean
    static BeanPostProcessor apiLensOkHttpClientPostProcessor(ObjectProvider<ApiLensHttpTracing> tracing) {
      return new BeanPostProcessor() {
        @Override
        public Object postProcessAfterInitialization(Object bean, String beanName) {
          if (bean instanceof okhttp3.OkHttpClient client
              && client.interceptors().stream().noneMatch(ApiLensOkHttpInterceptor.class::isInstance)) {
            ApiLensHttpTracing value = tracing.getIfAvailable();
            if (value == null) {
              return bean;
            }
            return client.newBuilder().addInterceptor(new ApiLensOkHttpInterceptor(value)).build();
          }
          return bean;
        }
      };
    }
  }
}
