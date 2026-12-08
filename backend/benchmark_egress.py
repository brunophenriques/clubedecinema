"""Reproducible, synthetic before/after comparison. Never connects to production.

Optional --revision reads tracked source with git show, without checking it out.
All database URLs are overridden before importing application code.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision")
    parser.add_argument("--storage", action="store_true", help="Model completed avatar migration using short URLs")
    args = parser.parse_args()
    backend = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="cinema-egress-benchmark-") as temp:
        os.environ["DATABASE_URL"] = "sqlite:///" + (Path(temp) / "benchmark.db").as_posix()
        from app import db, models as m
        from sqlalchemy import event
        source = (subprocess.check_output(["git", "show", f"{args.revision}:backend/app/main.py"],
                                         cwd=backend.parent).decode("utf-8") if args.revision
                  else (backend / "app/main.py").read_text(encoding="utf-8"))
        module = types.ModuleType("app.audit_benchmark")
        module.__package__ = "app"
        module.__file__ = str(backend / "app/main.py")
        sys.modules[module.__name__] = module
        exec(compile(source, module.__file__, "exec"), module.__dict__)
        db.Base.metadata.create_all(db.engine)
        # Match the reported avatar byte lengths (KB interpreted as 1024 bytes).
        # Contents are synthetic strings; no private profile pictures are read.
        sizes = [round(kb * 1024) for kb in (1244.23, 130.04, 29.29)] + [0] * 6
        with db.SessionLocal() as session:
            for uid, size in enumerate(sizes, 1):
                avatar = (f"https://example.supabase.co/storage/v1/object/public/avatars/{uid}/" + "a" * 64 + ".webp"
                          if args.storage and size else "data:image/png;base64," + "A" * (size - 22) if size else None)
                session.add(m.User(id=uid, username=f"user{uid}", password_hash="synthetic", avatar_url=avatar))
            session.add(m.Session(user_id=1, token="benchmark", created_at=1, expires_at=2147483647))
            for week in range(1, 21):
                session.add(m.Week(id=week, title=f"Week {week}", is_open=False))
                for index in range(9):
                    session.add(m.Film(id=(week-1)*9+index+1, week_id=week, title=f"Film {index}",
                                       director="Director", year=2020, submitter_key=str(index+1),
                                       poster_url="https://image.tmdb.org/t/p/w500/example.jpg", tmdb_id=week*10+index))
            session.flush()
            for week in range(1, 21):
                session.get(m.Week, week).winner_film_id = (week-1)*9+1
            for index in range(50):
                session.add(m.ChatMessage(week_id=20, user_id=1, content=f"Message {index}", created_at=index))
            session.commit()
        queries = []
        def capture(conn, cursor, statement, params, context, many):
            if statement.lstrip().upper().startswith("SELECT"):
                queries.append((statement, params))
        results = []
        def measure(name, fn):
            module.clear_response_cache()
            queries.clear()
            event.listen(db.engine, "before_cursor_execute", capture)
            try:
                with db.SessionLocal() as session:
                    payload = fn(session)
            finally:
                event.remove(db.engine, "before_cursor_execute", capture)
            # Replay SELECTs locally to count result-value bytes, independently
            # of outgoing JSON. This EXCLUDES protocol, column and TLS overhead.
            result_bytes = 0
            with db.engine.connect() as connection:
                for sql, params in queries:
                    for row in connection.exec_driver_sql(sql, params):
                        result_bytes += sum(len(str(value).encode("utf-8")) for value in row if value is not None)
            results.append({"case": name, "selects": len(queries), "db_value_bytes": result_bytes,
                            "api_json_bytes": len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))})
        batch = hasattr(module, "get_reactions_batch")
        measure("nine_reactions", lambda session: module.get_reactions_batch("1,2,3,4,5,6,7,8,9", db=session,
                    authorization="Bearer benchmark") if batch else [
                    (module.get_reactions(i, db=session), module.get_my_reaction(i, db=session,
                     authorization="Bearer benchmark")) for i in range(1, 10)])
        measure("chat_50_same_author", lambda session: module.get_chat(20, since_id=0, limit=50, db=session,
                    **({"compact": True} if batch else {})))
        measure("archive_20_weeks", lambda session: module.list_weeks(page=1, limit=20, db=session))
        measure("homepage_winner_data", lambda session: module.recent_winners(db=session) if batch else
                    module.list_weeks(page=1, limit=20, db=session))
        print(json.dumps({"revision": args.revision or "working_tree", "storage_urls": args.storage,
                          "fixture_avatar_sizes_bytes": sizes, "results": results}, indent=2))
        db.engine.dispose()


if __name__ == "__main__":
    main()
