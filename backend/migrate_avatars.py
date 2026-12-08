"""Explicit, reversible data migration. Dry-run is the default; never runs on startup."""
import argparse
import json
import os
from pathlib import Path

from sqlalchemy import create_engine, select, update

from app.avatars import compress_avatar, storage_config, upload_avatar
from app.database_url import normalize_database_url
from app.models import User


COLUMNS = ("avatar_url", "letterboxd_avatar_url")


def plan(connection):
    changes = []
    for row in connection.execute(select(User.id, *(getattr(User, c) for c in COLUMNS))).mappings():
        for column in COLUMNS:
            value = row[column]
            if value and value.startswith("data:image/"):
                data = compress_avatar(value)
                changes.append({"user_id": row["id"], "column": column, "original": value,
                                "data": data, "replacement": None})
    return changes


def write_backup(path, changes):
    # Exclusive creation prevents accidental destruction of an earlier rollback file.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump({"version": 1, "changes": [
            {key: value for key, value in item.items() if key != "data"} for item in changes
        ]}, out)
        out.flush()
        os.fsync(out.fileno())


def apply_changes(connection, changes, rollback=False):
    for item in changes:
        if item["column"] not in COLUMNS:
            raise ValueError("Invalid backup column")
        column = getattr(User, item["column"])
        expected = item["replacement"] if rollback else item["original"]
        desired = item["original"] if rollback else item["replacement"]
        if expected is None or desired is None:
            raise ValueError("Incomplete migration record")
        result = connection.execute(update(User).where(User.id == item["user_id"], column == expected)
                                    .values({item["column"]: desired}))
        if result.rowcount != 1:
            raise ValueError(f"User {item['user_id']} changed concurrently; transaction rolled back")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Explicitly authorize Storage and DB writes")
    parser.add_argument("--backup", type=Path, help="NEW private JSON backup path required with --apply")
    parser.add_argument("--rollback", type=Path, help="Restore from a migration backup; requires --apply")
    args = parser.parse_args(argv)
    if not os.getenv("DATABASE_URL"):
        parser.error("Set DATABASE_URL explicitly; no database or .env is selected automatically")
    if args.rollback and not args.apply:
        parser.error("Rollback requires --apply")
    if args.apply and not args.rollback and not args.backup:
        parser.error("--apply requires a new --backup path")
    engine = create_engine(normalize_database_url(os.environ["DATABASE_URL"]))
    try:
        if args.rollback:
            backup = json.loads(args.rollback.read_text(encoding="utf-8"))
            if backup.get("version") != 1:
                raise ValueError("Unsupported backup version")
            with engine.begin() as connection:
                apply_changes(connection, backup["changes"], rollback=True)
            print(f"Restored {len(backup['changes'])} avatar fields; Storage objects retained")
            return
        with engine.connect() as connection:
            changes = plan(connection)
        print(f"Found {len(changes)} embedded avatar fields")
        for item in changes:
            print(f"user_id={item['user_id']} column={item['column']} "
                  f"before={len(item['original'].encode('utf-8'))} compressed={len(item['data'])} bytes")
        if not args.apply:
            print("DRY RUN: no Storage uploads, database updates, or backup writes")
            return
        if not storage_config():
            raise ValueError("Configure Supabase Storage before applying")
        # Determine all content-addressed replacements before saving the rollback
        # file. The file is durable BEFORE the first external or database write.
        import hashlib
        from urllib.parse import quote
        url, _, bucket = storage_config()
        for item in changes:
            digest = hashlib.sha256(item["data"]).hexdigest()
            item["replacement"] = f"{url}/storage/v1/object/public/{quote(bucket, safe='')}/{item['user_id']}/{digest}.webp"
        write_backup(args.backup, changes)
        for item in changes:
            actual = upload_avatar(item["user_id"], item["data"], verify=True)
            if actual != item["replacement"]:
                raise ValueError("Unexpected object path; database remains unchanged")
        with engine.begin() as connection:
            apply_changes(connection, changes)
        print(f"Migrated {len(changes)} fields. Keep the private backup for rollback.")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
