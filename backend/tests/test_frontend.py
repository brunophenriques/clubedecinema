"""Frontend routing and asset checks, using an isolated temporary SQLite database."""
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

import tinycss2
from fastapi.testclient import TestClient


class FrontendTests(unittest.TestCase):
    def setUp(self):
        from tests.isolated_database import IsolatedDatabase
        isolated = self.isolated = IsolatedDatabase()
        self.addCleanup(isolated.close)
        self.db, self.frontend, self.models = isolated.db, isolated.frontend, isolated.models
        self.client = isolated.client

    def test_private_technicolor_preview_is_admin_gated(self):
        from app.main import hash_password
        with self.db.SessionLocal() as session:
            admin = self.models.User(username="preview-admin", password_hash=hash_password("preview-pass"), is_admin=True)
            member = self.models.User(username="preview-member", password_hash=hash_password("preview-pass"))
            banned = self.models.User(username="preview-banned", password_hash=hash_password("preview-pass"), is_admin=True, is_banned=True)
            session.add_all([admin, member, banned])
            session.commit()
            admin_id = admin.id

        def login(username):
            response = self.client.post("/auth/login", json={"username": username, "password": "preview-pass"})
            self.assertEqual(response.status_code, 200)
            return {"Authorization": "Bearer " + response.json()["token"]}

        admin_headers = login("preview-admin")
        member_headers = login("preview-member")
        banned_headers = login("preview-banned")

        shell = self.client.get("/privado")
        self.assertEqual(shell.status_code, 200)
        self.assertIn('sandbox="allow-scripts"', shell.text)
        self.assertNotIn("Simular votação", shell.text)
        self.assertIn("no-store", shell.headers["cache-control"])
        with patch("app.main.current_week") as current:
            for headers in ({}, {"Authorization": "Bearer invalid"}, member_headers, banned_headers):
                denied = self.client.get("/api/private-preview", headers=headers)
                self.assertEqual(denied.status_code, 404)
                self.assertNotIn("Simular votação", denied.text)
                self.assertIn("no-store", denied.headers["cache-control"])
            current.assert_not_called()

        week = {"id": 67, "title": "</script><script>alert(1)</script>",
                "is_open": True, "phase": "voting", "winner_film_id": None, "films": []}
        with patch("app.main.current_week", return_value=week) as current:
            allowed = self.client.get("/api/private-preview", headers=admin_headers)
            self.assertEqual(allowed.status_code, 200)
            current.assert_called_once()
        html = allowed.json()["html"]
        self.assertIn("Simular votação", html)
        self.assertIn("Simular resultado", html)
        self.assertNotIn("</script><script>alert(1)</script>", html)
        self.assertIn("no-store", allowed.headers["cache-control"])
        self.assertIn("noindex", allowed.headers["x-robots-tag"])
        self.assertEqual(self.client.post("/api/private-preview", headers=admin_headers).status_code, 405)
        self.assertEqual(self.client.get("/static/../private/technicolor.html").status_code, 404)
        self.assertNotIn("Simular votação", self.client.get("/").text)

        # Revoking the role takes effect even for an already issued bearer token.
        with self.db.SessionLocal() as session:
            session.get(self.models.User, admin_id).is_admin = False
            session.commit()
        self.assertEqual(self.client.get("/api/private-preview", headers=admin_headers).status_code, 404)

    def test_public_egress_optimizations(self):
        page = self.client.get("/", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(page.status_code, 200)
        self.assertEqual(page.headers.get("content-encoding"), "gzip")
        self.assertNotIn("itPizza", page.text)
        self.assertNotIn("pizza.png", page.text)
        for name in ("Coliseum", "Pisatower", "Lambreta", "Pinocchio", "Farioli"):
            tag = re.search(r'<img id="it' + name + r'"[^>]*>', page.text)
            self.assertIsNotNone(tag)
            self.assertIn("data-theme-src=", tag.group())
            self.assertNotRegex(tag.group(), r'\ssrc=')
        private = self.client.get("/privado", headers={"Accept-Encoding": "gzip"})
        self.assertNotIn("content-encoding", private.headers)
        self.assertIn("no-store", private.headers["cache-control"])
        sw = self.client.get("/sw.js").text
        self.assertNotIn("/static/images/halloween/phantom.jpg", sw)
        self.assertNotIn("/static/images/halloween/nosferatu.jpg", sw)
        self.assertIn('url.pathname === "/privado"', sw)
        for path in ("67.webp", "diogo-week-53.webp", "italy.webp"):
            response = self.client.get("/static/images/" + path)
            self.assertEqual(response.status_code, 200)
            self.assertIn("max-age=86400", response.headers["cache-control"])
            self.assertEqual(response.headers["content-type"], "image/webp")
            self.assertNotIn("content-encoding", response.headers)
            unchanged = self.client.get("/static/images/" + path, headers={"If-None-Match": response.headers["etag"]})
            self.assertEqual(unchanged.status_code, 304)
            self.assertIn("max-age=86400", unchanged.headers["cache-control"])
        self.assertEqual(self.client.get("/static/images/pizza.png").status_code, 404)
        for old, new in (("67.png", "67.webp"), ("diogo-week-53.png", "diogo-week-53.webp"), ("italy.gif", "italy.webp")):
            redirect = self.client.get("/static/images/" + old, follow_redirects=False)
            self.assertEqual(redirect.status_code, 307)
            self.assertEqual(redirect.headers["location"], "/static/images/" + new)

    def test_database_write_guard_rejects_changed_configuration(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"DATABASE_URL": "sqlite:///unsafe.db"}):
            with self.assertRaises(RuntimeError):
                self.isolated.assert_safe()
            with self.assertRaises(RuntimeError):
                with self.db.engine.begin() as conn:
                    conn.exec_driver_sql("DELETE FROM users")

    def test_cached_letterboxd_film_url_checks_host_and_path(self):
        from app.main import cached_letterboxd_film_url
        from unittest.mock import MagicMock
        db = MagicMock()
        query = db.query.return_value.filter.return_value.limit.return_value
        query.all.return_value = [("https://evil.example/film/fight-club/",),
                                  ("https://letterboxd.com/search/fight-club/",),
                                  ("https://letterboxd.com/film/fight-club/?tracking=1",)]
        self.assertEqual(cached_letterboxd_film_url(db, 550), "https://letterboxd.com/film/fight-club/")
        query.all.return_value = [("https://letterboxd.com/search/fight-club/",)]
        self.assertIsNone(cached_letterboxd_film_url(db, 550))
        db.reset_mock()
        self.assertIsNone(cached_letterboxd_film_url(db, None))
        db.query.assert_not_called()

    def test_public_pages_and_content_types(self):
        for route in ["/", "/preview", "/portugal", "/admin", "/archive",
                      "/como-funciona", "/watch", "/profile/test-user", "/leaderboard"]:
            with self.subTest(route=route):
                response = self.client.get(route)
                self.assertEqual(response.status_code, 200)
                self.assertIn("text/html", response.headers["content-type"])
                self.assertIn("<!doctype html>", response.text.lower())
        self.assertEqual(self.client.get("/health").status_code, 200)
        self.assertIn("javascript", self.client.get("/sw.js").headers["content-type"])

    def test_debug_endpoint_does_not_expose_credentials(self):
        for headers in [{}, {"Authorization": "Bearer invalid-token"}]:
            response = self.client.get("/debug/whoami", headers=headers)
            self.assertEqual(response.status_code, 404)
            self.assertNotIn("database_url", response.text)
            self.assertNotIn("token_prefix", response.text)

    def test_temporary_password_requires_change_and_revokes_sessions(self):
        from app.main import hash_password
        def cleanup():
            with self.db.SessionLocal() as session:
                session.query(self.models.User).filter(self.models.User.username.in_(["reset-admin", "Reset-Member"])).delete(synchronize_session=False)
                session.commit()
        self.addCleanup(cleanup)
        with self.db.SessionLocal() as session:
            admin = self.models.User(username="reset-admin", password_hash=hash_password("admin-pass"), is_admin=True)
            member = self.models.User(username="Reset-Member", password_hash=hash_password("original-pass"))
            session.add_all([admin, member])
            session.commit()
            member_id = member.id

        def login(username, password):
            response = self.client.post("/auth/login", json={"username": username, "password": password})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        def headers(token):
            return {"Authorization": "Bearer " + token}

        admin_token = login("reset-admin", "admin-pass")["token"]
        old_token = login("reset-member", "original-pass")["token"]
        endpoint = f"/admin/users/{member_id}/reset-password"
        payload = {"temporary_password": "temporary-pass"}
        self.assertEqual(self.client.post(endpoint, json=payload).status_code, 401)
        self.assertEqual(self.client.post(endpoint, json=payload, headers=headers(old_token)).status_code, 403)
        self.assertEqual(self.client.post(endpoint, json=payload, headers=headers(admin_token)).status_code, 200)
        self.assertEqual(self.client.get("/auth/me", headers=headers(old_token)).status_code, 401)
        self.assertEqual(self.client.post("/auth/login", json={"username": "reset-member", "password": "original-pass"}).status_code, 401)
        temporary = login("RESET-MEMBER", "temporary-pass")
        self.assertEqual(temporary["user"], {"id": member_id, "username": "Reset-Member"})
        self.assertTrue(temporary["password_change_required"])
        temporary_headers = headers(temporary["token"])
        self.assertEqual(self.client.get("/auth/me", headers=temporary_headers).status_code, 403)
        for password in ["short", "temporary-pass"]:
            self.assertEqual(self.client.post("/auth/change-password", headers=temporary_headers, json={"password": password}).status_code, 400)
        changed = self.client.post("/auth/change-password", headers=temporary_headers, json={"password": "private-new-pass"})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(self.client.get("/auth/me", headers=temporary_headers).status_code, 401)
        self.assertEqual(self.client.get("/auth/me", headers=headers(changed.json()["token"])).status_code, 200)
        self.assertFalse(login("reset-member", "private-new-pass")["password_change_required"])

    def test_week_themes_and_independent_preview(self):
        for theme in [None, "portugal", "netflix", "italian", "halloween"]:
            with self.subTest(theme=theme), self.db.SessionLocal() as session:
                week = self.models.Week(title="Frontend test", theme=theme, is_open=True)
                session.add(week)
                session.commit()
                try:
                    page = self.client.get("/")
                    self.assertEqual(page.status_code, 200)
                    if theme == "netflix":
                        self.assertIn('<body class="theme-netflix">', page.text)
                        self.assertIn('/static/images/netflix-n.png', page.text)
                    else:
                        filename = "portugal.html" if theme == "portugal" else "index.html"
                        self.assertEqual(page.content, (self.frontend.PAGES_DIR / filename).read_bytes())
                    preview = self.client.get("/preview")
                    self.assertEqual(preview.content, (self.frontend.PAGES_DIR / "index.html").read_bytes())
                finally:
                    session.delete(week)
                    session.commit()
        preview = self.client.get("/preview?theme=netflix")
        self.assertIn('<body class="theme-netflix">', preview.text)
        self.assertEqual(preview.headers["cache-control"], "no-store")

    def test_halloween_preview_demo_is_read_only_and_independent(self):
        with self.db.SessionLocal() as session:
            before = session.query(self.models.Week).count()
        preview = self.client.get("/preview?theme=halloween&demo=1")
        self.assertEqual(preview.status_code, 200)
        self.assertIn('<body class="theme-halloween">', preview.text)
        self.assertIn("Dados de demonstração", preview.text)
        self.assertEqual(preview.headers["cache-control"], "no-store")
        for stage in ["winner", "submissions", "voting"]:
            response = self.client.get("/preview/data", params={"path": "/weeks/current", "stage": stage})
            self.assertEqual(response.status_code, 200)
            data = response.json()
            self.assertLess(data["id"], 0)
            self.assertEqual(bool(data["winner_film_id"]), stage == "winner")
            self.assertNotIn("Nosferatu", [film["title"] for film in data["films"]])
            self.assertEqual(data["submissions_open"], stage == "submissions")
        details = self.client.get("/preview/data", params={"path": "/films/-671/details"}).json()
        self.assertEqual(details["title"], "Alien")
        self.assertIn("image.tmdb.org", details["backdrop_url"])
        self.assertEqual(self.client.get("/preview/data", params={"path": "https://example.com"}).status_code, 404)
        self.assertEqual(self.client.post("/preview/data", json={"path": "/weeks/current"}).status_code, 405)
        self.assertEqual(self.client.get("/preview?stage=invalid").status_code, 422)
        with self.db.SessionLocal() as session:
            self.assertEqual(session.query(self.models.Week).count(), before)

    def test_all_static_references_and_precache_urls_resolve(self):
        sources = [*self.frontend.FRONTEND_DIR.rglob("*"), Path(self.frontend.__file__)]
        urls = set()
        for source in sources:
            if source.suffix in {".html", ".css", ".js", ".json", ".py"}:
                urls.update(re.findall(r'/static/[\w./-]+', source.read_text(encoding="utf-8")))
        for url in sorted(urls):
            with self.subTest(url=url):
                response = self.client.get(url)
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.content)
        # HTML is served through page routes, never through the static directory.
        self.assertEqual(self.client.get("/static/pages/index.html").status_code, 404)

    def test_stylesheets_parse_and_imports_resolve(self):
        for source in (self.frontend.STATIC_DIR / "css").rglob("*.css"):
            with self.subTest(source=source.name):
                css = source.read_text(encoding="utf-8")
                errors = [rule for rule in tinycss2.parse_stylesheet(css) if rule.type == "error"]
                self.assertFalse(errors)
                for relative in re.findall(r'@import url\("(\./[^\"]+)"\)', css):
                    self.assertTrue((source.parent / relative).is_file(), relative)

    def voting_fixture(self, scheduled=True):
        from app import main
        main._rate_buckets.clear()
        clock = patch("app.week_schedule.time.time", return_value=1900000000)
        clock.start()
        self.addCleanup(clock.stop)
        with self.db.SessionLocal() as session:
            owner = self.models.User(username="film-owner", password_hash="unused", is_admin=True)
            voter = self.models.User(username="voter-only", password_hash="unused")
            session.add_all([owner, voter])
            session.flush()
            for user, token in [(owner, "owner-token"), (voter, "voter-token")]:
                session.add(self.models.Session(user_id=user.id, token=token,
                            created_at=1899999000, expires_at=1900010000))
            week = self.models.Week(title="Scheduled test", is_open=True,
                submission_deadline=1900000000 if scheduled else None,
                voting_deadline=1900000100 if scheduled else None)
            session.add(week)
            session.flush()
            film = self.models.Film(week_id=week.id, title="Candidate", submitter_key=str(owner.id))
            session.add(film)
            session.commit()
            ids = week.id, film.id, owner.id, voter.id

        def cleanup():
            with self.db.SessionLocal() as session:
                session.query(self.models.Week).filter_by(id=ids[0]).delete()
                session.query(self.models.User).filter(self.models.User.id.in_(ids[2:])).delete(synchronize_session=False)
                session.commit()
        self.addCleanup(cleanup)
        self.owner_auth = {"Authorization": "Bearer owner-token"}
        self.voter_auth = {"Authorization": "Bearer voter-token"}
        return ids[0], ids[1]

    def test_week_53_requires_diogoat_first_vote(self):
        from app import main
        main._rate_buckets.clear()
        with self.db.SessionLocal() as session:
            opener = self.models.User(id=2, username="diogoat", password_hash="unused", avatar_url="https://example.test/face.jpg")
            other = self.models.User(id=3, username="other", password_hash="unused")
            session.add_all([opener, other])
            session.flush()
            for user in [opener, other]:
                session.add(self.models.Session(user_id=user.id, token=f"gate-{user.id}", created_at=1, expires_at=2147483647))
            week = self.models.Week(id=53, title="Special edition", is_open=True, is_ready=True)
            session.add(week)
            session.flush()
            film = self.models.Film(week_id=53, title="Candidate", submitter_key="99")
            session.add(film)
            session.commit()
            film_id = film.id
        try:
            route = "/weeks/53/vote"
            body = {"film_id": film_id}
            headers = lambda uid: {"Authorization": f"Bearer gate-{uid}"}
            payload = self.client.get("/weeks/53").json()
            self.assertEqual(payload["first_vote_gate"]["user_id"], 2)
            self.assertNotEqual(payload["first_vote_gate"]["avatar_url"], "https://example.test/face.jpg")
            self.assertEqual(self.client.post(route, headers=headers(3), json=body).status_code, 403)
            response = self.client.post(route, headers=headers(2), json=body)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertIsNone(response.json()["first_vote_gate"])
            self.assertEqual(self.client.post(route, headers=headers(3), json=body).status_code, 200)
            with self.db.SessionLocal() as session:
                week = session.get(self.models.Week, 53)
                week.id = 54
                self.assertIsNone(main.first_vote_gate(session, week))
        finally:
            with self.db.SessionLocal() as session:
                session.query(self.models.Vote).filter_by(week_id=53).delete()
                session.query(self.models.Film).filter_by(week_id=53).delete()
                session.query(self.models.Week).filter_by(id=53).delete()
                session.query(self.models.Session).filter(self.models.Session.user_id.in_([2, 3])).delete(synchronize_session=False)
                session.query(self.models.User).filter(self.models.User.id.in_([2, 3])).delete(synchronize_session=False)
                session.commit()

    def test_vote_without_submission_and_existing_restrictions(self):
        week, film = self.voting_fixture()
        route = f"/weeks/{week}/vote"
        self.assertEqual(self.client.post(route, json={"film_id": film, "voter_key": "123"}).status_code, 401)
        self.assertEqual(self.client.post(route, headers=self.owner_auth, json={"film_id": film}).status_code, 403)
        with self.db.SessionLocal() as session:
            session.query(self.models.User).filter_by(username="voter-only").update({"is_banned": True})
            session.commit()
        self.assertEqual(self.client.post(route, headers=self.voter_auth, json={"film_id": film}).status_code, 403)
        with self.db.SessionLocal() as session:
            session.query(self.models.User).filter_by(username="voter-only").update({"is_banned": False})
            session.commit()
        response = self.client.post(route, headers=self.voter_auth, json={"film_id": film})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["films"][0]["votes"], 1)
        self.assertEqual(self.client.post(route, headers=self.voter_auth, json={"film_id": film}).status_code, 409)

    def test_deadline_boundaries_enforce_separate_phases(self):
        week, film = self.voting_fixture()
        vote = f"/weeks/{week}/vote"
        submit = f"/weeks/{week}/submissions"
        body = {"title": "Another film", "poster_url": "https://example.test/poster.jpg"}
        with patch("app.week_schedule.time.time", return_value=1899999999):
            self.assertEqual(self.client.get(f"/weeks/{week}").json()["phase"], "submissions")
            self.assertEqual(self.client.post(vote, headers=self.voter_auth, json={"film_id": film}).status_code, 400)
            self.assertEqual(self.client.post(submit, headers=self.voter_auth, json=body).status_code, 200)
        self.assertEqual(self.client.get(f"/weeks/{week}").json()["phase"], "voting")
        self.assertEqual(self.client.post(submit, headers=self.voter_auth, json=body).status_code, 400)
        with patch("app.week_schedule.time.time", return_value=1900000100):
            response = self.client.get(f"/weeks/{week}").json()
            self.assertEqual(response["phase"], "voting_closed")
            self.assertFalse(response["voting_open"])
            self.assertTrue(response["is_open"])  # Admin still confirms the result.
            self.assertEqual(self.client.post(vote, headers=self.voter_auth, json={"film_id": film}).status_code, 400)

    def test_manual_pause_does_not_reopen_submissions(self):
        week, film = self.voting_fixture(scheduled=False)
        admin = f"/admin/weeks/{week}"
        self.assertEqual(self.client.post(admin + "/start-voting", headers=self.owner_auth).status_code, 200)
        response = self.client.post(admin + "/stop-voting", headers=self.owner_auth)
        self.assertEqual(response.json()["phase"], "paused")
        self.assertFalse(response.json()["submissions_open"])
        self.assertEqual(self.client.post(f"/weeks/{week}/vote", headers=self.voter_auth, json={"film_id": film}).status_code, 400)
        self.assertEqual(self.client.post(admin + "/start-voting", headers=self.owner_auth).json()["phase"], "voting")

    def test_deadline_admin_validation_and_no_reopening_after_votes(self):
        week, film = self.voting_fixture()
        route = f"/admin/weeks/{week}/deadlines"
        valid = {"submission_deadline": 1900000000, "voting_deadline": 1900000200}
        self.assertEqual(self.client.post(route, headers=self.voter_auth, json=valid).status_code, 403)
        for body in [{"submission_deadline": 1900000000},
                     {"submission_deadline": 1900000000, "voting_deadline": 1899999999}]:
            self.assertEqual(self.client.post(route, headers=self.owner_auth, json=body).status_code, 422)
        self.assertEqual(self.client.post(route, headers=self.owner_auth, json=valid).status_code, 200)
        self.assertEqual(self.client.post(f"/weeks/{week}/vote", headers=self.voter_auth, json={"film_id": film}).status_code, 200)
        valid["submission_deadline"] += 50
        self.assertEqual(self.client.post(route, headers=self.owner_auth, json=valid).status_code, 409)

    def test_manual_close_before_deadline_blocks_votes_and_selects_winner(self):
        week, film = self.voting_fixture()
        vote = f"/weeks/{week}/vote"
        self.assertEqual(self.client.post(vote, headers=self.voter_auth, json={"film_id": film}).status_code, 200)
        response = self.client.post(f"/admin/weeks/{week}/close", headers=self.owner_auth)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["phase"], "closed")
        self.assertEqual(response.json()["winner_film_id"], film)
        self.assertLess(response.json()["server_time"], response.json()["voting_deadline"])
        self.assertEqual(self.client.post(vote, headers=self.voter_auth, json={"film_id": film}).status_code, 400)

    def test_lisbon_deadlines_in_winter_summer_and_clock_change(self):
        from datetime import datetime, timezone
        from fastapi import HTTPException
        from app.week_schedule import parse_deadlines
        for local, utc in [("2026-01-15T18:00", "2026-01-15T18:00"),
                           ("2026-07-15T18:00", "2026-07-15T17:00")]:
            start, _ = parse_deadlines({"submission_deadline": local,
                                       "voting_deadline": local.replace("18:00", "20:00")})
            self.assertEqual(start, int(datetime.fromisoformat(utc).replace(tzinfo=timezone.utc).timestamp()))
        with self.assertRaises(HTTPException):
            parse_deadlines({"submission_deadline": "2026-03-29T01:30",
                             "voting_deadline": "2026-03-29T04:00"})


    def test_club_film_sheet_keeps_local_data_if_tmdb_is_unavailable(self):
        _, film = self.voting_fixture()
        with patch.dict(os.environ, {"TMDB_API_KEY": ""}):
            response = self.client.get(f"/films/{film}/details")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["title"], "Candidate")
        self.assertEqual(response.json()["source"], "club")
        self.assertIsNone(response.json()["overview"])
        self.assertEqual(self.client.get("/films/999999/details").status_code, 404)

    def test_admin_backdrop_permissions_persistence_and_automatic_reset(self):
        _, film = self.voting_fixture()
        with self.db.SessionLocal() as session:
            session.get(self.models.Film, film).tmdb_id = 1878
            session.commit()
        images = [{"file_path": "/scene.jpg", "suitable": True, "url": "https://image.tmdb.org/t/p/w1280/scene.jpg"}]
        route = f"/admin/films/{film}"
        with patch("app.main.get_backdrops", return_value=images) as provider:
            for headers, expected in [({}, 401), (self.voter_auth, 403)]:
                self.assertEqual(self.client.get(route + "/backdrops", headers=headers).status_code, expected)
                self.assertEqual(self.client.patch(route + "/backdrop", headers=headers, json={"file_path": "/scene.jpg"}).status_code, expected)
            provider.assert_not_called()
            self.assertEqual(self.client.get(route + "/backdrops", headers=self.owner_auth).status_code, 200)
            for body in [{"file_path": "https://example.test/image.jpg"}, {"file_path": "/otherfilm.jpg"},
                         {"file_path": "/scene.jpg", "position_x": 101}, {"file_path": "/scene.jpg", "position_y": "nan"}, {}]:
                self.assertEqual(self.client.patch(route + "/backdrop", headers=self.owner_auth, json=body).status_code, 422)
            response = self.client.patch(route + "/backdrop", headers=self.owner_auth,
                json={"file_path": "/scene.jpg", "position_x": 65, "position_y": 30})
            self.assertEqual(response.status_code, 200, response.text)
        # New sessions and requests read the persisted override, not the TMDB cache.
        with patch("app.main.get_tmdb_details", return_value={"backdrop_url": "https://image.tmdb.org/t/p/w1280/auto.jpg"}):
            details = self.client.get(f"/films/{film}/details").json()
            self.assertTrue(details["backdrop_url"].endswith("/scene.jpg"))
            self.assertEqual(details["backdrop_position"], {"x": 65, "y": 30})
            self.assertEqual(details["backdrop_selection"], "manual")
            with patch("app.main.get_backdrops", side_effect=RuntimeError("must not be called")):
                self.assertEqual(self.client.patch(route + "/backdrop", headers=self.owner_auth, json={"file_path": None}).status_code, 200)
            details = self.client.get(f"/films/{film}/details").json()
            self.assertTrue(details["backdrop_url"].endswith("/auto.jpg"))
        with self.db.SessionLocal() as session:
            record = session.get(self.models.Film, film)
            self.assertIsNone(record.featured_backdrop_path)
            self.assertIsNone(record.featured_backdrop_x)

    def test_saved_backdrop_survives_provider_failure_and_is_cleared_on_rematch(self):
        _, film = self.voting_fixture()
        with self.db.SessionLocal() as session:
            record = session.get(self.models.Film, film)
            record.tmdb_id = 1878
            record.featured_backdrop_path = "/scene.jpg"
            session.commit()
        from fastapi import HTTPException
        with patch("app.main.get_tmdb_details", side_effect=HTTPException(503, "Unavailable")):
            self.assertTrue(self.client.get(f"/films/{film}/details").json()["backdrop_url"].endswith("/scene.jpg"))
        with patch("app.main.get_backdrops", side_effect=RuntimeError("Provider must not be needed to recrop an existing choice")):
            response = self.client.patch(f"/admin/films/{film}/backdrop", headers=self.owner_auth,
                json={"file_path": "/scene.jpg", "position_x": 60, "position_y": 35})
            self.assertEqual(response.status_code, 200)
        self.assertEqual(self.client.patch(f"/admin/films/{film}", headers=self.owner_auth, json={"tmdb_id": 129}).status_code, 200)
        with self.db.SessionLocal() as session:
            self.assertIsNone(session.get(self.models.Film, film).featured_backdrop_path)
            session.get(self.models.Film, film).featured_backdrop_path = "/oldscene.jpg"
            session.commit()
        match = {"tmdb_id": 1878, "canonical_title": "Fear and Loathing in Las Vegas", "canonical_year": 1998,
                 "poster_url": None, "match_score": 1, "needs_review": False}
        with patch("app.main.pick_best_tmdb_match", return_value=match):
            self.assertEqual(self.client.post(f"/admin/films/{film}/rematch", headers=self.owner_auth, json={}).status_code, 200)
        with self.db.SessionLocal() as session:
            self.assertIsNone(session.get(self.models.Film, film).featured_backdrop_path)

    def test_film_sheet_resolves_confident_match_without_editing_submission(self):
        _, film = self.voting_fixture()
        with patch.dict(os.environ, {"TMDB_API_KEY": "test-only-key"}), \
             patch("app.main.pick_best_tmdb_match", return_value={"tmdb_id": 129, "match_score": 100, "needs_review": False}), \
             patch("app.main.get_tmdb_details", return_value={"tmdb_id": 129, "source": "tmdb", "overview": "Synopsis"}):
            response = self.client.get(f"/films/{film}/details")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["tmdb_id"], 129)
        with self.db.SessionLocal() as session:
            self.assertIsNone(session.get(self.models.Film, film).tmdb_id)


if __name__ == "__main__":
    unittest.main()
