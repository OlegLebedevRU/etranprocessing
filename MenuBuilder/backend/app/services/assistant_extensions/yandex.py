"""Only the provider transport depends on the cloud SDK."""

from typing import Any

from etranprocessing_db.assistant import AssistantTurn
from yandex_ai_studio_sdk import AsyncAIStudio

from app.config import settings


def configured(org: int) -> bool:
    return bool(
        settings.ai_assistant_enabled
        and settings.yandex_ai_api_key
        and settings.yandex_ai_folder_id
        and settings.yandex_ai_model
        and (not settings.ai_organizations or org in settings.ai_organizations)
    )


async def generate(turn: AssistantTurn, messages: list[dict], tools: dict) -> Any:
    sdk = AsyncAIStudio(
        folder_id=settings.yandex_ai_folder_id,
        auth=settings.yandex_ai_api_key,
        enable_server_data_logging=False,
    )
    model = sdk.chat.completions(turn.model).configure(
        max_tokens=settings.ai_max_output_tokens, temperature=0.1
    )
    if tools:
        functions = [
            sdk.tools.function(
                schema.model_json_schema(), name=name, description=description
            )
            for name, (schema, description) in tools.items()
        ]
        model = model.configure(tools=functions, parallel_tool_calls=False)
    attempt: dict = {"input": None, "output": None}
    turn.usage = [*turn.usage, attempt]
    response = await model.run(messages, timeout=24)
    if response.usage:
        attempt.update(
            input=response.usage.prompt_tokens, output=response.usage.completion_tokens
        )
    return response[0]
