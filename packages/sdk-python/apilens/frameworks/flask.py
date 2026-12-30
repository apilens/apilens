from __future__ import annotations

from typing import Any, Callable

from ..client._sampling import SampleOnRequest, SampleOnResponse
from ..client import ApiLensClient
from ..client._env import env_defaults
from ..client._profile import CaptureProfile
from ..client._routes import flask_route_template
from ..client.middleware import (
    ApiLensWSGIMiddleware,
    note_handled_exception,
    set_consumer,
    track_consumer,
)


def _note_flask_exception(sender: Any, exception: BaseException | None = None, **_: Any) -> None:
    """``got_request_exception`` receiver: Flask's ``handle_exception`` turns
    the exception into a 500 inside ``wsgi_app``, so the WSGI middleware never
    sees it raise. Note it so the request's error log keeps the stack."""
    note_handled_exception(exception)


@env_defaults
def instrument_flask(
    app,
    client: ApiLensClient,
    *,
    project_slug: str = "",
    app_id: str = "",
    environment: str | None = None,
    capture_profile: CaptureProfile | None = None,
    capture_locals: bool = False,
    capture_source_context: bool = True,
    capture_spans: bool = True,
    capture_db_spans: bool = True,
    service_name: str = "",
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
    """Flask integration via WSGI wrapper.

    **Minimal setup**::

        from flask import Flask
        from apilens import ApiLensClient, ApiLensConfig
        from apilens.flask import instrument_flask

        app = Flask(__name__)
        client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
        instrument_flask(app, client, app_id="my-flask-app")

    **Identifying consumers** — call :func:`set_consumer` from a
    ``before_request`` hook (no ``request`` argument needed; it uses a
    contextvar that the middleware reads at response time)::

        from flask import Flask, g
        from apilens.flask import instrument_flask, set_consumer

        @app.before_request
        def identify_consumer():
            if g.current_user:                      # however YOUR app sets this
                set_consumer(
                    identifier=g.current_user["email"],   # required: stable id
                    name=g.current_user.get("name"),      # optional: display name
                    group=g.current_user.get("role"),     # optional: team/tier/org
                )

    **Centralized resolver** — resolve from the WSGI environ (alternative)::

        instrument_flask(
            app, client, app_id="my-flask-app",
            get_consumer=lambda environ: environ.get("HTTP_X_USER_ID"),
        )
    """
    # Unhandled exceptions become a 500 inside wsgi_app; the signal fires
    # before that (and also when PROPAGATE_EXCEPTIONS re-raises, where the
    # middleware logs the raised one only).
    from flask import got_request_exception

    got_request_exception.connect(_note_flask_exception, app, weak=False)
    # Close over the Flask app so the resolver can match the WSGI environ
    # against its url_map (rule.rule → /product/<int:id> → /product/{id}).
    app.wsgi_app = ApiLensWSGIMiddleware(  # type: ignore[assignment]
        app.wsgi_app,
        client=client,
        project_slug=project_slug,
        app_id=app_id,
        environment=environment,
        capture_profile=capture_profile,
        capture_locals=capture_locals,
        capture_source_context=capture_source_context,
        capture_spans=capture_spans,
        capture_db_spans=capture_db_spans,
        service_name=service_name,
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
        route_resolver=lambda environ: flask_route_template(app, environ),
        flush_on_shutdown=flush_on_shutdown,
        shutdown_timeout=shutdown_timeout,
    )
    return app


__all__ = ["instrument_flask", "track_consumer", "set_consumer"]
