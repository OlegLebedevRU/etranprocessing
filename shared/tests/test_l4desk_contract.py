from __future__ import annotations

import ast
import importlib
import json
import subprocess
import sys
from pathlib import Path

import pytest
from schema_contract import describe_metadata
from sqlalchemy import BigInteger, DateTime, Integer
from sqlalchemy.orm import configure_mappers

from etranprocessing_db import Base

HERE = Path(__file__).parent
BASELINE = json.loads(
    (HERE / "fixtures" / "baseline_schema_v028.json").read_text(encoding="utf-8")
)


def test_root_import_keeps_legacy_metadata():
    script = "import etranprocessing_db as db; import json; print(json.dumps(sorted(db.Base.metadata.tables)))"
    result = subprocess.run(
        [sys.executable, "-c", script], check=True, capture_output=True, text=True
    )
    assert json.loads(result.stdout) == sorted(BASELINE)


def test_expand_does_not_modify_existing_tables():
    importlib.import_module("etranprocessing_db.l4desk")
    configure_mappers()
    current = describe_metadata(Base.metadata)
    for name, expected in BASELINE.items():
        if name == "certificate_pins":
            additions = {
                "purpose",
                "renewal_auth_serial",
                "renewal_csr_sha256",
                "renewal_response",
            }
            assert [
                c for c in current[name]["columns"] if c["name"] not in additions
            ] == expected["columns"]
            assert current[name]["indexes"] == expected["indexes"]
            assert "ck_certificate_pins_purpose" in current[name]["ddl"]
        elif name == "balance_terminal_tsp":
            assert current[name]["columns"] == expected["columns"]
            indexes = current[name]["indexes"]
            assert [
                index
                for index in indexes
                if "uq_balance_day_terminal_tsp_ver" not in index
            ] == expected["indexes"]
            unique = next(
                index for index in indexes if "uq_balance_day_terminal_tsp_ver" in index
            )
            assert (
                "int_day, org_id, terminal_id, tsp_id, coalesce(menu_version, 0)"
                in unique
            )
            assert current[name]["ddl"] == "\n".join(
                line
                for line in expected["ddl"].split("\n")
                if "CONSTRAINT uq_balance_day_terminal_tsp_ver" not in line
            )
        elif name == "terminals":
            assert [
                c
                for c in current[name]["columns"]
                if c["name"]
                not in {"l4desk_subscription_enabled", "credential_recipient_pem"}
            ] == expected["columns"]
            assert current[name]["indexes"] == expected["indexes"]
            column = Base.metadata.tables[name].c.l4desk_subscription_enabled
            assert not column.nullable
            assert str(getattr(column.server_default, "arg", None)) == "false"
            assert getattr(column.default, "arg", None) is False
            assert (
                current[name]["ddl"]
                .replace(
                    "\tl4desk_subscription_enabled BOOLEAN DEFAULT false NOT NULL, \n",
                    "",
                )
                .replace("\tcredential_recipient_pem TEXT, \n", "")
                == expected["ddl"]
            )
        else:
            assert current[name] == expected


def test_all_new_models_have_keys_and_named_financial_metadata():
    module = importlib.import_module("etranprocessing_db.l4desk")
    tables = [
        table
        for name, table in Base.metadata.tables.items()
        if name not in BASELINE
        and not name.startswith(
            (
                "fm_",
                "terminal_tools_inventory",
                "camera_credential_",
                "terminal_identity_",
                "device_admin_",
            )
        )
    ]
    assert len(tables) >= 22
    for table in tables:
        assert table.primary_key.columns
        for column in table.columns:
            if isinstance(column.type, DateTime):
                assert column.type.timezone
            if column.name.endswith("_kopecks"):
                assert isinstance(column.type, (Integer, BigInteger))
            for foreign_key in column.foreign_keys:
                assert foreign_key.column is not None
        if table.name.startswith("fin_"):
            for item in [*table.constraints, *table.indexes]:
                assert item.name is not None and item.name.startswith("fin_")
                assert len(item.name) <= 63
    assert len(module.__all__) == len(tables)


def test_iot_baseline_contract():
    module = importlib.import_module("etranprocessing_db.l4desk")
    inbox = module.IotEventInbox.__table__
    assert list(inbox.primary_key.columns.keys()) == ["event_id"]
    assert isinstance(inbox.c.cursor.type, BigInteger)
    assert not any(index.unique for index in inbox.indexes)
    for name in (
        "event_id",
        "terminal_id",
        "session_id",
        "operation_id",
        "correlation_id",
    ):
        assert inbox.c[name].type.length == 128
    assert str(inbox.c.payload.type) == "JSON"
    assert module.IotEventQuarantine.__table__.primary_key.columns.keys() == ["id"]
    for cls in (
        module.IotEventInbox,
        module.IotEventQuarantine,
        module.IotConsumerCheckpoint,
    ):
        assert all(column.server_default is None for column in cls.__table__.columns)
    assert inbox.c.status.default.arg == "processed"
    assert module.IotConsumerCheckpoint.__table__.c.last_cursor.default.arg == 0


def test_model_modules_are_declarative_only():
    package = Path(__file__).parents[1] / "etranprocessing_db"
    for name in (
        "l4desk.py",
        "file_manager.py",
        "camera_credentials.py",
        "models/l4desk.py",
        "models/finance.py",
        "models/iot.py",
        "models/device_events.py",
    ):
        tree = ast.parse((package / name).read_text(encoding="utf-8"))
        assert not any(
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            for node in ast.walk(tree)
        )
        imports = [
            node
            for node in ast.walk(tree)
            if isinstance(node, (ast.Import, ast.ImportFrom))
        ]
        for node in imports:
            modules = (
                [alias.name for alias in node.names]
                if isinstance(node, ast.Import)
                else [node.module or ""]
            )
            assert all(
                item.split(".")[0]
                in {
                    "__future__",
                    "datetime",
                    "uuid",
                    "typing",
                    "sqlalchemy",
                    "etranprocessing_db",
                }
                for item in modules
            )


def test_published_schema_matches_models():
    importlib.import_module("etranprocessing_db.l4desk")
    importlib.import_module("etranprocessing_db.file_manager")
    importlib.import_module("etranprocessing_db.inventory")
    importlib.import_module("etranprocessing_db.camera_credentials")
    importlib.import_module("etranprocessing_db.models.device_events")
    importlib.import_module("etranprocessing_db.models.mqtt_quarantine")
    importlib.import_module("etranprocessing_db.assistant")
    path = HERE.parent / "docs" / "l4desk" / "schema-v040.json"
    assert describe_metadata(Base.metadata) == json.loads(
        path.read_text(encoding="utf-8")
    )


@pytest.mark.parametrize(
    "name",
    ["fin_usage_daily", "fin_terminal_monthly_charges", "fin_ledger_transactions"],
)
def test_financial_facts_do_not_depend_on_hot_events(name):
    importlib.import_module("etranprocessing_db.l4desk")
    table = Base.metadata.tables[name]
    assert {
        "source_project",
        "source_event_id",
        "source_events_hash",
        "archive_batch_id",
    } <= set(table.columns.keys())
    assert all(not fk.target_fullname.startswith("iot_") for fk in table.foreign_keys)


def test_media_channels_allow_exactly_one_independent_console():
    from sqlalchemy import create_engine
    from sqlalchemy.exc import IntegrityError

    importlib.import_module("etranprocessing_db.l4desk")
    table = Base.metadata.tables["l4desk_remote_sessions"]
    with create_engine("sqlite://").begin() as conn:
        table.create(conn)

        def reserve(number, channel, kind="video"):
            conn.execute(
                table.insert().values(
                    id=number,
                    tenant_id=1,
                    terminal_id=42,
                    operation_id=str(number),
                    correlation_id=str(number),
                    session_type=kind,
                    provider_lease_id=str(number),
                    media_channel=channel,
                )
            )

        reserve(1, "camera")
        reserve(2, "desktop")
        for idx, channel in enumerate(("desktop", "camera", "exclusive"), 3):
            with pytest.raises(IntegrityError):
                reserve(idx, channel)
        reserve(6, "exclusive", "console")
        with pytest.raises(IntegrityError):
            reserve(10, "exclusive", "console")
        conn.execute(table.delete().where(table.c.id == 1))
        reserve(7, "camera")
        conn.execute(table.delete())
        reserve(8, "exclusive", "console")
        reserve(9, "exclusive")
        with pytest.raises(IntegrityError):
            reserve(10, "desktop")
