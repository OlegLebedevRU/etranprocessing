# Schema 040. AI Assistant

One row per submitted message with a client UUID for idempotency. History is
private to a tenant, portal user and terminal identity. Usage contains counts
per provider attempt. No budget reservations or entries in the payment ledger.
Downgrading removes conversation history and usage. Export before downgrade.
