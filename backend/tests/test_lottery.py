import os, random, tempfile, time, unittest
from pathlib import Path
from unittest.mock import patch
from app.lottery import select_members

class SelectionTests(unittest.TestCase):
    def test_priority_and_no_streak_cap(self):
        members = [dict(id=i, status='eligible', missed=0, streak=5) for i in range(10)]
        members[8].update(missed=2, streak=9)
        members[9].update(missed=4, streak=10)
        selected = select_members(members, random.Random(1))
        self.assertEqual(len(selected), 5)
        self.assertTrue({8,9}.issubset(selected))
    def test_exclusion_and_shortage(self):
        members = [dict(id=i, status=s, missed=2, streak=4) for i,s in enumerate(['eligible','banned','unavailable','eligible'])]
        self.assertEqual(select_members(members, random.Random(1)), {0,3})
    def test_simulation(self):
        for rate in (0, .1, .2, .3):
            rng = random.Random(2026)
            missed, streak, full = [0]*10, [0]*10, 0
            for _ in range(10000):
                members = [dict(id=i, status='banned' if rng.random()<rate else 'eligible', missed=missed[i], streak=streak[i]) for i in range(10)]
                chosen = select_members(members, rng); full += len(chosen)==5
                for m in members:
                    i=m['id']
                    if i in chosen: missed[i],streak[i]=0,streak[i]+1
                    elif m['status']=='eligible': missed[i],streak[i]=missed[i]+1,0
                    else: streak[i]=0
            print(f'punishment={rate:.0%}: {full}/10000 weeks with five')
            self.assertGreater(full, 9000)

class LotteryTests(unittest.TestCase):
    def setUp(self):
        from tests.isolated_database import IsolatedDatabase
        isolated = self.isolated = IsolatedDatabase()
        self.addCleanup(isolated.close)
        self.main,self.db,self.m=isolated.main,isolated.db,isolated.models
        self.client=isolated.client
        with self.db.SessionLocal() as db:
            for i in range(1,11):
                db.add(self.m.User(id=i,username=f'member{i}',password_hash='unused',is_admin=i==1,is_banned=i==10))
                db.add(self.m.Session(user_id=i,token=f'token{i}',created_at=1,expires_at=int(time.time())+3600))
            db.add(self.m.Week(id=100,title='Test',is_open=True)); db.commit()
        self.headers={'Authorization':'Bearer token1'}; self.main._rate_buckets.clear()
    def draw(self, unavailable=None):
        return self.client.post('/admin/weeks/100/lottery/draw',headers=self.headers,json={'unavailable':unavailable or []})
    def test_confirm_submission_and_votes(self):
        self.assertIsNone(self.client.get('/weeks/current').json()['lottery'])
        draft=self.draw([9]).json()
        self.assertEqual(sum(m['status']=='selected' for m in draft['members']),5)
        self.assertIsNone(self.client.get('/weeks/current').json()['lottery'])
        result=self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']})
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code,409)
        missed=next(m['id'] for m in draft['members'] if m['status']=='missed')
        selected=next(m['id'] for m in draft['members'] if m['status']=='selected')
        auth=lambda i:{'Authorization':f'Bearer token{i}'}
        with patch.object(self.main,'pick_best_tmdb_match',return_value={'canonical_title':'Film','canonical_year':2000,'poster_url':None,'tmdb_id':None,'match_score':None,'needs_review':False}):
            self.assertEqual(self.client.post('/weeks/100/submissions',headers=auth(missed),json={'title':'Film'}).status_code,403)
            added=self.client.post('/weeks/100/submissions',headers=auth(selected),json={'title':'Film'})
            self.assertEqual(added.status_code,200,added.text)
        film_id=added.json()['films'][0]['id']
        with self.db.SessionLocal() as db:
            db.get(self.m.Week,100).is_ready=True; db.commit()
        self.assertEqual(self.client.post('/weeks/100/vote',headers=auth(selected),json={'film_id':film_id}).status_code,403)
        self.assertEqual(self.client.post('/weeks/100/vote',headers=auth(10),json={'film_id':film_id}).status_code,403)
        self.assertEqual(self.client.post('/weeks/100/vote',headers=auth(missed),json={'film_id':film_id}).status_code,200)
        with self.db.SessionLocal() as db:
            self.assertEqual(db.get(self.m.LotteryRotation,missed).missed,1)
            self.assertEqual(db.get(self.m.LotteryRotation,9).missed,0)
    def test_existing_films_authorization_and_changed_ban(self):
        self.assertEqual(self.client.get('/admin/weeks/100/lottery',headers={'Authorization':'Bearer token2'}).status_code,403)
        with self.db.SessionLocal() as db:
            db.add(self.m.Film(week_id=100,title='Existing',submitter_key='10')); db.commit()
        draft=self.draw().json()
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code,409)
        with self.db.SessionLocal() as db:
            self.assertEqual(db.query(self.m.Film).count(),1); self.assertEqual(db.query(self.m.Lottery).count(),0)
            db.get(self.m.User,3).is_banned=True; db.commit()
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code,409)

    def test_concurrent_confirmations_and_persistence(self):
        from concurrent.futures import ThreadPoolExecutor
        draft = self.draw().json()
        def confirm(_):
            return self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = sorted(pool.map(confirm, range(2)))
        self.assertEqual(statuses, [200, 409])
        self.db.engine.dispose()
        with self.db.SessionLocal() as db:
            self.assertEqual(db.query(self.m.Lottery).count(),1)
            self.assertEqual(db.query(self.m.LotteryEntry).count(),10)
            self.assertEqual(db.query(self.m.LotteryRotation).count(),10)

    def test_normal_week_does_not_change_rotation_and_excluded_preserves_misses(self):
        with self.db.SessionLocal() as db:
            db.add(self.m.LotteryRotation(user_id=9, missed=2, streak=4))
            db.add(self.m.LotteryRotation(user_id=10, missed=3, streak=5)); db.commit()
        draft=self.draw([9]).json()
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code,200)
        with self.db.SessionLocal() as db:
            r9=db.get(self.m.LotteryRotation,9); r10=db.get(self.m.LotteryRotation,10)
            self.assertEqual((r9.missed,r9.streak),(2,0)); self.assertEqual((r10.missed,r10.streak),(3,0))
            db.add(self.m.Week(id=101,title='Normal',is_open=True)); db.commit()
        self.assertIsNone(self.client.get('/weeks/current').json()['lottery'])
        with self.db.SessionLocal() as db:
            self.assertEqual((db.get(self.m.LotteryRotation,9).missed,db.get(self.m.LotteryRotation,9).streak),(2,0))

    def test_unban_does_not_grant_submission_ban_overrides_selection(self):
        draft=self.draw().json()
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']}).status_code,200)
        selected=next(m['id'] for m in draft['members'] if m['status']=='selected')
        with self.db.SessionLocal() as db:
            db.get(self.m.User,10).is_banned=False
            db.get(self.m.User,selected).is_banned=True; db.commit()
        def submit(i):
            return self.client.post('/weeks/100/submissions',headers={'Authorization':f'Bearer token{i}'},json={'title':'Film'})
        self.assertEqual(submit(10).status_code,403)
        self.assertEqual(submit(selected).status_code,403)

    def test_repeated_draw_invalidates_old_draft(self):
        old=self.draw().json(); new=self.draw().json()
        self.assertNotEqual(old['token'],new['token'])
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':old['token']}).status_code,409)
        self.assertEqual(self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':new['token']}).status_code,200)

    def test_metadata_lookup_does_not_hold_week_lock_and_rechecks_lottery(self):
        from threading import Event
        from concurrent.futures import ThreadPoolExecutor
        started, release = Event(), Event()
        draft = self.draw().json()
        missed = next(m['id'] for m in draft['members'] if m['status']=='missed')
        def lookup(*args):
            started.set()
            if not release.wait(5): raise RuntimeError('metadata wait timed out')
            return {'canonical_title':'Film','canonical_year':2000,'poster_url':None,'tmdb_id':None,'match_score':None,'needs_review':False}
        def submit():
            return self.client.post('/weeks/100/submissions',headers={'Authorization':f'Bearer token{missed}'},json={'title':'Film'})
        with patch.object(self.main, 'pick_best_tmdb_match', side_effect=lookup), ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(submit)
            self.assertTrue(started.wait(5))
            try:
                confirmed = self.client.post('/admin/weeks/100/lottery/confirm',headers=self.headers,json={'token':draft['token']})
                self.assertEqual(confirmed.status_code,200,confirmed.text)
            finally: release.set()
            self.assertEqual(pending.result(timeout=5).status_code,403)
        with self.db.SessionLocal() as db: self.assertEqual(db.query(self.m.Film).count(),0)

    def test_metadata_lookup_rechecks_participation_ban(self):
        from threading import Event
        from concurrent.futures import ThreadPoolExecutor
        started, release = Event(), Event()
        def lookup(*args):
            started.set()
            if not release.wait(5): raise RuntimeError('metadata wait timed out')
            return {'canonical_title':'Film','canonical_year':2000,'poster_url':None,'tmdb_id':None,'match_score':None,'needs_review':False}
        def submit():
            return self.client.post('/weeks/100/submissions',headers={'Authorization':'Bearer token2'},json={'title':'Film'})
        with patch.object(self.main, 'pick_best_tmdb_match', side_effect=lookup), ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(submit)
            self.assertTrue(started.wait(5))
            try:
                with self.db.SessionLocal() as db:
                    db.get(self.m.User,2).is_banned=True; db.commit()
            finally: release.set()
            self.assertEqual(pending.result(timeout=5).status_code,403)
