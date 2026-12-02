package ai.apilens.llm;

import java.util.Collection;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Carries LLM attribution to the threads where LLM calls actually run (spec B3).
 *
 * <p>A task submitted from a request (or a job) runs on a pool thread that knows nothing of the
 * request, so an LLM call made there would lose its endpoint and consumer. A wrapped task carries
 * only what attributes LLM calls (the request, job, conversation, agent and inherited attribution)
 * and restores the worker afterwards. It does not make the request trace current on the worker,
 * so the pool's other outbound calls are not turned into spans of the request or given its
 * {@code traceparent}. The worker is restored after every task, and a request or job that ended
 * more than an hour before a task runs (a periodic task scheduled from it) is no longer carried.
 *
 * <p>The Spring Boot auto-configuration registers {@link #wrap(Runnable)} as the {@code
 * TaskDecorator} of the application's task executors (and {@code @Async}).
 */
public final class ApiLensExecutors {
  private ApiLensExecutors() {}

  /** {@code task} carrying the current LLM attribution. */
  public static Runnable wrap(Runnable task) {
    if (task == null) {
      return null;
    }
    LlmContext.Snapshot snapshot = LlmContext.snapshot();
    // Wrapped even with nothing to carry: the scope restores the worker afterwards, so a job the
    // task left open does not stick to the pool thread.
    return () -> {
      try (LlmContext.Scope ignored = LlmContext.enter(snapshot)) {
        task.run();
      }
    };
  }

  /** {@code task} carrying the current LLM attribution. */
  public static <T> Callable<T> wrap(Callable<T> task) {
    if (task == null) {
      return null;
    }
    LlmContext.Snapshot snapshot = LlmContext.snapshot();
    return () -> {
      try (LlmContext.Scope ignored = LlmContext.enter(snapshot)) {
        return task.call();
      }
    };
  }

  /** An executor whose tasks carry the LLM attribution of the thread that submitted them. */
  public static Executor wrap(Executor executor) {
    if (executor == null || executor instanceof WrappedExecutorService || executor instanceof WrappedExecutor) {
      return executor;
    }
    if (executor instanceof ExecutorService service) {
      return new WrappedExecutorService(service);
    }
    return new WrappedExecutor(executor);
  }

  /** An executor service whose tasks carry the LLM attribution of the thread that submitted them. */
  public static ExecutorService wrap(ExecutorService executor) {
    if (executor == null || executor instanceof WrappedExecutorService) {
      return executor;
    }
    return new WrappedExecutorService(executor);
  }

  private record WrappedExecutor(Executor delegate) implements Executor {
    @Override
    public void execute(Runnable command) {
      delegate.execute(wrap(command));
    }
  }

  private static final class WrappedExecutorService implements ExecutorService {
    private final ExecutorService delegate;

    WrappedExecutorService(ExecutorService delegate) {
      this.delegate = delegate;
    }

    private static <T> List<Callable<T>> wrapAll(Collection<? extends Callable<T>> tasks) {
      return tasks.stream().map(task -> wrap((Callable<T>) task)).toList();
    }

    @Override
    public void execute(Runnable command) {
      delegate.execute(wrap(command));
    }

    @Override
    public <T> Future<T> submit(Callable<T> task) {
      return delegate.submit(wrap(task));
    }

    @Override
    public <T> Future<T> submit(Runnable task, T result) {
      return delegate.submit(wrap(task), result);
    }

    @Override
    public Future<?> submit(Runnable task) {
      return delegate.submit(wrap(task));
    }

    @Override
    public <T> List<Future<T>> invokeAll(Collection<? extends Callable<T>> tasks) throws InterruptedException {
      return delegate.invokeAll(wrapAll(tasks));
    }

    @Override
    public <T> List<Future<T>> invokeAll(Collection<? extends Callable<T>> tasks, long timeout, TimeUnit unit)
        throws InterruptedException {
      return delegate.invokeAll(wrapAll(tasks), timeout, unit);
    }

    @Override
    public <T> T invokeAny(Collection<? extends Callable<T>> tasks) throws InterruptedException, ExecutionException {
      return delegate.invokeAny(wrapAll(tasks));
    }

    @Override
    public <T> T invokeAny(Collection<? extends Callable<T>> tasks, long timeout, TimeUnit unit)
        throws InterruptedException, ExecutionException, TimeoutException {
      return delegate.invokeAny(wrapAll(tasks), timeout, unit);
    }

    @Override
    public void shutdown() {
      delegate.shutdown();
    }

    @Override
    public List<Runnable> shutdownNow() {
      return delegate.shutdownNow();
    }

    @Override
    public boolean isShutdown() {
      return delegate.isShutdown();
    }

    @Override
    public boolean isTerminated() {
      return delegate.isTerminated();
    }

    @Override
    public boolean awaitTermination(long timeout, TimeUnit unit) throws InterruptedException {
      return delegate.awaitTermination(timeout, unit);
    }
  }
}
