"""Opt-in PostgreSQL release tests. Requires a disposable localhost database.

Set CINEMA_TEST_PG_URL to a database whose name begins cinema_test_. Each test
creates and drops only its own randomly named schema. Never use production.
"""
import os
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import patch
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

URL = os.environ.get("CINEMA_TEST_PG_URL")

@unittest.skipUnless(URL, "Set CINEMA_TEST_PG_URL to an isolated local PostgreSQL database")
class PostgreSQLReleaseTests(unittest.TestCase):
    def setUp(self):
        url = make_url(URL)
        if url.get_backend_name() != 'postgresql' or url.host not in ('127.0.0.1','localhost','::1') or not (url.database or '').startswith('cinema_test_'):
            raise RuntimeError('Refusing non-local or non-test PostgreSQL database')
        self.schema = 'cinema_test_' + uuid.uuid4().hex
        self.admin_engine = create_engine(url)
        with self.admin_engine.begin() as conn:
            conn.execute(text('CREATE SCHEMA ' + self.schema))
        self.addCleanup(self.cleanup_schema)
        scoped = url.update_query_dict({'options': '-csearch_path=' + self.schema})
        self.url = scoped.render_as_string(hide_password=False)
        self.env = patch.dict(os.environ, {'DATABASE_URL': self.url, 'SUPABASE_URL':'', 'SUPABASE_SERVICE_ROLE_KEY':''})
        self.env.start(); self.addCleanup(self.env.stop)
        from alembic import command
        from alembic.config import Config
        self.command, self.config = command, Config('alembic.ini')
        command.upgrade(self.config, 'j0d1e2f3a4b5')
        self.engine = create_engine(scoped)
        self.addCleanup(self.engine.dispose)
        with self.engine.begin() as c:
            c.execute(text("INSERT INTO users (id,username,password_hash,is_admin,is_banned,ban_reason,banned_at,must_change_password) VALUES (1,'historic','hash',false,true,'reason',123,false),(2,'historical_voter','hash',false,false,NULL,NULL,false)"))
            c.execute(text("INSERT INTO weeks (id,title,is_open,is_ready,is_special,voting_paused) VALUES (40,'historic',false,false,false,false)"))
            c.execute(text("INSERT INTO films (id,week_id,title,submitter_key,needs_review) VALUES (1,40,'historical film','1',false)"))
            c.execute(text("INSERT INTO votes (id,week_id,film_id,voter_key) VALUES (1,40,1,'2')"))
            c.execute(text("INSERT INTO ban_requirements (id,user_id,title) VALUES (1,1,'required')"))
            c.execute(text("SELECT setval(pg_get_serial_sequence('films','id'), 1, true)"))
            self.before = self.snapshot(c)
            existing = {row[0] for row in c.execute(text("SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')"))}
            self.supabase_roles = existing == {'anon', 'authenticated'}
            if self.supabase_roles:
                # Simulate projects that grant new tables and sequences to API roles.
                c.execute(text(f'GRANT USAGE ON SCHEMA "{self.schema}" TO anon, authenticated'))
                c.execute(text(f'ALTER DEFAULT PRIVILEGES IN SCHEMA "{self.schema}" GRANT ALL ON TABLES TO anon, authenticated'))
                c.execute(text(f'ALTER DEFAULT PRIVILEGES IN SCHEMA "{self.schema}" GRANT ALL ON SEQUENCES TO anon, authenticated'))
        command.upgrade(self.config, 'head')
        with self.engine.connect() as c: self.assertEqual(self.before, self.snapshot(c))
        # Import safely after the scoped URL is set; explicitly replace cached factories.
        from app import db, main, models, frontend
        from fastapi.testclient import TestClient
        self.main,self.db,self.m = main,db,models
        self.factory=sessionmaker(bind=self.engine,autocommit=False,autoflush=False)
        for obj,name,value in [(db,'engine',self.engine),(db,'SessionLocal',self.factory),(main,'SessionLocal',self.factory),(frontend,'SessionLocal',self.factory)]:
            patcher=patch.object(obj,name,value); patcher.start(); self.addCleanup(patcher.stop)
        main._rate_buckets.clear(); main.clear_response_cache()
        self.client=TestClient(main.app); self.addCleanup(self.client.close)
        with self.factory() as s:
            for i in range(10,20):
                s.add(models.User(id=i,username=f'member{i}',password_hash='unused',is_admin=i==10,is_banned=False))
                s.add(models.Session(user_id=i,token=f'token{i}',created_at=1,expires_at=int(time.time())+3600))
            s.add(models.Week(id=100,title='current',is_open=True,is_ready=False))
            s.commit()
        self.headers={'Authorization':'Bearer token10'}

    def cleanup_schema(self):
        if not self.schema.startswith('cinema_test_') or len(self.schema)!=44: raise RuntimeError('Unsafe schema')
        with self.admin_engine.begin() as conn: conn.execute(text('DROP SCHEMA ' + self.schema + ' CASCADE'))
        self.admin_engine.dispose()

    def snapshot(self,c):
        return {n:c.execute(text('SELECT * FROM '+n+' ORDER BY id')).fetchall() for n in ('users','weeks','films','votes','ban_requirements')}

    def draw(self):
        r=self.client.post('/admin/weeks/100/lottery/draw',headers=self.headers,json={'unavailable':[1]})
        self.assertEqual(r.status_code,200,r.text); return r.json()

    def confirm(self, token):
        return self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':token})

    def test_migration_rollback_preserves_history(self):
        self.client.close()
        with self.engine.begin() as c:
            c.execute(text("DELETE FROM sessions WHERE user_id >= 10")); c.execute(text("DELETE FROM users WHERE id >= 10")); c.execute(text("DELETE FROM weeks WHERE id = 100"))
        self.command.downgrade(self.config,'j0d1e2f3a4b5')
        with self.engine.connect() as c: self.assertEqual(self.before,self.snapshot(c))
        self.command.upgrade(self.config,'head')
        with self.engine.connect() as c: self.assertEqual(self.before,self.snapshot(c))

    def test_rls_and_api_role_privileges(self):
        tables = ('submission_lotteries','submission_lottery_entries','submission_lottery_rotation','submission_lottery_drafts')
        with self.engine.connect() as c:
            for table in tables:
                secured = c.execute(text("SELECT relrowsecurity FROM pg_class WHERE oid = CAST(:name AS regclass)"), {'name': table}).scalar_one()
                self.assertTrue(secured, table)
                public = c.execute(text("SELECT count(*) FROM pg_class, LATERAL aclexplode(coalesce(relacl, acldefault('r', relowner))) a WHERE oid = CAST(:name AS regclass) AND a.grantee=0"), {'name': table}).scalar_one()
                self.assertEqual(public, 0, table)
                if self.supabase_roles:
                    for role in ('anon','authenticated'):
                        for privilege in ('SELECT','INSERT','UPDATE','DELETE'):
                            allowed = c.execute(text("SELECT has_table_privilege(:role, :name, :privilege)"), {'role': role, 'name': table, 'privilege': privilege}).scalar_one()
                            self.assertFalse(allowed, (table, role, privilege))
            if self.supabase_roles:
                for sequence in ('submission_lotteries_id_seq','submission_lottery_entries_id_seq'):
                    for role in ('anon','authenticated'):
                        for privilege in ('USAGE','SELECT','UPDATE'):
                            allowed = c.execute(text("SELECT has_sequence_privilege(:role, :name, :privilege)"), {'role': role, 'name': sequence, 'privilege': privilege}).scalar_one()
                            self.assertFalse(allowed, (sequence, role, privilege))
        if self.supabase_roles:
            from sqlalchemy.exc import DBAPIError
            for role in ('anon', 'authenticated'):
                with self.assertRaises(DBAPIError) as caught:
                    with self.engine.begin() as c:
                        c.execute(text('SET LOCAL ROLE ' + role))
                        c.execute(text('SELECT * FROM submission_lottery_drafts'))
                self.assertEqual(caught.exception.orig.pgcode, '42501')

    def test_simultaneous_confirmation_and_uniqueness(self):
        token=self.draw()['token']
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses=sorted(pool.map(lambda _:self.confirm(token).status_code, range(2)))
        self.assertEqual(statuses,[200,409])
        with self.factory() as s:
            self.assertEqual(s.query(self.m.Lottery).count(),1)
            self.assertEqual(s.query(self.m.LotteryEntry).count(),12)
        from sqlalchemy.exc import IntegrityError
        with self.assertRaises(IntegrityError):
            with self.engine.begin() as c: c.execute(text("INSERT INTO submission_lotteries (week_id,confirmed_by,confirmed_at) VALUES (100,10,1)"))
        with self.factory() as s: self.assertEqual(s.query(self.m.Lottery).count(),1)
        with self.assertRaises(IntegrityError):
            with self.engine.begin() as c:
                c.execute(text("INSERT INTO submission_lottery_entries (lottery_id,user_id,username,status,missed_before,streak_before,missed_after,streak_after) SELECT lottery_id,user_id,username,status,missed_before,streak_before,missed_after,streak_after FROM submission_lottery_entries LIMIT 1"))
        with self.factory() as s: self.assertEqual(s.query(self.m.LotteryEntry).count(),12)

    def test_submission_race_and_no_lock_during_metadata(self):
        draft=self.draw(); unselected=next(m['id'] for m in draft['members'] if m['status']=='missed' and m['id']>=10)
        started,release=Event(),Event()
        def lookup(*args):
            started.set(); self.assertTrue(release.wait(10))
            return {'canonical_title':'Film','canonical_year':2000,'poster_url':None,'tmdb_id':None,'match_score':None,'needs_review':False}
        with patch.object(self.main,'pick_best_tmdb_match',side_effect=lookup), ThreadPoolExecutor(max_workers=2) as pool:
            future=pool.submit(lambda:self.client.post('/weeks/100/submissions',headers={'Authorization':f'Bearer token{unselected}'},json={'title':'Film'}))
            self.assertTrue(started.wait(5))
            try:
                confirm_future=pool.submit(self.confirm,draft['token'])
                self.assertEqual(confirm_future.result(timeout=5).status_code,200)
            finally: release.set()
            self.assertEqual(future.result(timeout=5).status_code,403)
        with self.factory() as s: self.assertEqual(s.query(self.m.Film).filter_by(week_id=100).count(),0)

    def test_submission_commits_before_confirmation(self):
        from sqlalchemy import event
        draft=self.draw()
        unselected=next(m['id'] for m in draft['members'] if m['status']=='missed' and m['id']>=10)
        started,release=Event(),Event()
        def pause_insert(connection,cursor,statement,parameters,context,executemany):
            if statement.lstrip().upper().startswith('INSERT INTO FILMS '):
                started.set()
                if not release.wait(10): raise RuntimeError('submission wait timed out')
        event.listen(self.engine,'before_cursor_execute',pause_insert)
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                submission=pool.submit(lambda:self.client.post('/weeks/100/submissions',headers={'Authorization':f'Bearer token{unselected}'},json={'title':'Film','poster_url':'https://example.test/x.jpg'}))
                self.assertTrue(started.wait(5))
                confirm=pool.submit(self.confirm,draft['token'])
                try:
                    time.sleep(.25)
                    self.assertFalse(confirm.done(), 'confirmation should wait for submission')
                finally: release.set()
                self.assertEqual(submission.result(timeout=5).status_code,200)
                self.assertEqual(confirm.result(timeout=5).status_code,409)
        finally:
            release.set(); event.remove(self.engine,'before_cursor_execute',pause_insert)
        with self.factory() as session:
            self.assertEqual(session.query(self.m.Film).filter_by(week_id=100).count(),1)
            self.assertEqual(session.query(self.m.Lottery).count(),0)

    def test_failure_during_confirmation_rolls_back_everything(self):
        from sqlalchemy import event
        from sqlalchemy.exc import IntegrityError
        draft=self.draw()
        def fail_entry(connection,cursor,statement,parameters,context,executemany):
            if statement.lstrip().upper().startswith('INSERT INTO SUBMISSION_LOTTERY_ENTRIES'):
                raise IntegrityError(statement,parameters,Exception('synthetic failure'))
        event.listen(self.engine,'before_cursor_execute',fail_entry)
        try: self.assertEqual(self.confirm(draft['token']).status_code,409)
        finally: event.remove(self.engine,'before_cursor_execute',fail_entry)
        with self.factory() as session:
            self.assertEqual(session.query(self.m.Lottery).count(),0)
            self.assertEqual(session.query(self.m.LotteryEntry).count(),0)
            self.assertEqual(session.query(self.m.LotteryRotation).count(),0)
            self.assertEqual(session.query(self.m.LotteryDraft).count(),1)

    def test_ban_change_invalidates_draw(self):
        draft=self.draw()
        # Hold the user update open while confirmation attempts to lock that row.
        connection=self.engine.connect(); tx=connection.begin()
        try:
            connection.execute(text("UPDATE users SET is_banned=true WHERE id=11"))
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending=pool.submit(self.confirm,draft['token'])
                time.sleep(.25)
                self.assertFalse(pending.done(), "confirmation should wait for the ban transaction")
                tx.commit()
                self.assertEqual(pending.result(timeout=5).status_code,409)
        finally:
            if tx.is_active: tx.rollback()
            connection.close()
        with self.factory() as s: self.assertEqual(s.query(self.m.Lottery).count(),0)

    def test_normal_week_accepts_all_members(self):
        for i in range(10,20):
            r=self.client.post('/weeks/100/submissions',headers={'Authorization':f'Bearer token{i}'},json={'title':f'Film {i}','poster_url':'https://example.test/x.jpg'})
            self.assertEqual(r.status_code,200,r.text)
        with self.factory() as s:
            self.assertEqual(s.query(self.m.Film).filter_by(week_id=100).count(),10)
            self.assertEqual(s.query(self.m.Lottery).count(),0)
