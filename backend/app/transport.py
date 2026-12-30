"""Reduce public egress without caching dynamic or authenticated responses."""
from pathlib import PurePosixPath

from starlette.middleware.gzip import GZipMiddleware
from starlette.staticfiles import StaticFiles
from starlette.responses import RedirectResponse


class CacheableStaticFiles(StaticFiles):
    """Only public, bundled images and fonts get a one-day browser cache."""
    async def get_response(self, path, scope):
        # Preserve old shared/avatar URLs after converting the source files.
        replacements = {
            "images/67.png": "images/67.webp",
            "images/diogo-week-53.png": "images/diogo-week-53.webp",
            "images/italy.gif": "images/italy.webp",
        }
        replacement = replacements.get(path.replace("\\", "/"))
        if replacement is not None and scope["method"] in ("GET", "HEAD"):
            return RedirectResponse("/static/" + replacement, status_code=307, headers={"Cache-Control": "public, max-age=86400"})
        response = await super().get_response(path, scope)
        suffix = PurePosixPath(path).suffix.lower()
        if response.status_code in (200, 206, 304) and suffix in {
            ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico",
            ".woff", ".woff2", ".ttf", ".otf",
        }:
            response.headers["Cache-Control"] = "public, max-age=86400"
        return response


class ResponseCompressionMiddleware:
    """Compress text/API reads; do not compress credentials or private content."""
    def __init__(self, app):
        self.app = app
        self.compressed = GZipMiddleware(app, minimum_size=1024, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        private = path.startswith(("/auth", "/admin", "/privado", "/api/private-preview"))
        binary = path.startswith("/static/") and PurePosixPath(path).suffix.lower() not in {
            ".css", ".js", ".json", ".svg", ".html", ".txt"
        }
        if scope["method"] == "GET" and not private and not binary:
            return await self.compressed(scope, receive, send)
        return await self.app(scope, receive, send)
