"""Persist optional submission lotteries and rotation snapshots."""
from alembic import op
import sqlalchemy as sa

revision = "k1e2f3a4b5c6"
down_revision = "j0d1e2f3a4b5"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("submission_lotteries",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("week_id", sa.Integer, sa.ForeignKey("weeks.id", ondelete="CASCADE"), nullable=False, unique=True),
        sa.Column("confirmed_by", sa.Integer, sa.ForeignKey("users.id"), nullable=False),
        sa.Column("confirmed_at", sa.Integer, nullable=False))
    op.create_table("submission_lottery_entries",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("lottery_id", sa.Integer, sa.ForeignKey("submission_lotteries.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id"), nullable=False),
        sa.Column("username", sa.String, nullable=False),
        sa.Column("status", sa.String, nullable=False),
        sa.Column("missed_before", sa.Integer, nullable=False),
        sa.Column("streak_before", sa.Integer, nullable=False),
        sa.Column("missed_after", sa.Integer, nullable=False),
        sa.Column("streak_after", sa.Integer, nullable=False),
        sa.UniqueConstraint("lottery_id", "user_id", name="uq_lottery_entry_user"))
    op.create_index("ix_submission_lottery_entries_lottery_id", "submission_lottery_entries", ["lottery_id"])
    op.create_table("submission_lottery_rotation",
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id"), primary_key=True),
        sa.Column("missed", sa.Integer, nullable=False),
        sa.Column("streak", sa.Integer, nullable=False))
    op.create_table("submission_lottery_drafts",
        sa.Column("token", sa.String, primary_key=True),
        sa.Column("week_id", sa.Integer, sa.ForeignKey("weeks.id", ondelete="CASCADE"), nullable=False),
        sa.Column("admin_id", sa.Integer, sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.Integer, nullable=False),
        sa.Column("snapshot", sa.JSON, nullable=False))
    op.create_index("ix_submission_lottery_drafts_week_id", "submission_lottery_drafts", ["week_id"])


    # Supabase exposes public tables through its Data API by default on some
    # projects. The backend connects as the table owner or a BYPASSRLS role.
    # Keep SQLite development compatible and also support PostgreSQL installs
    # that do not define Supabase's anon/authenticated roles.
    if op.get_context().dialect.name == "postgresql":
        op.execute("ALTER TABLE submission_lotteries ENABLE ROW LEVEL SECURITY")
        op.execute("ALTER TABLE submission_lottery_entries ENABLE ROW LEVEL SECURITY")
        op.execute("ALTER TABLE submission_lottery_rotation ENABLE ROW LEVEL SECURITY")
        op.execute("ALTER TABLE submission_lottery_drafts ENABLE ROW LEVEL SECURITY")
        op.execute("""REVOKE ALL PRIVILEGES ON TABLE submission_lotteries,
            submission_lottery_entries, submission_lottery_rotation,
            submission_lottery_drafts FROM PUBLIC""")
        op.execute("""REVOKE ALL PRIVILEGES ON SEQUENCE submission_lotteries_id_seq,
            submission_lottery_entries_id_seq FROM PUBLIC""")
        op.execute("""
            DO $$
            BEGIN
              IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                REVOKE ALL PRIVILEGES ON TABLE submission_lotteries,
                  submission_lottery_entries, submission_lottery_rotation,
                  submission_lottery_drafts FROM anon;
                REVOKE ALL PRIVILEGES ON SEQUENCE submission_lotteries_id_seq,
                  submission_lottery_entries_id_seq FROM anon;
              END IF;
              IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                REVOKE ALL PRIVILEGES ON TABLE submission_lotteries,
                  submission_lottery_entries, submission_lottery_rotation,
                  submission_lottery_drafts FROM authenticated;
                REVOKE ALL PRIVILEGES ON SEQUENCE submission_lotteries_id_seq,
                  submission_lottery_entries_id_seq FROM authenticated;
              END IF;
            END $$
        """)


        # REVOKE cannot remove privileges inherited through other roles. Abort
        # the transaction instead of leaving an API role with effective access.
        op.execute("""
            DO $$
            DECLARE
              api_role TEXT;
              object_name TEXT;
              privilege_name TEXT;
            BEGIN
              FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
                FOREACH object_name IN ARRAY ARRAY[
                  'submission_lotteries', 'submission_lottery_entries',
                  'submission_lottery_rotation', 'submission_lottery_drafts'
                ] LOOP
                  FOREACH privilege_name IN ARRAY ARRAY[
                    'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'
                  ] LOOP
                    IF has_table_privilege(api_role, quote_ident(current_schema()) || '.' || quote_ident(object_name), privilege_name) THEN
                      RAISE EXCEPTION 'Unexpected inherited table privilege for role %; stop.', api_role;
                    END IF;
                  END LOOP;
                END LOOP;
                FOREACH object_name IN ARRAY ARRAY[
                  'submission_lotteries_id_seq', 'submission_lottery_entries_id_seq'
                ] LOOP
                  FOREACH privilege_name IN ARRAY ARRAY['USAGE', 'SELECT', 'UPDATE'] LOOP
                    IF has_sequence_privilege(api_role, quote_ident(current_schema()) || '.' || quote_ident(object_name), privilege_name) THEN
                      RAISE EXCEPTION 'Unexpected inherited sequence privilege for role %; stop.', api_role;
                    END IF;
                  END LOOP;
                END LOOP;
              END LOOP;
            END $$
        """)


def downgrade():
    op.drop_index("ix_submission_lottery_drafts_week_id", table_name="submission_lottery_drafts")
    op.drop_table("submission_lottery_drafts")
    op.drop_table("submission_lottery_rotation")
    op.drop_index("ix_submission_lottery_entries_lottery_id", table_name="submission_lottery_entries")
    op.drop_table("submission_lottery_entries")
    op.drop_table("submission_lotteries")
