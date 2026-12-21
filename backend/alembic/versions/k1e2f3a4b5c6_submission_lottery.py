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


def downgrade():
    op.drop_index("ix_submission_lottery_drafts_week_id", table_name="submission_lottery_drafts")
    op.drop_table("submission_lottery_drafts")
    op.drop_table("submission_lottery_rotation")
    op.drop_index("ix_submission_lottery_entries_lottery_id", table_name="submission_lottery_entries")
    op.drop_table("submission_lottery_entries")
    op.drop_table("submission_lotteries")
