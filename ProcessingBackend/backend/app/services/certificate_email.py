"""Server-owned Subject email for terminal certificate issuance."""

from cryptography import x509
from cryptography.x509.oid import NameOID
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import L4DeskTerminal, Org

CLASSIC_EMAIL = "1.terminal@forpay.ru"
L4DESK_EMAIL = "terminal@leo4.ru"


async def certificate_email(db: AsyncSession, org_id: int, terminal_id: int) -> str:
    org = await db.get(Org, org_id)
    if org and org.site_mode == "classic":
        return CLASSIC_EMAIL
    if org and org.site_mode == "l4desk":
        return L4DESK_EMAIL
    if org is None or org.site_mode == "both":
        # Historical Classic terminals may have no org row. Mixed tenants
        # use the persisted onboarding record to distinguish their devices.
        linked = await db.scalar(
            select(L4DeskTerminal.terminal_id)
            .where(L4DeskTerminal.terminal_id == terminal_id)
            .limit(1)
        )
        return L4DESK_EMAIL if linked is not None else CLASSIC_EMAIL
    raise HTTPException(409, "tenant_product_not_classified")


def has_l4desk_email(subject: x509.Name) -> bool:
    values = subject.get_attributes_for_oid(NameOID.EMAIL_ADDRESS)
    return len(values) == 1 and values[0].value == L4DESK_EMAIL


def verify_issued_email(cert_pem: str, expected: str) -> None:
    if expected == L4DESK_EMAIL:
        leaf = x509.load_pem_x509_certificate(cert_pem.encode())
        if not has_l4desk_email(leaf.subject):
            raise HTTPException(502, "issued_certificate_email_mismatch")
