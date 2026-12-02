"""Store completed DeepSeek message continuation state outside the transcript."""

from alembic import op
import sqlalchemy as sa

revision = "028_deepseek_message_state"
down_revision = "027_durable_run_cancellation"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "deepseek_message_state",
        sa.Column("message_id", sa.String(36), sa.ForeignKey("messages.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("reasoning", sa.Text(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("deepseek_message_state")
