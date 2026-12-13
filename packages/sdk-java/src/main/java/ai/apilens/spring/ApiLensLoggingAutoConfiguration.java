package ai.apilens.spring;

import ai.apilens.ApiLensClient;
import ai.apilens.logging.ApiLensLog4j2Appender;
import ai.apilens.logging.ApiLensLogbackAppender;
import ai.apilens.logging.CaptureLogs;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.context.annotation.Conditional;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.core.type.AnnotatedTypeMetadata;

/**
 * Ships the application's logs to API Lens: attaches {@link ApiLensLogbackAppender} when Logback is
 * the logging system and {@link ApiLensLog4j2Appender} when Log4j2 is. {@code apilens.capture-logs}
 * (env {@code APILENS_CAPTURE_LOGS}) sets the lowest level shipped: {@code errors} (the default),
 * {@code warning}, {@code info} or {@code debug}; {@code off} attaches no appender.
 */
@AutoConfiguration(after = {ApiLensAutoConfiguration.class, ApiLensWebFluxAutoConfiguration.class})
@Conditional(ApiLensLoggingAutoConfiguration.Enabled.class)
public class ApiLensLoggingAutoConfiguration {
  static final String PROPERTY = "apilens.capture-logs";

  /** The configured mode: the property, else {@code APILENS_CAPTURE_LOGS}, else {@code errors}. */
  static CaptureLogs mode(Environment environment) {
    return CaptureLogs.resolve(environment.getProperty(PROPERTY), System.getenv(CaptureLogs.ENV));
  }

  /** Matches unless the mode is {@code off}. */
  static class Enabled implements Condition {
    @Override
    public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
      return mode(context.getEnvironment()) != CaptureLogs.OFF;
    }
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(name = "ch.qos.logback.classic.LoggerContext")
  static class Logback {
    @Bean(destroyMethod = "detach")
    @ConditionalOnMissingBean
    @ConditionalOnBean(ApiLensClient.class)
    ApiLensLogbackAppender apiLensLogbackAppender(ApiLensClient client, Environment environment) {
      return ApiLensLogbackAppender.attach(client, mode(environment));
    }
  }

  @Configuration(proxyBeanMethods = false)
  @ConditionalOnClass(name = "org.apache.logging.log4j.core.LoggerContext")
  static class Log4j2 {
    @Bean(destroyMethod = "detach")
    @ConditionalOnMissingBean
    @ConditionalOnBean(ApiLensClient.class)
    ApiLensLog4j2Appender apiLensLog4j2Appender(ApiLensClient client, Environment environment) {
      return ApiLensLog4j2Appender.attach(client, mode(environment));
    }
  }
}
