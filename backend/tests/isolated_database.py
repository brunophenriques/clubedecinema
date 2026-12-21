"""Per-test SQLite database isolation. Never use an imported application engine."""
import os
from pathlib import Path
import tempfile
from unittest.mock import patch
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from fastapi.testclient import TestClient

class IsolatedDatabase:
    def __init__(self):
        self.temp = tempfile.TemporaryDirectory(prefix="cinema-test-isolated-")
        self.path = (Path(self.temp.name) / "test.db").resolve()
        self.url = "sqlite:///" + self.path.as_posix()
        self.env = patch.dict(os.environ, {"DATABASE_URL": self.url, "SUPABASE_URL": "", "SUPABASE_SERVICE_ROLE_KEY": "", "AVATAR_STORAGE_REQUIRED": "false"})
        self.env.start()
        from app import db, main, models, frontend, avatars
        self.db, self.main, self.models, self.frontend, self.avatars = db, main, models, frontend, avatars
        self.engine = create_engine(self.url, connect_args={"check_same_thread": False})
        self.factory = sessionmaker(autocommit=False, autoflush=False, bind=self.engine)
        self.patches = [patch.object(db, "engine", self.engine), patch.object(db, "SessionLocal", self.factory), patch.object(main, "SessionLocal", self.factory), patch.object(frontend, "SessionLocal", self.factory)]
        for item in self.patches: item.start()
        self.assert_safe()
        @event.listens_for(self.engine, "before_cursor_execute")
        def guard_writes(connection, cursor, statement, parameters, context, executemany):
            if statement.lstrip().split(None, 1)[0].upper() in {"INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER"}:
                self.assert_safe()
                if connection.engine is not self.engine:
                    raise RuntimeError("Refusing write on an unexpected engine")
        db.Base.metadata.create_all(self.engine)
        main.clear_response_cache(); main._rate_buckets.clear()
        self.client = TestClient(main.app)
    def assert_safe(self):
        if (os.environ.get("DATABASE_URL") != self.url or self.engine.dialect.name != "sqlite" or not self.engine.url.database
                or Path(self.engine.url.database).resolve() != self.path
                or self.path.parent != Path(self.temp.name).resolve()
                or self.db.engine is not self.engine or self.db.SessionLocal is not self.factory
                or self.factory.kw.get("bind") is not self.engine
                or self.main.SessionLocal is not self.factory or self.frontend.SessionLocal is not self.factory):
            raise RuntimeError("Refusing database operation outside the isolated test database")
    def close(self):
        self.client.close(); self.assert_safe(); self.engine.dispose()
        for item in reversed(self.patches): item.stop()
        self.env.stop(); self.temp.cleanup()
