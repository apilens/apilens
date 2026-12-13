package ai.apilens.logging;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class CaptureLogsTest {
  @Test
  void parsesTheModesTheirAliasesAndBooleans() {
    assertEquals(CaptureLogs.ERRORS, CaptureLogs.parse(null, "x"));
    assertEquals(CaptureLogs.ERRORS, CaptureLogs.parse("error", "x"));
    assertEquals(CaptureLogs.WARNING, CaptureLogs.parse(" Warn ", "x"));
    assertEquals(CaptureLogs.INFO, CaptureLogs.parse("info", "x"));
    assertEquals(CaptureLogs.DEBUG, CaptureLogs.parse("DEBUG", "x"));
    assertEquals(CaptureLogs.OFF, CaptureLogs.parse("false", "x"));
    assertEquals(CaptureLogs.ERRORS, CaptureLogs.parse("true", "x"));
    IllegalArgumentException error =
        assertThrows(IllegalArgumentException.class, () -> CaptureLogs.parse("loud", "APILENS_CAPTURE_LOGS"));
    assertTrue(error.getMessage().startsWith("APILENS_CAPTURE_LOGS: expected one of"), error.getMessage());
  }

  @Test
  void theConfiguredValueWinsOverTheEnvironment() {
    assertEquals(CaptureLogs.INFO, CaptureLogs.resolve("info", "debug"));
    assertEquals(CaptureLogs.DEBUG, CaptureLogs.resolve(" ", "debug"));
    assertEquals(CaptureLogs.ERRORS, CaptureLogs.resolve(null, null));
  }

  @Test
  void shipsALevelAtOrAboveTheMode() {
    assertTrue(CaptureLogs.ERRORS.ships(AppLogs.severity("FATAL")));
    assertFalse(CaptureLogs.ERRORS.ships(AppLogs.severity("WARN")));
    assertTrue(CaptureLogs.WARNING.ships(AppLogs.severity("WARN")));
    assertFalse(CaptureLogs.INFO.ships(AppLogs.severity("DEBUG")));
    assertFalse(CaptureLogs.DEBUG.ships(AppLogs.severity("TRACE")));
    assertFalse(CaptureLogs.OFF.ships(AppLogs.severity("FATAL")));
    assertEquals("WARNING", AppLogs.wireLevel("WARN"));
    assertEquals("CRITICAL", AppLogs.wireLevel("FATAL"));
  }
}
