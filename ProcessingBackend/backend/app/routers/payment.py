"""Payment router - handles payment requests from terminals."""

import logging

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import DatabaseUnavailable, get_db, temporary_failure
from app.dependencies import get_current_terminal
from app.logging_config import payment_logger
from app.models import Terminal, TerminalGaugeState
from app.services.payment_service import PaymentService, parse_params_string

logger = logging.getLogger(__name__)

router = APIRouter()


def xml_response(content: str) -> Response:
    """Create XML response with proper encoding."""
    return Response(
        content=f"<?xml version='1.0' encoding='UTF-8'?>\n{content}",
        media_type="application/xml",
    )


def success_response(paym_id: int, paym_ext_id: str, paym_state: int = 2) -> Response:
    """Create success XML response."""
    return xml_response(
        "<Response>"
        "<Result>OK</Result>"
        f"<PaymNumb>{paym_id}</PaymNumb>"
        f"<PaymState>{paym_state}</PaymState>"
        f"<PaymExtId>{paym_ext_id}</PaymExtId>"
        "<Description>Payment accepted.</Description>"
        "</Response>"
    )


def error_response(paym_ext_id: str, description: str) -> Response:
    """Create error XML response."""
    return xml_response(
        "<Response>"
        "<Result>ERROR</Result>"
        f"<PaymExtId>{paym_ext_id}</PaymExtId>"
        f"<Description>{description}</Description>"
        "</Response>"
    )


@router.post("/etran.ashx")
@router.post("")
async def payment(
    request: Request,
    terminal: Terminal = Depends(get_current_terminal),
    db: AsyncSession = Depends(get_db),
):
    """
    Handle payment request from terminal.

    Expected parameters:
    - function: "payment", "check", "update", "addparams"
    - PaymExtId: External payment ID (format: KKKK_DDMMYY_NNNNNNNN)
    - PaymSubjTp: TSP code
    - Amount: Amount in kopeks
    - Params: Parameter string (format: "1 value1;2 value2")
    - TotalSum: Display sum (optional)
    - Signature: Signature (optional)
    - PayTypeId: Payment type (optional)
    """
    body = await request.body()
    params = _parse_request_params(request, body)

    function = params.get("function", "").lower()
    paym_ext_id = params.get("PaymExtId", "")

    logger.info(
        f"Request: function={function}, ext_id={paym_ext_id}, terminal={terminal.sn}"
    )

    # Route by function
    if function == "payment":
        request.state.payment_ext_id = paym_ext_id
        return await _handle_payment(params, terminal, db)
    elif function == "check":
        return await _handle_check(params, terminal, db)
    elif function in ("update", "addparams"):
        return await _handle_update(params, terminal, db)
    else:
        return error_response(paym_ext_id, f"Unknown function: {function}")


async def _handle_payment(
    params: dict, terminal: Terminal, db: AsyncSession
) -> Response:
    """Handle payment function."""
    paym_ext_id = params.get("PaymExtId", "")

    if not paym_ext_id:
        return error_response("", "PaymExtId is required")

    if len(paym_ext_id) > 20:
        return error_response(paym_ext_id, "PaymExtId too long (max 20 chars)")

    try:
        tsp_code = int(params.get("PaymSubjTp", "0"))
    except ValueError:
        return error_response(paym_ext_id, "Invalid PaymSubjTp")

    try:
        amount = int(params.get("Amount", "0"))
    except ValueError:
        return error_response(paym_ext_id, "Invalid Amount")

    if amount <= 0:
        return error_response(paym_ext_id, "Amount must be positive")

    try:
        pay_type_id = int(params.get("PayTypeId", "0"))
    except ValueError:
        pay_type_id = 0

    params_str = params.get("Params", "")
    parsed_params = parse_params_string(params_str)

    payment_logger.info(
        f"REQUEST: ext_id={paym_ext_id}, tsp={tsp_code}, "
        f"amount={amount}, pay_type={pay_type_id}, terminal={terminal.sn}, org={terminal.org_id}, "
        f"params_raw={params_str}"
    )

    try:
        service = PaymentService(db)
        payment = await service.create_payment(
            terminal=terminal,
            tsp_code=tsp_code,
            amount=amount,
            paym_ext_id=paym_ext_id,
            params=parsed_params,
            pay_type_id=pay_type_id,
        )

        stmt = (
            insert(TerminalGaugeState)
            .values(
                device_id=terminal.device_id,
                sn=terminal.sn,
                updated_at=payment.paym_datetime,
                last_payment_at=payment.paym_datetime,
            )
            .on_conflict_do_update(
                index_elements=["device_id"],
                set_={
                    "last_payment_at": func.greatest(
                        TerminalGaugeState.last_payment_at, payment.paym_datetime
                    )
                },
            )
        )
        await db.execute(stmt)
        await db.commit()

        payment_logger.info(f"SUCCESS: paym_id={payment.paym_id}, ext_id={paym_ext_id}")
        return success_response(payment.paym_id, paym_ext_id)

    except ValueError as e:
        payment_logger.warning(f"VALIDATION_ERROR: ext_id={paym_ext_id}, error={e}")
        return error_response(paym_ext_id, str(e))
    except Exception as e:
        if isinstance(e, DatabaseUnavailable) or temporary_failure(e):
            raise DatabaseUnavailable from e
        payment_logger.error(
            "ERROR: ext_id=%s, error=%s", paym_ext_id, type(e).__name__
        )
        return error_response(paym_ext_id, "Internal server error")


async def _handle_check(params: dict, terminal: Terminal, db: AsyncSession) -> Response:
    """Handle check function."""
    paym_ext_id = params.get("PaymExtId", "")
    tsp_code = params.get("PaymSubjTp", "")

    logger.info(f"Check: ext_id={paym_ext_id}, tsp={tsp_code}, terminal={terminal.sn}")

    return xml_response(
        "<Response>"
        "<Result>OK</Result>"
        f"<PaymExtId>{paym_ext_id}</PaymExtId>"
        "<Description>Check passed.</Description>"
        "</Response>"
    )


async def _handle_update(
    params: dict, terminal: Terminal, db: AsyncSession
) -> Response:
    """Handle update/addparams function."""
    paym_ext_id = params.get("PaymExtId", "")

    logger.info(f"Update: ext_id={paym_ext_id}, terminal={terminal.sn}")

    return xml_response(
        "<Response>"
        "<Result>OK</Result>"
        f"<PaymExtId>{paym_ext_id}</PaymExtId>"
        "<Description>Payment updated.</Description>"
        "</Response>"
    )


def _parse_request_params(request: Request, body: bytes) -> dict:
    """Extract params from query string and/or POST body."""
    from urllib.parse import unquote_to_bytes

    def decode(value: bytes, encoding: str) -> str:
        raw = unquote_to_bytes(value.replace(b"+", b" "))
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            return raw.decode("windows-1251", errors="replace")

    params = {}
    charset = request.headers.get("content-type", "").lower().split("charset=", 1)[-1]
    charset = charset.split(";", 1)[0].strip(" \"'")
    body_encoding = "windows-1251" if charset in {"windows-1251", "cp1251"} else "utf-8"
    # Split structural delimiters before decoding %26/%3D inside field values.
    # Terminals send both UTF-8 and Windows-1251, including percent-encoded bytes.
    for source, encoding in (
        (request.scope.get("query_string", b""), "utf-8"),
        (body, body_encoding),
    ):
        for field in source.split(b"&"):
            key, separator, value = field.partition(b"=")
            if separator:
                params[decode(key, encoding)] = decode(value, encoding)
    return params
