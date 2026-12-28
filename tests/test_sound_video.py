from collections.abc import Iterator
from pathlib import Path
from unittest.mock import AsyncMock
from urllib.parse import quote

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from soundbot.core.settings import settings
from soundbot.core.state import state
from soundbot.services.clips import ClipError, ClipResult
from soundbot.web.routes import sounds
from tests.conftest import make_sound

AUTH = {"Authorization": "Bearer stream-key"}


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    monkeypatch.setattr(settings, "api_key", "stream-key")
    monkeypatch.setattr(settings, "session_secret", None)
    monkeypatch.setattr(settings, "sounds_folder", str(tmp_path))
    app = FastAPI()
    app.include_router(sounds.router)
    with TestClient(app) as test_client:
        yield test_client


def test_video_serves_only_clip_by_encoded_name_and_alias(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    name = "café/100% + #1?"
    sound = make_sound(aliases=["alt/name"])
    sound.files.trimmed_video = "trimmed.mp4"
    state.sounds[name] = sound
    folder = tmp_path / sound.directory
    folder.mkdir()
    _ = (folder / sound.files.original).write_bytes(b"original")
    _ = (folder / sound.files.trimmed_video).write_bytes(b"raw video")
    clip = folder / "snd_clip.mp4"
    data = b"transcoded clip"
    _ = clip.write_bytes(data)
    ensure = AsyncMock(return_value=ClipResult(path=clip))
    monkeypatch.setattr(sounds, "ensure_clip", ensure)

    response = client.get(f"/api/sounds/{quote(name, safe='')}/video", headers=AUTH)

    assert response.status_code == 200
    assert response.headers["content-type"] == "video/mp4"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.content == data
    ensure.assert_awaited_once_with(sound, tmp_path)

    partial = client.get(
        "/api/sounds/ALT%2Fname/video", headers={**AUTH, "Range": "bytes=2-6"}
    )
    assert partial.status_code == 206
    assert partial.headers["content-range"] == f"bytes 2-6/{len(data)}"
    assert partial.headers["cache-control"] == "private, no-store"
    assert partial.content == data[2:7]


def test_video_requires_bearer_header(client: TestClient) -> None:
    response = client.get("/api/sounds/missing/video")
    assert response.status_code in (401, 403)


def test_video_rejects_session_secret_as_api_key(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "session_secret", "session-key")
    response = client.get(
        "/api/sounds/missing/video", headers={"Authorization": "Bearer session-key"}
    )
    assert response.status_code == 401


@pytest.mark.parametrize("key", [None, ""])
def test_video_requires_configured_key(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, key: str | None
) -> None:
    monkeypatch.setattr(settings, "api_key", key)
    response = client.get("/api/sounds/missing/video", headers=AUTH)
    assert response.status_code == 503


def test_video_does_not_guess_partial_names(client: TestClient) -> None:
    state.sounds["airhorn"] = make_sound()
    response = client.get("/api/sounds/air/video", headers=AUTH)
    assert response.status_code == 404
    assert response.json() == {"detail": "Sound not found"}


def test_video_without_clip_returns_not_found(client: TestClient) -> None:
    state.sounds["selected"] = make_sound()
    response = client.get("/api/sounds/selected/video", headers=AUTH)
    assert response.status_code == 404
    assert response.json() == {"detail": "Sound has no video"}


def test_video_hides_clip_error_details(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    state.sounds["selected"] = make_sound()
    ensure = AsyncMock(side_effect=ClipError("failed reading /private/source.mkv"))
    monkeypatch.setattr(sounds, "ensure_clip", ensure)
    response = client.get("/api/sounds/selected/video", headers=AUTH)
    assert response.status_code == 500
    assert response.json() == {"detail": "Clip generation failed"}
