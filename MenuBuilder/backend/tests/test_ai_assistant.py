from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from etranprocessing_db.assistant import AssistantTurn
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.config import settings
from app.models import (
    Group,
    MenuVariant,
    Org,
    Service,
    Terminal,
    TerminalMenuBinding,
    TerminalType,
)
from app.models_l4desk import L4DeskTerminal
from app.routers import ai_assistant as api
from app.services import ai_assistant as ai
from app.services.assistant_extensions import platerra as pt


@pytest.fixture
def anyio_backend():
    return "asyncio"


USER = {"ai_profile": "classic", "org_id": 41, "user_id": 99, "role_id": 3}


@pytest.mark.anyio
async def test_payment_aggregates_and_licence(database):
    now = datetime.now(UTC)
    async with database() as db:
        for org, term, amount in [(41, 1, 1234), (42, 2, 5000)]:
            db.add(
                pt.Payment(
                    org_id=org,
                    terminal_id=term,
                    paym_datetime=now,
                    paym_ext_id="private",
                    paym_amount=amount,
                    paym_tsp_code=9,
                    paym_state=2,
                )
            )
        db.add(
            pt.License(terminal_id=1, org_id=41, expires_at=now + timedelta(days=12))
        )
        await db.commit()
    turn = AssistantTurn(
        actions=[ai.context(ai.PLATERRA)],
        org_id=41,
        terminal_id=1,
        device_id=22,
        sn="one",
    )
    today = now.astimezone(pt.resolve_tz("Europe/Moscow")).date()
    facts, _ = await ai.execute(
        USER, turn, "payments", pt.Payments(start=today, end=today)
    )
    assert facts["rows"] == [["Оплачен", 1, 1234]]
    assert "private" not in str(facts)
    facts, _ = await ai.execute(USER, turn, "expiry", ai.Arguments())
    assert facts["license"] and facts["certificate"] is None


@pytest.mark.anyio
async def test_request_rejected_before_provider(database):
    with pytest.raises(HTTPException) as exc:
        await api.actor(42, USER)
    assert exc.value.status_code == 403
    with pytest.raises(HTTPException) as exc:
        await api.ask(22, request().model_copy(update={"sn": "stale"}), USER)
    assert exc.value.status_code == 409
    with pytest.raises(HTTPException) as exc:
        await api.ask(
            22, request().model_copy(update={"prompt": "Authorization: ..."}), USER
        )
    assert exc.value.status_code == 422


@pytest.fixture
async def database(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        for cls in (
            AssistantTurn,
            L4DeskTerminal,
            pt.License,
            pt.Payment,
            Org,
            TerminalType,
            Terminal,
            MenuVariant,
            TerminalMenuBinding,
            Group,
            Service,
        ):
            await conn.run_sync(cls.metadata.tables[cls.__tablename__].create)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    for module in (api, ai):
        monkeypatch.setattr(module, "async_session", sessions)
    monkeypatch.setattr(api, "configured", lambda org: True)
    monkeypatch.setattr(settings, "product_scope_split_enabled", False)
    async with sessions() as db:
        db.add_all(
            [
                Org(org_id=41, name="tenant", org_name="tenant", site_mode="both"),
                Terminal(id=1, org_id=41, device_id=22, sn="one"),
                Terminal(id=2, org_id=42, device_id=23, sn="two"),
                MenuVariant(id=7, org_id=41, name="first"),
                TerminalMenuBinding(device_id=22, menu_variant_id=7),
            ]
        )
        await db.commit()
    yield sessions
    await engine.dispose()


def request(extension_id: str | None = ai.PLATERRA.id):
    return api.Ask(
        extension_id=extension_id, sn="one", id=uuid4(), thread=uuid4(), prompt="Сводка"
    )


@pytest.mark.anyio
async def test_chat_dedup_scope_limit_and_usage(database, monkeypatch):
    async def generate(turn, messages, tools):
        turn.usage = [{"input": 54, "output": 10}]
        return SimpleNamespace(content="answer", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    monkeypatch.setattr(settings, "ai_messages_per_minute", 1)
    body = request()
    row = await api.ask(22, body, USER)
    assert row == await api.ask(22, body, USER)
    for number, status in [(22, 429), (23, 404)]:
        with pytest.raises(HTTPException) as exc:
            await api.ask(number, request(), USER)
        assert exc.value.status_code == status
    assert not (await api.history(22, {**USER, "user_id": 100}))["turns"]
    assert (await api.usage(41, 1, USER))[settings.yandex_ai_model]["input"] == 54


@pytest.mark.anyio
async def test_report_requires_evidence_even_in_follow_up(database, monkeypatch):
    async def generate(turn, messages, tools):
        assert tools
        return SimpleNamespace(content="Инкассации не найдены", tool_calls=[])

    async def inkass(**kwargs):
        assert kwargs["device_ids"] == "22" and kwargs["org_id"] == 41
        assert kwargs["date_from"] == "2026-08-01"
        assert kwargs["date_to"] == "2026-08-31"
        return {
            "total": 1,
            "items": [{"sn": "one", "inkass_datetime": "2026-08-24", "total_sum": 0}],
        }

    monkeypatch.setattr(ai, "generate", generate)
    monkeypatch.setattr(pt.reports, "get_inkass_report", inkass)
    body = request().model_copy(
        update={"prompt": "Покажи последнюю инкассацию за месяц"}
    )
    first = await api.ask(22, body, USER)
    assert first["answer"].startswith("Отчёт не получен")
    second = await api.ask(
        22,
        body.model_copy(
            update={
                "id": uuid4(),
                "prompt": "Покажи инкассации с 2026-08-01 по 2026-08-31",
            }
        ),
        USER,
    )
    assert second["actions"][0]["kind"] == "inkass"
    assert "2026-08-24 · 0,00 ₽" in second["answer"]
    assert pt.report_fallback("с 2026-02-31 по 2026-03-01", {"balance"}) is None
    assert (
        pt.report_fallback("с 2026-08-01 по 2026-08-31", {"payments", "inkass"}) is None
    )


def test_report_currency_units_and_aggregates():
    dates = {"date_from": "2026-09-01", "date_to": "2026-09-30"}
    balance = {
        **dates,
        "days_minor": [
            {
                "2026-09-04": {"amount": 40000, "count": 2},
                "2026-09-05": {"amount": 39000, "count": 3},
            }
        ],
    }
    result = pt.report_text("balance", balance, summary=True)
    assert result.endswith("операций: 5 · 790,00 ₽")
    assert "400,00" not in result
    inkass = {**dates, "count": 1, "last_10": [{"date": "2026-09-04", "rubles": 400}]}
    assert "400,00 ₽" in pt.report_text("inkass", inkass, summary=False)
    payments = {
        **dates,
        "group": "day",
        "rows": [["2026-09-04", 2, 123456], ["2026-09-05", 1, -5]],
    }
    result = pt.report_text("payments", payments, summary=False)
    assert "-0,05 ₽" in result and "1 234,51 ₽" in result
    payments["top_31"] = True
    assert "Итого" not in pt.report_text("payments", payments, summary=False)


@pytest.mark.anyio
async def test_current_menu_and_config_followups(database, monkeypatch):
    async def generate(turn, messages, tools):
        return SimpleNamespace(content="Уточните", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    for prompt, expected in [
        ("Какое меню сейчас?", "menu"),
        ("Открой конфиг", "config"),
    ]:
        body = request().model_copy(update={"prompt": prompt})
        assert (await api.ask(22, body, USER))["actions"][0]["kind"] == expected
        assert not (
            await api.ask(
                22,
                request(None).model_copy(update={"prompt": prompt}),
                {**USER, "role_id": 5},
            )
        )["actions"]


@pytest.mark.anyio
async def test_confirmation_only_once(database, monkeypatch):
    async def generate(turn, messages, tools):
        call = SimpleNamespace(function=SimpleNamespace(name="clone", arguments={}))
        return SimpleNamespace(content="ok", tool_calls=[call] if tools else [])

    monkeypatch.setattr(ai, "generate", generate)
    row = await api.ask(22, request(), USER)
    assert "created" not in row["actions"][0]
    confirm = api.Confirm(name="next")
    with pytest.raises(HTTPException):
        await api.confirm(22, row["id"], confirm, {**USER, "user_id": 100})
    result = await api.confirm(22, row["id"], confirm, USER)
    assert result["actions"][0]["created"] != 7
    assert result == await api.confirm(22, row["id"], confirm, USER)
    async with database() as db:
        assert (await db.get(TerminalMenuBinding, 1)).menu_variant_id == 7


@pytest.mark.anyio
async def test_model_cannot_escalate_or_leak_usage(database, monkeypatch):
    async def generate(turn, messages, tools):
        assert set(tools) == {"disk", "certificate"}
        turn.usage = [{"input": None, "output": None}]
        return SimpleNamespace(
            tool_calls=[
                SimpleNamespace(function=SimpleNamespace(name="clone", arguments={}))
            ]
        )

    monkeypatch.setattr(ai, "generate", generate)
    with pytest.raises(HTTPException) as e:
        await api.ask(22, request(None), {**USER, "role_id": 5})
    assert e.value.status_code == 502
    assert (await api.usage(41, 1, USER))[settings.yandex_ai_model]["unknown"] == 1


@pytest.mark.anyio
async def test_cross_device_clone_and_assignment(database, monkeypatch):
    async with database() as db:
        db.add(Terminal(id=3, org_id=41, device_id=24, sn="three"))
        db.add(MenuVariant(id=8, org_id=41, name="second"))
        db.add(TerminalMenuBinding(device_id=24, menu_variant_id=8))
        await db.commit()

    async def generate(turn, messages, tools):
        call = SimpleNamespace(
            function=SimpleNamespace(name="clone", arguments={"source_device": 24})
        )
        return SimpleNamespace(content="ok", tool_calls=[call] if tools else [])

    monkeypatch.setattr(ai, "generate", generate)
    with pytest.raises(HTTPException) as exc:
        await api.ask(22, request(), USER)
    assert exc.value.status_code == 422
    row = await api.ask(22, request().model_copy(update={"prompt": "Копия с 24"}), USER)
    assert row["actions"][0]["variant"] == 8
    confirmed = await api.confirm(
        22, row["id"], api.Confirm(name="copy", assign=True), USER
    )
    async with database() as db:
        assert (await db.get(TerminalMenuBinding, 1)).menu_variant_id == confirmed[
            "actions"
        ][0]["created"]
        assert (await db.get(TerminalMenuBinding, 2)).menu_variant_id == 8


@pytest.mark.anyio
@pytest.mark.parametrize(
    "role,profile,site",
    [
        (5, "classic", "both"),
        (1, "l4desk", "both"),
        (1, "classic", "l4desk"),
        (3, "classic", "l4desk"),
    ],
)
async def test_windows_only_profile(database, role, profile, site):
    user = await api.actor(41, {**USER, "role_id": role}, profile)
    async with database() as db:
        org = await db.get(Org, 41)
        assert org
        org.site_mode = site
        await db.commit()
    assert not (await api.history(22, user))["classic"]
    with pytest.raises(HTTPException) as exc:
        await api.config_access(22, user)
    assert exc.value.status_code == 403
    turn = AssistantTurn(
        actions=[ai.context(None)], org_id=41, terminal_id=1, device_id=22, sn="one"
    )
    for name in pt.FUNCTIONS:
        with pytest.raises(HTTPException) as exc:
            await ai.execute(user, turn, name, ai.Arguments())
        assert exc.value.status_code == 403
    facts, card = await ai.execute(user, turn, "certificate", ai.Arguments())
    assert set(facts) == {"certificate"}
    assert set(card) == {"kind", "certificate"}


@pytest.mark.anyio
async def test_switching_profile_cannot_replay_or_confirm(database, monkeypatch):
    async def generate(turn, messages, tools):
        call = SimpleNamespace(function=SimpleNamespace(name="clone", arguments={}))
        return SimpleNamespace(content="ok", tool_calls=[call] if tools else [])

    monkeypatch.setattr(ai, "generate", generate)
    classic = await api.actor(41, {**USER, "role_id": 1}, "classic")
    windows = await api.actor(41, classic, "l4desk")
    assert (await api.config_access(22, classic, uuid4(), ai.PLATERRA.id))[
        "sn"
    ] == "one"
    body = request()
    row = await api.ask(22, body, classic)
    assert (await api.history(22, windows))["turns"] == []
    with pytest.raises(HTTPException) as exc:
        await api.ask(22, body, windows)
    assert exc.value.status_code == 403
    with pytest.raises(HTTPException) as exc:
        await api.confirm(22, row["id"], api.Confirm(name="blocked"), windows)
    assert exc.value.status_code == 403


@pytest.mark.anyio
async def test_real_sdk_offline(monkeypatch):
    from contextlib import asynccontextmanager

    import httpx
    from yandex_ai_studio_sdk._client import AsyncCloudClient

    async def send(url, json, **kwargs):
        assert json["max_tokens"] == settings.ai_max_output_tokens
        assert json["tools"] and json["parallel_tool_calls"] is False
        return httpx.Response(
            200,
            request=httpx.Request("POST", "https://localhost"),
            json={
                "id": "result",
                "created": 1000,
                "model": "test",
                "usage": {
                    "prompt_tokens": 12,
                    "completion_tokens": 9,
                    "total_tokens": 21,
                },
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "test",
                                    "type": "function",
                                    "function": {"name": "expiry", "arguments": "{}"},
                                }
                            ],
                        },
                    }
                ],
            },
        )

    @asynccontextmanager
    async def transport(*args, **kwargs):
        yield SimpleNamespace(post=send)

    monkeypatch.setattr(AsyncCloudClient, "httpx_for_service", transport)
    monkeypatch.setattr(settings, "yandex_ai_folder_id", "unit-test")
    monkeypatch.setattr(settings, "yandex_ai_api_key", str(uuid4()))
    turn = AssistantTurn(model="test", usage=[])
    choice = await ai.generate(
        turn, [{"role": "user", "content": "test"}], {**ai.COMMON, **pt.FUNCTIONS}
    )
    assert next(iter(choice.tool_calls)).function.name == "expiry"
    assert turn.usage == [{"input": 12, "output": 9}]


@pytest.mark.anyio
async def test_common_catalog_explicit_activation_and_scope(database, monkeypatch):
    windows = {**USER, "role_id": 5}
    assert (await api.history(22, windows))["extensions"][0]["denial"]
    assert not (await api.history(22, USER))["extensions"][0]["denial"]
    calls = []

    async def generate(turn, messages, tools):
        calls.append((messages, tools))
        return SimpleNamespace(content="ok", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    for user, extension in [(windows, ai.PLATERRA.id), (USER, "unknown")]:
        with pytest.raises(HTTPException) as exc:
            await api.ask(22, request(extension), user)
        assert exc.value.status_code == 403
    base = request(None)
    row = await api.ask(22, base.model_copy(update={"prompt": "Покажи платежи"}), USER)
    assert row["actions"] == [{"kind": "suggest", "extension_id": ai.PLATERRA.id}]
    assert not calls
    for new_id in [base.id, uuid4()]:
        with pytest.raises(HTTPException) as exc:
            await api.ask(
                22,
                base.model_copy(update={"id": new_id, "extension_id": ai.PLATERRA.id}),
                USER,
            )
        assert exc.value.status_code == 409
    with pytest.raises(HTTPException):
        await api.config_access(22, USER, base.thread, ai.PLATERRA.id)
    plain = await api.ask(22, request(None), USER)
    assert plain["extension_id"] is None and not plain["archived"]
    assert set(calls[0][1]) == {"disk", "certificate"}
    assert "Platerra" not in str(calls[0][0])
    assert len(calls[0][0]) == 2


@pytest.mark.anyio
async def test_closed_extension_is_readonly_and_cannot_confirm(database, monkeypatch):
    async def generate(turn, messages, tools):
        call = SimpleNamespace(function=SimpleNamespace(name="clone", arguments={}))
        return SimpleNamespace(content="ok", tool_calls=[call] if tools else [])

    monkeypatch.setattr(ai, "generate", generate)
    body = request()
    row = await api.ask(22, body, USER)
    assert row["extension_id"] == ai.PLATERRA.id and row["extension_version"] == 1
    assert (await api.config_access(22, USER, body.thread, ai.PLATERRA.id))[
        "sn"
    ] == "one"
    with pytest.raises(HTTPException):
        await api.close_thread(22, body.thread, {**USER, "user_id": 100})
    await api.close_thread(22, body.thread, USER)
    archived = (await api.history(22, USER))["turns"][0]
    assert archived["archived"] and not archived["actions"]
    for op in [
        api.ask(22, body, USER),
        api.confirm(22, body.id, api.Confirm(name="blocked"), USER),
        api.config_access(22, USER, body.thread, ai.PLATERRA.id),
    ]:
        with pytest.raises(HTTPException) as exc:
            await op
        assert exc.value.status_code == 409


@pytest.mark.anyio
async def test_legacy_and_previous_versions_never_reach_model(database, monkeypatch):
    body = request()
    async with database() as db:
        db.add(
            AssistantTurn(
                id=body.id,
                thread=body.thread,
                org_id=41,
                user_id=99,
                classic=True,
                terminal_id=1,
                device_id=22,
                sn="one",
                started=datetime.now(UTC),
                status="done",
                prompt="old",
                answer="old answer",
                model="test",
                actions=[{"kind": "clone"}],
            )
        )
        await db.commit()
    assert (await api.history(22, USER))["turns"][0]["archived"]
    with pytest.raises(HTTPException):
        await api.confirm(22, body.id, api.Confirm(name="old"), USER)
    with pytest.raises(HTTPException):
        await api.ask(22, body.model_copy(update={"id": uuid4()}), USER)

    async def generate(turn, messages, tools):
        assert len(messages) == 2
        return SimpleNamespace(content="ok", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    fresh = request()
    await api.ask(22, fresh, USER)
    monkeypatch.setattr(ai.PLATERRA, "version", 2)
    with pytest.raises(HTTPException):
        await api.ask(22, fresh, USER)


@pytest.mark.anyio
async def test_report_context_contains_parameters_without_amounts(
    database, monkeypatch
):
    async def generate(turn, messages, tools):
        if len(messages) > 2:
            assert "790,00" not in str(messages)
            assert "balance" in str(messages)
        return SimpleNamespace(content="ok", tool_calls=[])

    async def balance(**kwargs):
        return {
            "items": [
                {"device_id": 22, "days": {"2026-09-01": {"amount": 79000, "count": 1}}}
            ]
        }

    monkeypatch.setattr(ai, "generate", generate)
    monkeypatch.setattr(pt.reports, "get_balance_by_terminal", balance)
    body = request().model_copy(update={"prompt": "Баланс с 2026-09-01 по 2026-09-02"})
    assert "790,00" in (await api.ask(22, body, USER))["answer"]
    follow = await api.ask(
        22,
        body.model_copy(update={"id": uuid4(), "prompt": "А за прошлую неделю?"}),
        USER,
    )
    assert follow["actions"][0]["kind"] == "balance"
    assert follow["actions"][0]["period"]["start"] != "2026-09-01"

    await api.ask(
        22, body.model_copy(update={"id": uuid4(), "prompt": "Объясни результат"}), USER
    )


@pytest.mark.anyio
async def test_common_report_without_cloud(database, monkeypatch):
    async def no_cloud(*args):
        pytest.fail("explicit report should not call the provider")

    monkeypatch.setattr(ai, "generate", no_cloud)
    body = request().model_copy(update={"prompt": "Покажи платежи за вчера по услугам"})
    first = await api.ask(22, body, USER)
    assert first["actions"][0]["period"]["group"] == "service"
    follow = await api.ask(
        22,
        body.model_copy(update={"id": uuid4(), "prompt": "А за прошлую неделю?"}),
        USER,
    )
    assert follow["actions"][0]["period"]["group"] == "service"
    assert (await api.usage(41, 1, USER))[settings.yandex_ai_model]["attempts"] == 0


def test_local_dates_and_ambiguous_routes():
    today = datetime(2026, 12, 29, tzinfo=UTC).date()
    local = ai.PLATERRA.local_call
    assert local("Покажи платежи по дням за последние 7 дней", today, None) == (
        "payments",
        {"start": "2026-12-23", "end": "2026-12-29", "group": "day"},
    )
    assert local("Баланс за прошлую неделю", today, None) == (
        "balance",
        {"start": "2026-12-21", "end": "2026-12-27"},
    )
    for prompt in (
        "Платежи за вчера по терминалу 5",
        "Копия меню",
        "А за вчера?",
        "Не показывай баланс за вчера",
    ):
        assert local(prompt, today, None) is None
    assert not ai.PLATERRA.matches("Как открыть меню Пуск?")


@pytest.mark.anyio
async def test_registered_reference_extension_gets_only_base_functions(
    database, monkeypatch
):
    class Reference(ai.Extension):
        id = "reference"
        title = "Справка"
        version = 3
        description = "Тест"
        instructions = "Справочное руководство"

    monkeypatch.setitem(ai.REGISTRY, Reference.id, Reference())

    async def generate(turn, messages, tools):
        assert set(tools) == set(ai.COMMON)
        assert Reference.instructions in messages[0]["content"]
        assert "Platerra" not in str(messages)
        return SimpleNamespace(content="ok", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    row = await api.ask(22, request(Reference.id), USER)
    assert row["extension_version"] == 3
    with pytest.raises(HTTPException):
        await api.config_access(22, USER, row["thread"], Reference.id)


@pytest.mark.anyio
async def test_running_branch_close_and_late_result(database, monkeypatch):
    body = request()

    async def generate(turn, messages, tools):
        with pytest.raises(HTTPException) as exc:
            await api.close_thread(22, body.thread, USER)
        assert exc.value.status_code == 409
        async with database() as db:
            running = await db.get(AssistantTurn, turn.id)
            assert running
            running.started = datetime.now(UTC) - timedelta(seconds=91)
            await db.commit()
        await api.close_thread(22, body.thread, USER)
        return SimpleNamespace(content="late", tool_calls=[])

    monkeypatch.setattr(ai, "generate", generate)
    with pytest.raises(HTTPException) as exc:
        await api.ask(22, body, USER)
    assert exc.value.status_code == 409
    assert not (await api.history(22, USER))["turns"]
    with pytest.raises(HTTPException):
        await api.ask(22, body.model_copy(update={"id": uuid4()}), USER)
