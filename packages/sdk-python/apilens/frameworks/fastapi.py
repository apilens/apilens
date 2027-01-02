from __future__ import annotations

from typing import Any, Callable

from ..client._sampling import SampleOnRequest, SampleOnResponse
from ..client import ApiLensClient
from ..client._env import env_defaults
from ..client._profile import CaptureProfile
from ..client._routes import starlette_route_template
from ..client.middleware import ApiLensASGIMiddleware, set_consumer, track_consumer


@env_defaults
def instrument_fastapi(
    app,
    client: ApiLensClient,
    *,
    project_slug: str = "",
    app_id: str = "",
    environment: str | None = None,
    capture_profile: CaptureProfile | None = None,
    capture_locals: bool = False,
    capture_source_context: bool = True,
    enable_request_logging: bool = True,
    log_request_body: bool = True,
    log_response_body: bool = True,
    capture_spans: bool = True,
    capture_db_spans: bool = True,
    service_name: str = "",
    max_payload_bytes: int = 65536,
    redact_query_params: list[str] | None = None,
    redact_headers: list[str] | None = None,
    redact_body_fields: list[str] | None = None,
    mask_request_body: Callable[[Any, bytes], bytes | None] | None = None,
    mask_response_body: Callable[[Any, bytes], bytes | None] | None = None,
    capture_content_types: list[str] | None = None,
    exclude_paths: list[str] | None = None,
    exclude_user_agents: list[str] | None = None,
    default_exclusions: bool = True,
    sample_rate: float = 1.0,
    sample_on_request: SampleOnRequest | None = None,
    sample_on_response: SampleOnResponse | None = None,
    continue_trace_sampling: bool = True,
    get_consumer: Callable[..., Any] | None = None,
    flush_on_shutdown: bool = True,
    shutdown_timeout: float = 5.0,
):
    """FastAPI integration via ASGI middleware.

    **Minimal setup** (use ``ApiLensMiddleware`` for the simplest one-liner)::

        from fastapi import FastAPI
        from apilens.fastapi import ApiLensMiddleware

        app = FastAPI()
        app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="my-app")

    **Identifying consumers** — inject via a FastAPI Dependency so it runs
    automatically on every request that calls your auth::

        from fastapi import Depends, FastAPI, Request
        from apilens.fastapi import ApiLensMiddleware, set_consumer

        app = FastAPI()
        app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="my-app")

        async def consumer_dep(request: Request):
            user = getattr(request.state, "user", None)   # set by your auth middleware
            if user:
                set_consumer(
                    request,                               # pass Request for ASGI state
                    identifier=user.id,                    # required: stable id
                    name=getattr(user, "username", None),  # optional: display name
                    group=getattr(user, "org_slug", None), # optional: team/tier/org
                )

        @app.get("/orders")
        async def list_orders(_: None = Depends(consumer_dep)):
            ...

    **Centralized resolver** — alternative if you prefer a single callback::

        app.add_middleware(
            ApiLensMiddleware, api_key="apilens_xxx", app_id="my-app",
            get_consumer=lambda scope, headers: headers.get("x-user-id"),
        )
    """
    app.add_middleware(
        ApiLensASGIMiddleware,
        client=client,
        project_slug=project_slug,
        app_id=app_id,
        environment=environment,
        capture_profile=capture_profile,
        capture_locals=capture_locals,
        capture_source_context=capture_source_context,
        enable_request_logging=enable_request_logging,
        log_request_body=log_request_body,
        log_response_body=log_response_body,
        capture_spans=capture_spans,
        capture_db_spans=capture_db_spans,
        service_name=service_name,
        max_payload_bytes=max_payload_bytes,
        redact_query_params=redact_query_params,
        redact_headers=redact_headers,
        redact_body_fields=redact_body_fields,
        mask_request_body=mask_request_body,
        mask_response_body=mask_response_body,
        capture_content_types=capture_content_types,
        exclude_paths=exclude_paths,
        exclude_user_agents=exclude_user_agents,
        default_exclusions=default_exclusions,
        sample_rate=sample_rate,
        sample_on_request=sample_on_request,
        sample_on_response=sample_on_response,
        continue_trace_sampling=continue_trace_sampling,
        get_consumer=get_consumer,
        route_resolver=starlette_route_template,
        flush_on_shutdown=flush_on_shutdown,
        shutdown_timeout=shutdown_timeout,
    )
    return app


__all__ = ["instrument_fastapi", "track_consumer", "set_consumer"]
