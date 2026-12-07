// Node builtins for the core (see runtime.ts); first, before the core runs.
import "./node.js";

export type { AppIdSource } from "./app.js";
export { describeAppChoice, resolveAppId } from "./app.js";
export { ApiLensClient, captureException, DROP_REASONS } from "./client.js";
export {
  instrumentDatabases,
  instrumentMysql2,
  instrumentPg,
  instrumentPrisma,
  MAX_DB_STATEMENT_CHARS,
  obfuscateSql,
} from "./db.js";
export {
  DepSummary,
  depKind,
  depOperation,
  depSystem,
  depTarget,
  MAX_DEP_GROUPS,
  SLOW_FLOOR_MS,
  SlowTracker,
} from "./deps.js";
export type { DependencyCall } from "./deps.js";
export type { Env, EnvConfig } from "./env.js";
export {
  applyCaptureProfile,
  CAPTURE_PROFILE_NAMES,
  CAPTURE_PROFILES,
  ENV_OPTIONS,
  ENV_PREFIX,
  envVar,
  loadEnvConfig,
  REDACTED_PROFILE_MAX_PAYLOAD_BYTES,
  resolveConfig,
} from "./env.js";
export type { ExclusionOptions, ExclusionPatterns } from "./exclusions.js";
export {
  DEFAULT_EXCLUDED_PATHS,
  DEFAULT_EXCLUDED_USER_AGENTS,
  ENV_EXCLUDE_PATHS,
  RequestExcluder,
  splitPatterns,
} from "./exclusions.js";
export {
  createApiLensMiddleware,
  createExpressMiddleware,
  instrumentExpress,
  setConsumer,
  trackConsumer,
  useApiLens,
} from "./express.js";
export {
  instrumentLlmCalls,
  job,
  MAX_LLM_CALLS_PER_REQUEST,
  setAgent,
  setConversation,
} from "./llm/index.js";
export type { GenAiReadableSpan } from "./llm/otel.js";
export { ApiLensGenAiSpanProcessor, genAiCallRecord } from "./llm/otel.js";
export type { AppRoute } from "./metadata.js";
export { listExpressRoutes, MAX_METADATA_ROUTES } from "./metadata.js";
export type { RemotePolicy } from "./policy.js";
export {
  applyRemotePolicy,
  CAPTURE_EVERYTHING,
  narrowPayloadBytes,
  parseRemotePolicy,
} from "./policy.js";
export {
  ENV_PARAMETRIZE_PATHS,
  expressPathToTemplate,
  expressRouteTemplate,
  parametrizeEnabled,
  parametrizePath,
  resolveEndpointPath,
} from "./routes.js";
export type {
  SampleDecision,
  SampleOnRequest,
  SampleOnResponse,
  SampleRequestInfo,
  SampleResponseInfo,
  SamplerOptions,
} from "./sampling.js";
export {
  buildTracestate,
  formatSampleRate,
  parseTracestateRate,
  Sampler,
  traceSampled,
  validateSampleRate,
} from "./sampling.js";
export type {
  BodyMasker,
  HeaderMap,
  HeaderValue,
  RedactorOptions,
  RedactPattern,
  RequestBodyInfo,
  RequestBodyMasker,
  ResponseBodyInfo,
  ResponseBodyMasker,
  SerializeHeadersOptions,
} from "./sanitize.js";
export {
  ContentTypeFilter,
  captureBody,
  DEFAULT_CAPTURE_CONTENT_TYPES,
  DEFAULT_MASK_BODY_FIELDS,
  DEFAULT_MASK_HEADER_PATTERNS,
  DEFAULT_MASK_QUERY_PARAMS,
  FORM_CONTENT_TYPE,
  MASKED,
  MAX_BODY_DEPTH,
  MAX_HEADER_BYTES,
  maskBody,
  omittedBody,
  REDACTED,
  Redactor,
  SENSITIVE_HEADERS,
  serializeHeaders,
} from "./sanitize.js";
export {
  ENV_CAPTURE_SPANS,
  envSpansEnabled,
  instrumentOutboundHttp,
  MAX_PENDING_SPANS,
  MAX_SPANS_PER_REQUEST,
  stripUrl,
} from "./spans.js";
export {
  currentSpanId,
  currentTraceId,
  currentTraceparent,
  currentTracestate,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  parseTraceparent,
} from "./trace.js";
export type {
  ApiLensClientConfig,
  ApiLensClientStats,
  ApiLensConsumer,
  ApiLensDependency,
  ApiLensDropReason,
  ApiLensExpressConfig,
  ApiLensFlushMode,
  ApiLensLlmCallRecord,
  ApiLensLlmContent,
  ApiLensLlmMessage,
  ApiLensLlmToolCall,
  ApiLensLlmUsage,
  ApiLensLogRecord,
  ApiLensRecord,
  ApiLensRecordInput,
  ApiLensSignal,
  ApiLensSpanRecord,
  CaptureExceptionOptions,
  CaptureProfile,
  Logger,
  RequestLoggingConfig,
} from "./types.js";
