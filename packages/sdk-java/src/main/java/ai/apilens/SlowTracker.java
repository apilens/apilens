package ai.apilens;

import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

/**
 * Recent latency per endpoint, to tell a slow request from a normal one (ADR 0012).
 *
 * <p>A request is slow when it took longer than twice the endpoint's recent p95 (its last 100
 * requests) and longer than {@link #SLOW_FLOOR_MS}. The request being judged is added after the
 * verdict, so it is compared with what came before it. A slow request keeps its spans even when
 * sampling dropped its detail ({@code keepSlowTraces}).
 */
public final class SlowTracker {
  /** A request faster than this is never slow. */
  public static final double SLOW_FLOOR_MS = 1000.0;
  private static final double FACTOR = 2.0;
  private static final int WINDOW = 100;
  // Fewer samples than this say nothing about an endpoint's p95: the floor decides.
  private static final int MIN_SAMPLES = 20;
  static final int MAX_ENDPOINTS = 2000;

  private static final class Ring {
    final double[] values = new double[WINDOW];
    int size;
    int next;
  }

  private final Map<String, Ring> recent = new HashMap<>();

  /** Records one finished request; true when it was slow. */
  public synchronized boolean observe(String method, String path, double durationMs) {
    String key = method + " " + path;
    Ring ring = recent.get(key);
    if (ring == null) {
      // Past the bound new endpoints are not tracked: only the floor decides.
      if (recent.size() >= MAX_ENDPOINTS) {
        return durationMs > SLOW_FLOOR_MS;
      }
      ring = new Ring();
      recent.put(key, ring);
    }
    double threshold = SLOW_FLOOR_MS;
    if (ring.size >= MIN_SAMPLES) {
      double[] ordered = Arrays.copyOf(ring.values, ring.size);
      Arrays.sort(ordered);
      double p95 = ordered[Math.min(ordered.length - 1, (int) (ordered.length * 0.95))];
      threshold = Math.max(threshold, FACTOR * p95);
    }
    if (ring.size < WINDOW) {
      ring.values[ring.size++] = durationMs;
    } else {
      ring.values[ring.next] = durationMs;
      ring.next = (ring.next + 1) % WINDOW;
    }
    return durationMs > threshold;
  }
}
