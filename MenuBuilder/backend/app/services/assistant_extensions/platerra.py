"""PlaterraTerminal: portal facts, reports and operator-approved actions."""

import json
import re
from datetime import date, datetime, timedelta
from typing import Any, Literal

from etranprocessing_db.assistant import AssistantTurn
from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Group,
    License,
    MenuVariant,
    Org,
    Payment,
    Service,
    Terminal,
    TerminalMenuBinding,
)
from app.routers import reports
from app.utils.timezone import get_date_range_bounds_utc, get_timezone_name, resolve_tz

from .base import Arguments, Extension, classic_allowed, device


class Period(Arguments):
    start: date
    end: date


class Payments(Period):
    group: Literal["state", "day", "service"] = "state"


class Menu(Arguments):
    source_device: int = Field(default=0, ge=0, le=2147483647, strict=True)


FUNCTIONS: dict[str, tuple[type[Arguments], str]] = {
    "expiry": (
        Arguments,
        "Сроки лицензии и сертификата выбранного устройства по данным портала.",
    ),
    "config": (Arguments, "Предложить просмотр custom PlaterraTerminal оператору."),
    "payments": (
        Payments,
        "Платежи по статусам, дням или кодам услуг. Даты YYYY-MM-DD включительно, до 31 дня.",
    ),
    "inkass": (
        Period,
        "Последние инкассации. Даты YYYY-MM-DD включительно, до 31 дня.",
    ),
    "balance": (
        Period,
        "Отчет баланса терминала по дням. Даты YYYY-MM-DD включительно, до 31 дня.",
    ),
    "menu": (
        Menu,
        "Сводка и сравнение меню. source_device=0 для текущего, иначе номер второго терминала.",
    ),
    "clone": (
        Menu,
        "Предложить копию варианта меню. Для текущего source_device=0, иначе явный номер источника.",
    ),
}


async def menu_info(
    db: AsyncSession, org: int, number: int, lock: bool = False
) -> dict:
    src = await device(db, org, number)
    query = (
        select(MenuVariant, TerminalMenuBinding)
        .join(
            TerminalMenuBinding, TerminalMenuBinding.menu_variant_id == MenuVariant.id
        )
        .where(MenuVariant.org_id == org, TerminalMenuBinding.device_id == number)
    )
    row = (await db.execute(query.with_for_update() if lock else query)).first()
    if not row:
        raise HTTPException(409, "У терминала нет назначенного меню")
    variant, binding = row
    return {
        "device": number,
        "terminal": src.id,
        "variant": variant.id,
        "version": variant.version,
        "loaded": binding.loaded_version,
        "name": variant.name,
        "groups": await db.scalar(
            select(func.count())
            .select_from(Group)
            .where(Group.menu_variant_id == variant.id)
        ),
        "services": await db.scalar(
            select(func.count())
            .select_from(Service)
            .where(Service.menu_variant_id == variant.id)
        ),
    }


async def report(
    db: AsyncSession, user: dict, org: Org, term: Terminal, name: str, args: Period
) -> dict:
    tz = resolve_tz(org.timezone)
    if (
        not 0 <= (args.end - args.start).days < 31
        or args.end > datetime.now(tz).date()
        or args.start.year < 2000
    ):
        return {"error": "Выберите до 31 дня включительно, без будущих дат"}
    dates = {"date_from": args.start.isoformat(), "date_to": args.end.isoformat()}
    number = str(term.device_id)
    if name == "inkass":
        r = await reports.get_inkass_report(
            user=user,
            date_from=dates["date_from"],
            date_to=dates["date_to"],
            device_ids=number,
            org_id=org.org_id,
            page=1,
            size=10,
        )
        return {
            **dates,
            "count": r["total"],
            "last_10": [
                {"date": i["inkass_datetime"], "rubles": i["total_sum"]}
                for i in r["items"]
                if i["sn"] == term.sn
            ],
        }
    if name == "balance":
        r = await reports.get_balance_by_terminal(
            user=user,
            date_from=dates["date_from"],
            date_to=dates["date_to"],
            device_ids=number,
            org_id=org.org_id,
        )
        return {
            **dates,
            "days_minor": [
                i["days"] for i in r["items"] if str(i["device_id"]) == number
            ],
        }
    assert isinstance(args, Payments)
    start, stop = get_date_range_bounds_utc(dates["date_from"], dates["date_to"], tz)
    assert start and stop
    group: Any = Payment.paym_state
    if args.group == "service":
        group = Payment.paym_tsp_code
    elif args.group == "day":
        group = func.date(func.timezone(get_timezone_name(tz), Payment.paym_datetime))
    query = select(group, func.count(), func.sum(Payment.paym_amount)).where(
        Payment.terminal_id == term.id,
        Payment.org_id == org.org_id,
        Payment.paym_datetime >= start,
        Payment.paym_datetime < stop,
    )
    if args.group != "state":
        query = query.where(Payment.paym_state == 2)
    order = func.sum(Payment.paym_amount).desc() if args.group == "service" else group
    rows = (await db.execute(query.group_by(group).order_by(order).limit(32))).all()
    return {
        **dates,
        "group": args.group,
        "paid_only": args.group != "state",
        "top_31": len(rows) > 31,
        "rows": [
            [
                reports.PAYM_STATE_LABELS.get(key, str(key))
                if args.group == "state"
                else str(key),
                count,
                int(amount),
            ]
            for key, count, amount in rows[:31]
        ],
        "columns": "группа, количество, сумма в копейках",
    }


def money(kopecks: int) -> str:
    whole, fraction = divmod(abs(kopecks), 100)
    sign = "-" if kopecks < 0 else ""
    units = f"{whole:,}".replace(",", " ")
    return f"{sign}{units},{fraction:02d} ₽"


def report_text(name: str, data: dict, *, summary: bool) -> str:
    """Derive every displayed amount from the report, never from generated text."""
    if "error" in data:
        return data["error"]
    period = f"{data['date_from']} — {data['date_to']}"
    if name == "inkass":
        rows = data["last_10"]
        lines = [f"Инкассации · {period} · записей в отчёте: {data['count']}"]
        if data["count"] and not rows:
            lines.append(
                "Для текущего серийного номера нет совпадений среди последних 10 записей."
            )
        for item in rows[:1] if summary else rows:
            # TechGate sends whole rubles, unlike payments and balance.
            lines.append(f"{item['date']} · {money(item['rubles'] * 100)}")
        return "\n".join(lines)
    if name == "balance":
        title = "Баланс"
        values = [
            (day, row["count"], row["amount"])
            for days in data["days_minor"]
            for day, row in sorted(days.items())
        ]
    else:
        title = (
            "Платежи по статусам" if data["group"] == "state" else "Оплаченные платежи"
        )
        values = data["rows"]
    lines = [f"{title} · {period}"]
    if not values:
        return lines[0] + "\nНет записей за этот период."
    by_state = name == "payments" and data["group"] == "state"
    if not summary or by_state:
        for label, count, amount in values:
            lines.append(f"{label} · операций: {count} · {money(amount)}")
    if data.get("top_31"):
        lines.append(
            "Показана 31 услуга с наибольшими суммами. Итог по всем услугам недоступен."
        )
    elif not by_state:
        count = sum(row[1] for row in values)
        amount = sum(row[2] for row in values)
        lines.append(f"Итого · операций: {count} · {money(amount)}")
    return "\n".join(lines)


def report_requests(prompt: str) -> set[str]:
    """A previous answer is never evidence for a new report request."""
    patterns = {
        "inkass": r"\bинкассац",
        "payments": r"\b(?:плат[её]ж|оплат[аыу])",
        "balance": r"\bбаланс",
    }
    return {
        name
        for name, pattern in patterns.items()
        if re.search(pattern, prompt, re.IGNORECASE)
    }


def report_fallback(prompt: str, requested: set[str]) -> tuple[str, dict] | None:
    # Only use a complete unambiguous ISO range. Never guess a missing boundary.
    matches = re.findall(r"\b\d{4}-\d{2}-\d{2}\b", prompt)
    if (
        len(requested) != 1
        or len(matches) != 2
        or not re.search(
            r"\b\d{4}-\d{2}-\d{2}\s+(?:по|до|—|-)\s+\d{4}-\d{2}-\d{2}\b",
            prompt,
            re.IGNORECASE,
        )
    ):
        return None
    try:
        start, end = map(date.fromisoformat, matches)
    except ValueError:
        return None
    name = next(iter(requested))
    args = {"start": start.isoformat(), "end": end.isoformat()}
    if name == "payments":
        if re.search(r"по (дням|датам)", prompt, re.IGNORECASE):
            args["group"] = "day"
        elif re.search(r"по (услугам|сервисам)", prompt, re.IGNORECASE):
            args["group"] = "service"
    return name, args


class PlaterraTerminal(Extension):
    id = "platerra_terminal"
    version = 1
    title = "PlaterraTerminal"
    description = "Платежи, инкассации, баланс, лицензия, меню и просмотр custom"
    examples = (
        "Когда истекают лицензия и сертификат?",
        "Покажи платежи по дням за последние 7 дней",
        "Когда была последняя инкассация за месяц?",
        "Создай копию текущего меню",
        "Сравни меню с терминалом №",
    )
    functions = FUNCTIONS
    repeatable = frozenset({"payments", "balance", "inkass"})
    instructions = """Расширение PlaterraTerminal. Его выбор не доказывает установку ПО.
Для фактов о терминале вызывай функцию. Подтверждение требуется только для создания копии.
Другой терминал допускается только как явно указанный источник меню.
Для периода по умолчанию возьми сегодня. Для сравнения верни необходимые вызовы сразу.
Для каждого нового запроса отчёта обязательно вызови функцию, даже если раньше уже обсуждались суммы.
Не считай отсутствие сведений в истории отсутствием операций. Нулевая сумма тоже является записью."""

    def denial(self, user: dict, org: Org) -> str | None:
        return None if classic_allowed(user, org) else "Требуется доступ Classic"

    def matches(self, question: str) -> bool:
        return bool(
            report_requests(question)
            or re.search(
                r"\b(?:лицензи|custom\b|меню\b(?!\s+[«\"]?пуск)|platerra|инкассац)",
                question,
                re.IGNORECASE,
            )
        )

    def history_answer(self, turn: AssistantTurn) -> str:
        reports = [
            {a["kind"]: a["period"]}
            for a in turn.actions
            if a.get("kind") in self.repeatable
        ]
        if reports:
            return "Параметры отчёта, результаты нужно запросить заново: " + json.dumps(
                reports, ensure_ascii=False
            )
        return turn.answer

    def local_call(
        self, question: str, today: date, previous: AssistantTurn | None
    ) -> tuple[str, dict] | str | None:
        # Only unambiguous single-report questions. No write can originate here.
        prompt = " ".join(question.casefold().split()).rstrip("?.!")
        match = re.fullmatch(
            r"(?:(?:покажи )?(платежи|баланс|инкассации)(?: по (дням|услугам|статусам))? |а )?"
            r"за (вчера|сегодня|прошлую неделю|последние 7 дней)(?: по (дням|услугам|статусам))?",
            prompt,
        )
        if not match:
            return None
        report_name, first_group, period, last_group = match.groups()
        if first_group and last_group:
            return "Укажите одну группировку для отчёта."
        group = first_group or last_group
        args: dict = {}
        if report_name:
            name = {"платежи": "payments", "баланс": "balance", "инкассации": "inkass"}[
                report_name
            ]
        else:
            periods = (
                [a for a in previous.actions if a["kind"] in self.repeatable]
                if previous
                else []
            )
            if not periods:
                return None
            if len(periods) > 1:
                return "Уточните, какой отчёт повторить."
            name = periods[0]["kind"]
            args.update(periods[0]["period"])
        if group:
            if name != "payments":
                return "Группировка по услугам и статусам доступна для платежей."
            args["group"] = {"дням": "day", "услугам": "service", "статусам": "state"}[
                group
            ]
        end = start = today
        if period == "вчера":
            end = start = today - timedelta(days=1)
        elif period == "прошлую неделю":
            start = today - timedelta(days=today.weekday() + 7)
            end = start + timedelta(days=6)
        elif period == "последние 7 дней":
            start = today - timedelta(days=6)
        return name, {**args, "start": start.isoformat(), "end": end.isoformat()}

    def prepare(self, turn: AssistantTurn, calls: list[tuple[str, dict]]) -> str | None:
        requested = report_requests(turn.prompt)
        prompt = turn.prompt.casefold()
        if requested and not calls:
            fallback = report_fallback(turn.prompt, requested)
            if fallback:
                calls.append(fallback)
        if not requested.issubset({name for name, _ in calls}):
            return "Отчёт не получен. Укажите вид отчёта и период с ГГГГ-ММ-ДД по ГГГГ-ММ-ДД (до 31 дня)."
        if not calls:
            if "конфиг" in prompt or "custom" in prompt:
                calls.append(("config", {}))
            elif "меню" in prompt and not set(re.findall(r"\d+", prompt)) - {
                str(turn.device_id)
            }:
                # Never infer a write or an unnamed source device.
                calls.append(("menu", {}))

        return None

    async def execute(
        self,
        db: AsyncSession,
        user: dict,
        org: Org,
        term: Terminal,
        turn: AssistantTurn,
        name: str,
        args: Arguments,
    ) -> tuple[dict, dict]:
        action: dict = {"kind": name}
        if name == "expiry":
            end = await db.scalar(
                select(License.expires_at).where(
                    License.terminal_id == term.id, License.org_id == turn.org_id
                )
            )

            facts = {
                "license": end.isoformat() if end else None,
                "certificate": term.cert_not_valid_after.isoformat()
                if term.cert_not_valid_after
                else None,
            }
            return facts, {**action, **facts}
        if name == "config":
            return {
                "status": "Для проверки требуется нажатие кнопки в чате. Данных ещё нет."
            }, action
        if isinstance(args, Menu):
            if args.source_device not in (0, turn.device_id) and str(
                args.source_device
            ) not in re.findall(r"\d+", turn.prompt):
                raise HTTPException(
                    422, "Явно укажите номер терминала-источника в вопросе"
                )
            source = await menu_info(
                db, turn.org_id, args.source_device or turn.device_id
            )
            facts = {k: v for k, v in source.items() if k not in ("name", "terminal")}
            if name == "clone":
                action["previous_variant"] = await db.scalar(
                    select(TerminalMenuBinding.menu_variant_id).where(
                        TerminalMenuBinding.device_id == turn.device_id
                    )
                )
                return {
                    **facts,
                    "status": "Предложена копия, ожидается подтверждение. Меню не изменено.",
                }, {**action, **source}
            if source["device"] != turn.device_id:
                target = await menu_info(db, turn.org_id, turn.device_id)
                facts["current"] = {
                    k: v for k, v in target.items() if k not in ("name", "terminal")
                }
            return facts, {**action, **source}
        if isinstance(args, Period):
            result = await report(db, user, org, term, name, args)
            return result, {**action, "period": args.model_dump(mode="json")}
        raise ValueError("Unsupported tool")

    def render(self, question: str, results: list[dict]) -> str | None:
        formatted = [
            report_text(
                result["name"],
                result["data"],
                summary=bool(
                    re.search(
                        r"только итог|последн\w* инкассац", question, re.IGNORECASE
                    )
                ),
            )
            for result in results
            if result["name"] in ("balance", "payments", "inkass")
        ]
        if formatted:
            return "\n\n".join(formatted)
        if len(results) == 1 and results[0]["name"] == "config":
            return "Нажмите «Просмотр конфигурации», выберите каталог на диске C или D и нажмите «Показать файлы». Содержимое открывается только в браузере."

        return None
