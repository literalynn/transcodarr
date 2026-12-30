"""Base allégée : données jamais relues retirées, index du tableau de bord.

- media_files.probe (sonde ffprobe brute) et job_progress_snapshots : écrits à
  chaque fichier et toutes les 10 s d'encodage, jamais lus ;
- jobs.log_tail des encodages réussis : double du fichier de log ;
- index jamais utilisés remplacés par deux index couvrants : les statistiques se
  lisent dans l'index au lieu de parcourir la table entière ;
- autovacuum plus fréquent sur les deux grosses tables : au seuil par défaut
  (20 %), il fallait ~100 000 lignes modifiées pour le déclencher.

Pour rendre la place au disque, une fois, application arrêtée :
  VACUUM (FULL, ANALYZE) media_files; VACUUM (FULL, ANALYZE) jobs;

Revision ID: 0006
Revises: 0005
Create Date: 2026-12-30
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0006"
down_revision: str | None = "0005"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_OLD_INDEXES: dict[str, tuple[str, list[str | sa.TextClause]]] = {
    "ix_mf_mtime": ("media_files", ["mtime"]),
    "ix_mf_gain": ("media_files", [sa.text("estimated_gain_bytes DESC NULLS LAST")]),
    "ix_mf_lib_status": ("media_files", ["library_id", "status"]),
    "ix_jobs_finished": ("jobs", [sa.text("finished_at DESC")]),
    "ix_jobs_library": ("jobs", ["library_id"]),
    "ix_jobs_failure_category": ("jobs", ["failure_category"]),
}


def upgrade() -> None:
    op.drop_table("job_progress_snapshots")
    op.drop_column("media_files", "probe")
    op.execute(
        "DELETE FROM app_settings WHERE key IN ('progress_snapshot_interval_s', 'dovi_tool_path')"
    )
    for name, (table, _) in _OLD_INDEXES.items():
        op.drop_index(name, table_name=table)
    op.execute("UPDATE jobs SET log_tail = NULL WHERE state = 'success' AND log_tail IS NOT NULL")
    op.create_index(
        "ix_mf_lib_status",
        "media_files",
        ["library_id", "status"],
        postgresql_include=["video_codec", "audio_codec", "failure_category", "attempt_count"],
    )
    op.create_index(
        "ix_jobs_stats",
        "jobs",
        [sa.text("finished_at DESC")],
        postgresql_include=[
            "state", "library_id", "dry_run", "bytes_saved", "gain_percent", "duration_s",
            "src_codec", "dst_codec", "src_resolution", "strategy", "attempt",
            "failure_category",
        ],
    )
    for table in ("media_files", "jobs"):
        op.execute(
            f"ALTER TABLE {table} SET (autovacuum_vacuum_scale_factor = 0.02, "
            "autovacuum_vacuum_insert_scale_factor = 0.02, "
            "autovacuum_analyze_scale_factor = 0.02)"
        )


def downgrade() -> None:
    for table in ("media_files", "jobs"):
        op.execute(
            f"ALTER TABLE {table} RESET (autovacuum_vacuum_scale_factor, "
            "autovacuum_vacuum_insert_scale_factor, autovacuum_analyze_scale_factor)"
        )
    op.drop_index("ix_jobs_stats", table_name="jobs")
    op.drop_index("ix_mf_lib_status", table_name="media_files")
    for name, (table, columns) in _OLD_INDEXES.items():
        op.create_index(name, table, columns)
    op.add_column("media_files", sa.Column("probe", postgresql.JSONB(), nullable=True))
    op.create_table(
        "job_progress_snapshots",
        sa.Column(
            "job_id",
            sa.BigInteger(),
            sa.ForeignKey("jobs.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "ts",
            sa.DateTime(timezone=True),
            primary_key=True,
            server_default=sa.text("now()"),
        ),
        sa.Column("percent", sa.Numeric(5, 2)),
        sa.Column("fps", sa.Numeric(8, 2)),
        sa.Column("speed", sa.Numeric(6, 2)),
        sa.Column("bitrate_kbps", sa.Integer()),
    )
