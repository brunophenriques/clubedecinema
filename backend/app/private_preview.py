"""Server-only Technicolor preview. No vote/submission mutation routes."""
import json
import os
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import HTMLResponse, JSONResponse

from .preview_demo import demo_week

PREVIEW_DIR = Path(__file__).resolve().parents[2] / "frontend" / "private"
PRIVATE_HEADERS = {
    "Cache-Control": "private, no-store, max-age=0",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "Vary": "Authorization",
}


def allowed_user_id() -> int | None:
    """Fail closed until the deployment owner intentionally configures one account."""
    raw = os.getenv("PRIVATE_PREVIEW_USER_ID", "").strip()
    try:
        user_id = int(raw)
    except ValueError:
        return None
    return user_id if user_id > 0 else None


def unavailable() -> HTTPException:
    return HTTPException(404, "Not found", headers=PRIVATE_HEADERS)


def shell_response() -> HTMLResponse:
    if allowed_user_id() is None:
        raise unavailable()
    return HTMLResponse(
        (PREVIEW_DIR / "shell.html").read_text(encoding="utf-8"),
        headers=PRIVATE_HEADERS,
    )


def protected_response(live_week: dict | None) -> JSONResponse:
    template = (PREVIEW_DIR / "technicolor.html").read_text(encoding="utf-8")
    # JSON in a script data element: prevent user-provided titles from escaping it.
    if live_week is not None:
        live_week = {key: live_week[key] for key in ("id", "title", "is_open", "phase", "winner_film_id", "films") if key in live_week}
        live_week["films"] = [{key: film[key] for key in ("id", "title", "year", "director", "votes", "poster_url") if key in film} for film in live_week.get("films", [])]
    payload = json.dumps({
        "live": live_week,
        "voting": demo_week("voting"),
        "winner": demo_week("winner"),
    }, ensure_ascii=True).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    page = template.replace("PREVIEW_DATA_PLACEHOLDER", payload, 1)
    return JSONResponse({"html": page}, headers=PRIVATE_HEADERS)
