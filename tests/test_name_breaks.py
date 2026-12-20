import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from soundbot.core.state import state
from soundbot.models.sounds import SoundGroupData
from soundbot.web.name_breaks import name_breaks
from soundbot.web.routes.sounds import router
from tests.conftest import make_sound


@pytest.mark.parametrize("expected", [
    "this|is|a|really|long|name|wtfa",
    "theyll|read|the|bookto",
    "film|club|for|a|cinephile",
    "cinephile|at|work",
    "cant|wait|forit",
    "you|really|should",
    "stories|about|animals01",
    "library|friday|20240101",
    "listen01|Now|1234|Again",
    "XML|Parser-|hello_|world! |again",
    "they'll |walk",
    "cats01",
    "qtxyz",
    "😀soundboard-name",
    "a\u0301reallylongname",
])
def test_breaks(expected: str) -> None:
    name = expected.replace("|", "")
    cuts = (0, *name_breaks(name), len(name))
    assert "|".join(name[a:b] for a, b in zip(cuts, cuts[1:])) == expected


@pytest.mark.parametrize("token", ["theyll", "dont", "didnt", "cant", "wont", "youre", "wtf", "wtfa"])
def test_protected_tokens(token: str) -> None:
    name = token + "stopwalking"
    assert name_breaks(name)[0] == len(token)


@pytest.mark.parametrize("length", [100, 398])
def test_long_compounds_have_ordered_interior_breaks(length: int) -> None:
    name = ("smalllibrary" * 34)[:length]
    offsets = name_breaks(name)
    assert offsets == tuple(sorted(set(offsets)))
    assert 3 <= offsets[0] < length // 2 < offsets[-1] <= length - 3


def test_snapshot_reuses_hints_without_changing_names_or_state() -> None:
    sound = 'hello-<img src="x">'
    group = "libraryfriday20240101"
    state.sounds[sound] = make_sound()
    state.groups[group] = SoundGroupData(members=[sound])
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    snapshot = client.get("/api/sounds").json()
    assert snapshot["sounds"][0]["name"] == sound
    assert snapshot["sounds"][0]["name_breaks"][0] == sound.index("img")
    assert snapshot["groups"][0]["name_breaks"][-1] == group.index("2024")
    hits = name_breaks.cache_info().hits
    assert client.get("/api/sounds").json() == snapshot
    assert name_breaks.cache_info().hits == hits + 2
    assert "name_breaks" not in state.sounds[sound].model_dump()
    assert "name_breaks" not in state.groups[group].model_dump()
