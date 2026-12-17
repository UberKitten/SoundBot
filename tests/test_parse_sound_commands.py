"""Tests for PlaybackCog._parse_sound_commands and on_message resolution."""

from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

from soundbot.core.state import state
from soundbot.discord import client as client_module
from soundbot.discord.client import PlaybackCog

from .conftest import make_sound


def parse(content: str) -> list[str]:
    # _parse_sound_commands only uses self.prefixes; avoid constructing
    # the cog (which wants a bot) by calling through a stub.
    class Stub:
        prefixes = ["!", "¡", "?", "‽", "$", "~", "ඞ", "ꙮ"]

    return PlaybackCog._parse_sound_commands(Stub(), content)  # pyright: ignore[reportArgumentType]


def _make_message(content: str) -> MagicMock:
    message = MagicMock()
    message.author.bot = False
    message.author.id = 12345
    message.guild = MagicMock()
    message.guild.get_member.return_value = MagicMock()
    message.content = content
    message.channel.send = AsyncMock()
    return message


async def _run_on_message(content: str) -> tuple[list[str], list[str]]:
    """Run PlaybackCog.on_message against a mock message.

    Returns (played_sound_names, sent_channel_messages).
    """
    cog = PlaybackCog(MagicMock())
    cog.prefixes = ["!", "¡", "?", "‽", "$", "~", "ඞ", "ꙮ"]
    message = _make_message(content)

    played: list[str] = []

    async def fake_play(
        _guild: Any,
        _audio_path: Path,
        *,
        name: str,
        user: Any = None,
        duration: float | None = None,
    ) -> tuple[bool, str]:
        played.append(name)
        return (True, f"Playing {name}")

    async def fake_queue(
        _guild: Any,
        _audio_path: Path,
        name: str,
        *,
        user: Any = None,
        duration: float | None = None,
    ) -> tuple[bool, str]:
        played.append(name)
        return (True, f"Queued {name}")

    with (
        patch.object(client_module.voice_service, "play_sound", side_effect=fake_play),
        patch.object(
            client_module.voice_service, "queue_sound", side_effect=fake_queue
        ),
        patch.object(client_module, "post_clip_and_card", new_callable=AsyncMock),
    ):
        await cog.on_message(message)

    sent = [str(call.args[0]) for call in message.channel.send.await_args_list]
    return played, sent


class TestParseSoundCommands:
    def test_start_of_message(self) -> None:
        assert parse("!meowmeow") == ["meowmeow"]

    def test_mid_message(self) -> None:
        assert parse("oh !yesyes dude") == ["yesyes"]

    def test_prefix_then_prose(self) -> None:
        assert parse("!pootis dispenser here") == ["pootis"]

    def test_multiple_sounds(self) -> None:
        assert parse("!sound1 !sound2 !sound3") == ["sound1", "sound2", "sound3"]

    def test_multiple_mid_message(self) -> None:
        assert parse("play !airhorn and then !meow ok") == ["airhorn", "meow"]

    def test_lowercases(self) -> None:
        assert parse("!MeowMeow") == ["meowmeow"]

    def test_trailing_punctuation_stripped(self) -> None:
        assert parse("wow !airhorn!") == ["airhorn"]
        assert parse("nice !meow.") == ["meow"]
        assert parse("!meow?") == ["meow"]

    def test_mid_word_prefix_ignored(self) -> None:
        # "!" inside a word is not a command
        assert parse("wow!amazing") == []

    def test_bare_prefix_ignored(self) -> None:
        assert parse("!") == []
        assert parse("hello !") == []
        assert parse("what?!") == []

    def test_url_query_string_safe(self) -> None:
        # "?" is a prefix but mid-URL it's mid-word, not word-start
        assert parse("https://youtube.com/watch?v=QNwCojJ3-Q") == []

    def test_url_at_start_safe(self) -> None:
        assert parse("youtube.com/watch?v=abc check this out") == []

    def test_plain_prose_no_commands(self) -> None:
        assert parse("hello there, general kenobi") == []

    def test_exclamation_at_word_end(self) -> None:
        # "hey!" — prefix is at word END, not start; next word untouched
        assert parse("hey! dude") == []

    def test_alternate_prefixes(self) -> None:
        assert parse("~meow") == ["meow"]
        assert parse("mid ඞ sus") == []  # bare prefix, no name attached
        assert parse("mid ඞsus ok") == ["sus"]

    def test_double_prefix(self) -> None:
        # "!!name": outer prefix at word start, inner "!" is part of \S+ —
        # strip won't remove leading chars, name keeps "!name"... verify
        # the actual behavior is stable: parser returns "!name" which the
        # downstream lookup ignores as unknown.
        assert parse("!!hello") in (["!hello"], ["hello"])

    def test_dollar_prices_ignored(self) -> None:
        assert parse("$229 vs $269 for a 1TB") == []
        assert parse("Normal price is $339 vs $319") == []
        assert parse("costs $19.99, or $1,000+ maybe $5k or $2.5m or $.50") == []
        assert parse("range is $20-30.") == []

    def test_tilde_approximations_ignored(self) -> None:
        assert parse("about ~30 people, ~100 max") == []
        assert parse("takes ~30m or ~5s or ~2h or ~3d") == []
        assert parse("around ~50% faster (~2.5x) in ~10-20 tries") == []

    def test_dollar_and_tilde_real_sounds_kept(self) -> None:
        assert parse("$airhorn") == ["airhorn"]
        assert parse("play $3ds and $4bucksbaby") == ["3ds", "4bucksbaby"]
        assert parse("play ~meow and ~3ds") == ["meow", "3ds"]

    def test_bang_numeric_still_parsed_for_exact_lookup(self) -> None:
        assert parse("!420") == ["420"]
        assert parse("!319") == ["319"]

    def test_inline_code_ignored(self) -> None:
        assert parse("`!airhorn`") == []
        assert parse("run `$HOME` and `!important` please") == []
        assert parse("``!airhorn`` and ``use `!meow` here``") == []
        assert parse("`!airhorn` !meow") == ["meow"]
        assert parse("foo`bar`!meow") == []

    def test_fenced_code_block_ignored(self) -> None:
        assert parse("```\n!airhorn\n$319\n```") == []
        assert parse("```python\nprice = $319\n!airhorn\n```\n!meow") == ["meow"]

    def test_unmatched_backtick_does_not_swallow_command(self) -> None:
        assert parse("don't use ` here !meow") == ["meow"]


class TestOnMessageResolution:
    async def test_one_and_two_letter_exact_sounds_play(self) -> None:
        state.sounds["a"] = make_sound("a")
        state.sounds["hi"] = make_sound("hi")
        state.sounds["airhorn"] = make_sound("airhorn")

        played, sent = await _run_on_message("!a !hi $hi")
        assert played == ["a", "hi", "hi"]
        assert sent == []

    async def test_one_and_two_letter_exact_aliases_play(self) -> None:
        state.sounds["airhorn"] = make_sound("airhorn", aliases=["x", "yo"])

        played, sent = await _run_on_message("!x !yo")
        assert played == ["x", "yo"]
        assert sent == []

    async def test_short_unknown_tokens_do_not_partial_match_or_spam(self) -> None:
        state.sounds["airhorn"] = make_sound("airhorn")
        state.sounds["airplane"] = make_sound("airplane")

        played, sent = await _run_on_message("!a !ai $x ?i")
        assert played == []
        assert sent == []

    async def test_pure_numeric_does_not_partial_match_or_spam(self) -> None:
        state.sounds["davidlynchfriday20210319"] = make_sound("dlf20210319")
        state.sounds["davidlynchfriday20210326"] = make_sound("dlf20210326")

        played, sent = await _run_on_message(
            "Normal price is $339 vs $319 and $20 or ~20 or !319 or !20"
        )
        assert played == []
        assert sent == []

    async def test_exact_numeric_sound_plays_with_bang_but_not_dollar_price(self) -> None:
        state.sounds["420"] = make_sound("420")

        played_bang, sent_bang = await _run_on_message("!420")
        assert played_bang == ["420"]
        assert sent_bang == []

        played_price, sent_price = await _run_on_message("costs $420")
        assert played_price == []
        assert sent_price == []

    async def test_valid_partial_match_plays_and_ambiguous_reports_matches(self) -> None:
        state.sounds["airhorn"] = make_sound("airhorn")
        state.sounds["airplane"] = make_sound("airplane")
        state.sounds["4bucksbaby"] = make_sound("4bucksbaby")

        played, sent = await _run_on_message("!airh $4buck")
        assert played == ["airhorn", "4bucksbaby"]
        assert sent == []

        played_ambig, sent_ambig = await _run_on_message("!air")
        assert played_ambig == []
        assert len(sent_ambig) == 1
        assert "multiple matches" in sent_ambig[0]
        assert "airhorn" in sent_ambig[0]
        assert "airplane" in sent_ambig[0]

    async def test_code_blocks_stay_silent_while_outside_commands_play(self) -> None:
        state.sounds["airhorn"] = make_sound("airhorn")
        state.sounds["meow"] = make_sound("meow")

        played, sent = await _run_on_message(
            "```\n!airhorn\n```\n`!airhorn` !meow"
        )
        assert played == ["meow"]
        assert sent == []
