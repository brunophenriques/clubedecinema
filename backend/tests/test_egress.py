"""Integration regressions, always using a separate temporary SQLite database.

Run this suite in its own process, like test_frontend.py.
"""
import base64
from io import BytesIO
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

from PIL import Image
from sqlalchemy import event


class EgressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if "app.db" in sys.modules:
            raise RuntimeError("Run egress tests in a fresh process")
        cls.temp = tempfile.TemporaryDirectory(prefix="cinema-egress-tests-")
        cls.env = patch.dict(os.environ, {"DATABASE_URL": "sqlite:///" + (Path(cls.temp.name) / "test.db").as_posix(),
                                        "SUPABASE_URL": "", "SUPABASE_SERVICE_ROLE_KEY": "",
                                        "AVATAR_STORAGE_REQUIRED": "false"})
        cls.env.start()
        from app import main, db, models, avatars
        from fastapi.testclient import TestClient
        cls.main, cls.db, cls.models, cls.avatars = main, db, models, avatars
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        cls.db.engine.dispose()
        cls.env.stop()
        cls.temp.cleanup()

    def setUp(self):
        m = self.models
        self.db.Base.metadata.create_all(self.db.engine)
        with self.db.engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
            for table in self.db.Base.metadata.tables.values():
                connection.execute(table.delete())
            connection.commit()
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        self.main.clear_response_cache()
        self.main._rate_buckets.clear()
        self.avatar = "data:image/png;base64," + "A" * 1_000_000
        with self.db.SessionLocal() as db:
            db.add_all([m.User(id=1, username="owner", password_hash="never-select-me", avatar_url=self.avatar),
                        m.User(id=2, username="other", password_hash="other-hash")])
            db.add(m.Session(user_id=1, token="token", created_at=1, expires_at=int(time.time()) + 3600))
            for i in range(1, 21):
                db.add(m.Week(id=i, title=f"Week {i}", is_open=False))
                db.add(m.Film(id=i, week_id=i, title=f"Film {i}", submitter_key="1"))
            db.flush()
            db.add(m.Reaction(user_id=1, film_id=1, emoji="67"))
            db.add_all([m.ChatMessage(week_id=20, user_id=1, content=f"message {i}", created_at=i)
                        for i in range(50)])
            db.commit()
        self.headers = {"Authorization": "Bearer token"}
        self.queries = []
        def capture(conn, cursor, statement, params, context, many):
            if statement.lstrip().upper().startswith("SELECT"):
                self.queries.append(statement)
        event.listen(self.db.engine, "before_cursor_execute", capture)
        self.addCleanup(event.remove, self.db.engine, "before_cursor_execute", capture)

    def test_batch_reactions_three_queries_no_avatar_or_password_and_invalid_auth(self):
        response = self.client.get("/films/reactions/batch?film_ids=1,2,3,4,5,6,7,8,9", headers=self.headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(self.queries), 3)
        self.assertEqual(response.json()["1"]["emoji"], "67")
        self.assertEqual(response.json()["1"]["counts"], {"67": 1})
        self.assertIsNone(response.json()["2"]["emoji"])
        self.assertFalse(any("avatar_url" in q or "password_hash" in q for q in self.queries))
        self.assertLess(len(response.content), 1000)
        anonymous = self.client.get("/films/reactions/batch?film_ids=1").json()["1"]
        self.assertEqual(anonymous["total"], 1)
        self.assertIsNone(anonymous["emoji"])
        invalid = self.client.get("/films/reactions/batch?film_ids=1", headers={"Authorization": "Bearer bad"})
        self.assertIsNone(invalid.json()["1"]["emoji"])
        for value in ("", "0", "-1", "bad", ",".join(["1"] * 101)):
            self.assertEqual(self.client.get("/films/reactions/batch", params={"film_ids": value}).status_code, 422)

    def test_login_does_not_read_embedded_avatars_after_session_commit(self):
        with patch.object(self.main, "verify_password", return_value=True):
            response = self.client.post("/auth/login", json={"username": "owner", "password": "test"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["user"], {"id": 1, "username": "owner"})
        self.assertTrue(response.json()["token"])
        self.assertEqual(len(self.queries), 1)
        self.assertFalse(any("avatar_url" in q for q in self.queries))

    def test_auth_revocation_expiry_and_password_reset_still_enforced(self):
        self.assertEqual(self.client.get("/auth/me", headers=self.headers).json()["avatar_url"], self.avatar)
        with self.db.SessionLocal() as db:
            db.get(self.models.User, 1).must_change_password = True
            db.commit()
        self.assertEqual(self.client.get("/auth/me", headers=self.headers).status_code, 403)
        with self.db.SessionLocal() as db:
            db.get(self.models.User, 1).must_change_password = False
            db.query(self.models.Session).filter_by(token="token").one().expires_at = 1
            db.commit()
        self.assertEqual(self.client.get("/auth/me", headers=self.headers).status_code, 401)
        with self.db.SessionLocal() as db:
            self.assertIsNone(db.query(self.models.Session).filter_by(token="token").first())

    def test_chat_deduplicates_legacy_avatar_and_preserves_old_contract_and_cursor(self):
        response = self.client.get("/weeks/20/chat?compact=true&limit=50")
        data = response.json()
        self.assertEqual(len(self.queries), 2)
        self.assertEqual(len(data["messages"]), 50)
        self.assertEqual(len(data["users"]), 1)
        self.assertEqual(data["users"]["1"]["avatar_url"], self.avatar)
        self.assertLess(len(response.content), 1_010_000)
        ids = [m["id"] for m in data["messages"]]
        self.assertEqual(ids, sorted(ids))
        self.queries.clear()
        empty = self.client.get(f"/weeks/20/chat?compact=true&since_id={ids[-1]}")
        self.assertEqual(empty.json(), {"messages": [], "users": {}})
        self.assertEqual(len(self.queries), 1)
        old = self.client.get("/weeks/20/chat?limit=1").json()
        self.assertEqual(old[0]["user"]["avatar_url"], self.avatar)

    def test_archive_aggregation_and_targeted_commit_invalidation(self):
        self.client.get("/weeks?page=1&limit=20")
        self.assertEqual(len(self.queries), 3)
        self.queries.clear()
        self.client.get("/weeks?page=1&limit=20")
        self.assertEqual(len(self.queries), 0)
        self.main.cache_set("letterboxd:members:100", [1], ttl=60)
        self.main.cache_set("leaderboard", [2], ttl=60)
        self.client.post("/weeks/20/chat", json={"content": "new"}, headers=self.headers)
        self.assertIsNotNone(self.main.cache_get("weeks:1:20"))
        self.assertEqual(self.main.cache_get("letterboxd:members:100"), [1])
        self.client.post("/films/1/reactions", json={"emoji": "67"}, headers=self.headers)
        self.assertIsNotNone(self.main.cache_get("weeks:1:20"))
        with self.db.SessionLocal() as db:
            db.add(self.models.Vote(week_id=20, film_id=20, voter_key="1"))
            db.commit()
        self.assertIsNone(self.main.cache_get("weeks:1:20"))
        self.assertIsNone(self.main.cache_get("leaderboard"))
        self.assertEqual(self.main.cache_get("letterboxd:members:100"), [1])
        self.main.cache_set("weeks:1:20", [3])
        with self.db.SessionLocal() as db:
            db.get(self.models.Week, 20).title = "rolled back"
            db.flush()
            db.rollback()
            db.commit()
        self.assertEqual(self.main.cache_get("weeks:1:20"), [3])

    def test_avatar_compression_storage_failure_and_image_validation(self):
        source = BytesIO()
        Image.new("RGB", (1200, 900), "red").save(source, "PNG")
        value = "data:image/png;base64," + base64.b64encode(source.getvalue()).decode()
        encoded = self.avatars.compress_avatar(value)
        with Image.open(BytesIO(encoded)) as image:
            self.assertEqual(image.size, (256, 192))
            self.assertEqual(image.format, "WEBP")
        self.assertLess(len(encoded), 256_000)
        for bad in ("data:image/png;base64,nope!", "data:image/png;base64," + "A" * 2_500_001):
            self.assertEqual(self.client.patch("/auth/avatar", headers=self.headers, json={"avatar_url": bad}).status_code, 400)
        with patch.dict(os.environ, {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "test-secret"}), \
             patch("app.avatars.requests.post", side_effect=self.avatars.requests.RequestException("offline")):
            failed = self.client.patch("/auth/avatar", headers=self.headers, json={"avatar_url": value})
            self.assertEqual(failed.status_code, 502)
            self.assertNotIn("test-secret", failed.text)
        with self.db.SessionLocal() as db:
            self.assertEqual(db.get(self.models.User, 1).avatar_url, self.avatar)
        upload = Mock()
        download = Mock(content=encoded)
        with patch.dict(os.environ, {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "test-secret"}), \
             patch("app.avatars.requests.post", return_value=upload) as post, \
             patch("app.avatars.requests.get", return_value=download):
            result = self.client.patch("/auth/avatar", headers=self.headers, json={"avatar_url": value})
            self.assertEqual(result.status_code, 200, result.text)
            self.assertTrue(result.json()["avatar_url"].startswith("https://example.supabase.co/storage/v1/object/public/avatars/1/"))
            self.assertEqual(post.call_args.kwargs["data"], encoded)

    def test_animated_picture_is_not_flattened(self):
        source = BytesIO()
        Image.new("RGBA", (20, 20), "red").save(source, format="GIF", save_all=True,
            append_images=[Image.new("RGBA", (20, 20), "blue")], duration=[100, 200], loop=0)
        data = self.avatars.compress_avatar("data:image/gif;base64," + base64.b64encode(source.getvalue()).decode())
        with Image.open(BytesIO(data)) as image:
            self.assertEqual(image.n_frames, 2)
            self.assertEqual(image.info["loop"], 0)

    def test_migration_backup_compare_and_swap_and_rollback(self):
        import migrate_avatars as migration
        changes = [{"user_id": 1, "column": "avatar_url", "original": self.avatar,
                    "replacement": "https://example.test/1.webp", "data": b"test"}]
        backup = Path(self.temp.name) / (self.id().split(".")[-1] + ".json")
        migration.write_backup(backup, changes)
        with self.assertRaises(FileExistsError):
            migration.write_backup(backup, changes)
        with self.db.engine.begin() as connection:
            migration.apply_changes(connection, changes)
        with self.assertRaises(ValueError), self.db.engine.begin() as connection:
            migration.apply_changes(connection, changes)
        with self.db.engine.begin() as connection:
            migration.apply_changes(connection, changes, rollback=True)
        with self.db.SessionLocal() as db:
            self.assertEqual(db.get(self.models.User, 1).avatar_url, self.avatar)

    def test_migration_dry_run_apply_and_rollback_preserve_picture(self):
        import hashlib
        import migrate_avatars as migration
        source = BytesIO()
        Image.new("RGB", (40, 30), "green").save(source, "PNG")
        original = "data:image/png;base64," + base64.b64encode(source.getvalue()).decode()
        with self.db.SessionLocal() as db:
            db.get(self.models.User, 1).avatar_url = original
            db.commit()
        backup = Path(self.temp.name) / "migration-full.json"
        with patch.object(migration, "upload_avatar") as upload, patch.object(migration, "write_backup") as save:
            migration.main([])
            upload.assert_not_called()
            save.assert_not_called()
        def fake_upload(uid, data, verify=False):
            self.assertTrue(verify)
            self.assertTrue(backup.exists())
            return f"https://example.supabase.co/storage/v1/object/public/avatars/{uid}/{hashlib.sha256(data).hexdigest()}.webp"
        with patch.dict(os.environ, {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "test-secret"}), \
             patch.object(migration, "upload_avatar", side_effect=fake_upload):
            migration.main(["--apply", "--backup", str(backup)])
        with self.db.SessionLocal() as db:
            self.assertTrue(db.get(self.models.User, 1).avatar_url.startswith("https://"))
        migration.main(["--apply", "--rollback", str(backup)])
        with self.db.SessionLocal() as db:
            self.assertEqual(db.get(self.models.User, 1).avatar_url, original)

    def test_winners_profiles_and_gate_contracts(self):
        with self.db.SessionLocal() as db:
            db.get(self.models.Week, 20).winner_film_id = 20
            db.commit()
        self.queries.clear()
        winners = self.client.get("/weeks/recent-winners")
        self.assertEqual(winners.status_code, 200, winners.text)
        self.assertEqual(len(self.queries), 1)
        self.assertEqual(winners.json()[0]["films"][0]["id"], 20)
        self.assertEqual(self.client.get("/weeks/20/gate").json(), {"first_vote_gate": None})
        profile = self.client.get("/users/owner/profile")
        self.assertEqual(profile.status_code, 200, profile.text)
        self.assertEqual(profile.json()["user"]["avatar_url"], self.avatar)
        self.queries.clear()
        self.client.get("/users/owner/profile")
        self.assertEqual(len(self.queries), 0)
        self.client.post("/films/1/reactions", json={"emoji": "67"}, headers=self.headers)
        self.assertIsNone(self.main.cache_get("profile:owner"))
        preview = self.client.get("/preview/data", params={"path": "/films/reactions/batch?film_ids=-671", "stage": "winner"})
        self.assertIn("-671", preview.json())


if __name__ == "__main__":
    unittest.main()
