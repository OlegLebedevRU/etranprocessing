import asyncio
import contextlib
from logging.config import fileConfig

# Import all models so Alembic can detect them
with contextlib.suppress(ImportError):
    import etranprocessing_db.l4desk  # noqa: F401

from etranprocessing_db.assistant import AssistantTurn  # noqa: F401
from etranprocessing_db.base import Base
from etranprocessing_db.camera_credentials import (  # noqa: F401
    CameraCredentialProfile,
    CameraCredentialReceipt,
)
from etranprocessing_db.file_manager import FileManagerAgent  # noqa: F401
from etranprocessing_db.inventory import (  # noqa: F401
    TerminalToolsInventory,
    TerminalToolsInventoryInbox,
)
from etranprocessing_db.models import (  # noqa: F401
    ApiToken,
    BalanceTerminalTsp,
    BillingOrder,
    BillingOrderItem,
    CertificatePin,
    EmailLog,
    EmailVerification,
    GateGaugeRecord,
    Group,
    License,
    MenuVariant,
    MenuVariantSnapshot,
    Org,
    OrgBillingSettings,
    OrgStatus,
    Payment,
    PaymentParam,
    Service,
    TechGateRecord,
    Terminal,
    TerminalCertDiscovery,
    TerminalCertHistory,
    TerminalMenuBinding,
    TerminalType,
    Tsp,
    TspParameterCode,
)
from etranprocessing_db.models.device_events import (  # noqa: F401
    DeviceAdminEvent,
    TerminalIdentityChange,
)
from etranprocessing_db.models.mqtt_quarantine import MqttQuarantineOperation  # noqa: F401
from sqlalchemy import pool
from sqlalchemy.ext.asyncio import async_engine_from_config

from alembic import context
from app.config import settings

# this is the Alembic Config object, which provides
# access to the values within the .ini file in use.
config = context.config

# Override sqlalchemy.url from application settings
config.set_main_option("sqlalchemy.url", settings.database_url)

# Interpret the config file for Python logging.
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# Set target metadata for autogenerate support
target_metadata = Base.metadata


def run_migrations_offline() -> None:
    """Run migrations in 'offline' mode."""
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        render_as_batch=True,
    )

    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection):
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        render_as_batch=True,
    )

    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations():
    """Run migrations in 'online' mode with async engine."""
    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)

    await connectable.dispose()


def run_migrations_online() -> None:
    """Run migrations in 'online' mode."""
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
