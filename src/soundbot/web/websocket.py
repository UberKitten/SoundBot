"""WebSocket manager for real-time updates to web clients."""

import logging
from datetime import datetime
from typing import Literal, Optional, Set

from fastapi import WebSocket
from pydantic import BaseModel

from soundbot.web.name_breaks import name_breaks

logger = logging.getLogger(__name__)


class SoundUpdateEvent(BaseModel):
    """Event sent when a sound is updated."""

    type: str = "sound_update"
    sound_name: str
    # New modified timestamp for cache busting
    modified: datetime
    # Action that caused the update: "add", "edit", "delete"
    action: str


class GroupUpdateEvent(BaseModel):
    """Event sent when a group is updated."""

    type: str = "group_update"
    group_name: str
    name_breaks: tuple[int, ...] = ()
    members: list[str]
    # Action: "add", "edit", "delete"
    action: str
    created: Optional[datetime] = None
    random_mode: Literal["together", "separate"] = "together"
    discord_plays: int = 0
    twitch_plays: int = 0
    web_plays: int = 0


class WebSocketManager:
    """Manages WebSocket connections and broadcasts events."""

    def __init__(self):
        super().__init__()
        self._connections: Set[WebSocket] = set()

    @property
    def connection_count(self) -> int:
        """Get the number of active connections."""
        return len(self._connections)

    async def connect(self, websocket: WebSocket):
        """Accept a new WebSocket connection."""
        await websocket.accept()
        self._connections.add(websocket)
        logger.debug(f"WebSocket connected. Total connections: {self.connection_count}")

    def disconnect(self, websocket: WebSocket):
        """Remove a WebSocket connection."""
        self._connections.discard(websocket)
        logger.debug(
            f"WebSocket disconnected. Total connections: {self.connection_count}"
        )

    async def broadcast(self, message: str):
        """Broadcast a message to all connected clients."""
        if not self._connections:
            return

        # Send to all connections, removing any that fail
        disconnected: Set[WebSocket] = set()
        for websocket in self._connections:
            try:
                await websocket.send_text(message)
            except Exception:
                disconnected.add(websocket)

        # Clean up disconnected clients
        self._connections -= disconnected

    async def broadcast_sound_update(
        self, sound_name: str, modified: datetime, action: str = "edit"
    ):
        """Broadcast a sound update event to all clients."""
        event = SoundUpdateEvent(
            sound_name=sound_name,
            modified=modified,
            action=action,
        )
        await self.broadcast(event.model_dump_json())
        logger.debug(f"Broadcast sound update: {sound_name} ({action})")

    async def broadcast_group_update(
        self,
        group_name: str,
        members: list[str],
        action: str = "edit",
        created: Optional[datetime] = None,
        random_mode: Literal["together", "separate"] = "together",
        discord_plays: int = 0,
        twitch_plays: int = 0,
        web_plays: int = 0,
    ):
        """Broadcast a group update event to all clients."""
        event = GroupUpdateEvent(
            group_name=group_name,
            name_breaks=name_breaks(group_name),
            members=members,
            action=action,
            created=created,
            random_mode=random_mode,
            discord_plays=discord_plays,
            twitch_plays=twitch_plays,
            web_plays=web_plays,
        )
        await self.broadcast(event.model_dump_json())
        logger.debug(f"Broadcast group update: {group_name} ({action})")


# Global WebSocket manager instance
ws_manager = WebSocketManager()
