import logging
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse

from soundbot.core.state import state
from soundbot.services.clips import ClipError, ensure_clip
from soundbot.services.sounds import sound_service
from soundbot.web.dependencies import no_cache, require_api_key
from soundbot.web.models import GroupResponse, SoundResponse, SoundsResponse
from soundbot.web.name_breaks import name_breaks

logger = logging.getLogger(__name__)
router = APIRouter()


@router.get(
    "/api/sounds", dependencies=[Depends(no_cache)], response_model=SoundsResponse
)
async def get_sounds():
    """Get all sounds with full metadata."""
    sounds: list[SoundResponse] = []

    for name, sound in state.sounds.items():
        audio_path = f"{sound.directory}/{sound.files.trimmed_audio}"

        sounds.append(
            SoundResponse(
                name=name,
                name_breaks=name_breaks(name),
                audio_path=audio_path,
                source_url=sound.source_url,
                source_title=sound.source_title,
                source_duration=sound.source_duration,
                duration=sound.duration,
                trim_start=sound.timestamps.start,
                trim_end=sound.timestamps.end,
                volume_adjust=sound.volume_adjust,
                has_video=sound.files.trimmed_video is not None,
                aliases=sound.aliases,
                created=sound.created,
                modified=sound.modified,
                discord_plays=sound.discord.plays,
                twitch_plays=sound.twitch.plays,
                web_plays=sound.web.plays,
                discord_clips=sound.discord_clips.plays,
            )
        )

    groups = [
        GroupResponse(
            name=name,
            name_breaks=name_breaks(name),
            members=group.members,
            created=group.created,
            random_mode=group.random_mode,
            discord_plays=group.discord.plays,
            twitch_plays=group.twitch.plays,
            web_plays=group.web.plays,
        )
        for name, group in state.groups.items()
    ]

    return SoundsResponse(sounds=sounds, groups=groups, total=len(sounds))




@router.get("/api/sounds/{sound_name:path}/audio")
async def get_sound_audio(sound_name: str):
    """Get the audio file for a sound."""
    audio_path = sound_service.get_audio_path(sound_name)
    if not audio_path or not audio_path.exists():
        raise HTTPException(status_code=404, detail="Audio not found")

    return FileResponse(
        audio_path,
        media_type="audio/ogg",
        filename=f"{sound_name}.ogg",
        content_disposition_type="inline",
    )


@router.get(
    "/api/sounds/{sound_name:path}/video",
    dependencies=[Depends(require_api_key)],
)
async def get_sound_video(sound_name: str) -> FileResponse:
    """Serve the browser-compatible MP4 clip for a stream integration."""
    sound = sound_service.get_sound(sound_name)
    if not sound:
        raise HTTPException(status_code=404, detail="Sound not found")

    try:
        result = await ensure_clip(sound, sound_service.sounds_dir)
    except ClipError:
        raise HTTPException(status_code=500, detail="Clip generation failed") from None
    if result is None:
        raise HTTPException(status_code=404, detail="Sound has no video")

    return FileResponse(
        result.path,
        media_type="video/mp4",
        headers={"Cache-Control": "private, no-store"},
    )


@router.post("/api/sounds/{sound_name:path}/play")
async def record_web_play(sound_name: str):
    """Record a web UI play for a sound."""
    sound = sound_service.get_sound(sound_name)
    if not sound:
        raise HTTPException(status_code=404, detail="Sound not found")

    sound.web.plays += 1
    sound.web.last_played = datetime.now()
    state.save()

    return {"ok": True}


@router.post("/api/groups/{group_name}/play")
async def record_group_web_play(group_name: str):
    """Record a web UI play for a group."""
    group_lower = group_name.lower()
    group = state.groups.get(group_lower)
    if not group:
        raise HTTPException(status_code=404, detail="Group not found")

    group.web.plays += 1
    group.web.last_played = datetime.now()
    state.save()

    return {"ok": True}


@router.post(
    "/api/sounds/{sound_name:path}/stream-play",
    dependencies=[Depends(require_api_key)],
)
async def record_stream_play(sound_name: str):
    """Record a stream play for a sound. Requires API key."""
    sound = sound_service.get_sound(sound_name)
    if not sound:
        raise HTTPException(status_code=404, detail="Sound not found")

    sound.twitch.plays += 1
    sound.twitch.last_played = datetime.now()
    state.save()

    return {"ok": True}

@router.get("/api/sounds/{sound_name:path}", dependencies=[Depends(no_cache)])
async def get_sound_info(sound_name: str):
    """Get information about a specific sound."""
    sound = sound_service.get_sound(sound_name)
    if not sound:
        raise HTTPException(status_code=404, detail="Sound not found")

    return {
        "name": sound_name,
        "sound": sound.model_dump(),
    }


@router.get("/api/search", dependencies=[Depends(no_cache)])
async def search_sounds(q: Optional[str] = None):
    """Search sounds by name."""
    if not q:
        return {"results": list(state.sounds.keys())}

    results = sound_service.search_sounds(q)
    return {"results": [name for name, _ in results]}
