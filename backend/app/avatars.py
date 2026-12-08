"""Bounded avatar encoding and server-only Supabase Storage uploads.

Existing remote URLs and unmigrated database images remain readable. No bucket
creation or database migration happens at application startup.
"""
import base64
import hashlib
from io import BytesIO
import os
import warnings
from urllib.parse import quote, urlsplit

from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError
import requests

MAX_INPUT = 2_500_000
MAX_OUTPUT = 256_000
AVATAR_SIZE = (256, 256)


def compress_avatar(value: str) -> bytes:
    if len(value) > MAX_INPUT:
        raise HTTPException(400, "Image too large (max ~2MB)")
    try:
        header, encoded = value.split(",", 1)
        if not header.startswith("data:image/") or not header.endswith(";base64"):
            raise ValueError()
        raw = base64.b64decode(encoded, validate=True)
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(raw)) as image:
                # Bound decoded memory as well as input bytes, including animations.
                if image.width * image.height > 16_000_000 or getattr(image, "n_frames", 1) > 120:
                    raise ValueError()
                frames, durations = [], []
                for index in range(getattr(image, "n_frames", 1)):
                    image.seek(index)
                    frame = ImageOps.exif_transpose(image.copy()).convert("RGBA")
                    frame.thumbnail(AVATAR_SIZE, Image.Resampling.LANCZOS)
                    frames.append(frame)
                    durations.append(image.info.get("duration", 100))
                output = BytesIO()
                frames[0].save(output, format="WEBP", quality=82, method=6,
                               save_all=len(frames) > 1, append_images=frames[1:],
                               duration=durations, loop=image.info.get("loop", 0))
                data = output.getvalue()
        if len(data) > MAX_OUTPUT:
            raise ValueError()
        return data
    except (ValueError, OSError, UnidentifiedImageError, Image.DecompressionBombError,
            Image.DecompressionBombWarning, EOFError) as exc:
        raise HTTPException(400, "Invalid image or image exceeds avatar limits") from exc


def storage_config():
    url = os.getenv("SUPABASE_URL", "").rstrip("/")
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
    bucket = os.getenv("SUPABASE_AVATAR_BUCKET", "avatars")
    if not url or not key:
        return None
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.netloc or parsed.path:
        raise HTTPException(503, "Avatar storage configuration is invalid")
    return url, key, bucket


def upload_avatar(user_id: int, data: bytes, verify: bool = False) -> str:
    config = storage_config()
    if not config:
        raise HTTPException(503, "Avatar storage is not configured")
    url, key, bucket = config
    # Content addresses avoid stale CDN objects and make migration retries safe.
    path = f"{user_id}/{hashlib.sha256(data).hexdigest()}.webp"
    object_path = f"{quote(bucket, safe='')}/{path}"
    public_url = f"{url}/storage/v1/object/public/{object_path}"
    try:
        response = requests.post(f"{url}/storage/v1/object/{object_path}", data=data,
            headers={"Authorization": f"Bearer {key}", "apikey": key,
                     "Content-Type": "image/webp", "Cache-Control": "max-age=31536000",
                     "x-upsert": "true"}, timeout=30)
        response.raise_for_status()
        if verify:
            downloaded = requests.get(public_url, timeout=30)
            downloaded.raise_for_status()
            if hashlib.sha256(downloaded.content).digest() != hashlib.sha256(data).digest():
                raise ValueError("Uploaded avatar verification failed")
    except (requests.RequestException, ValueError) as exc:
        # Never echo credential-bearing request objects or Storage errors to users.
        raise HTTPException(502, "Avatar upload failed; your previous picture is unchanged") from exc
    return public_url


def store_avatar(user_id: int, value: str) -> str:
    if value.startswith("data:image/"):
        data = compress_avatar(value)
        if storage_config():
            return upload_avatar(user_id, data, verify=True)
        if os.getenv("AVATAR_STORAGE_REQUIRED", "false").lower() == "true":
            raise HTTPException(503, "Avatar storage is not configured")
        # Local development fallback; production should require Storage.
        return "data:image/webp;base64," + base64.b64encode(data).decode("ascii")
    if len(value) > 2048 or urlsplit(value).scheme not in {"http", "https"} or not urlsplit(value).netloc:
        raise HTTPException(400, "avatar_url must be a valid URL or base64 image")
    return value
