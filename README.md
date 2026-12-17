# SoundBot

A Discord soundboard bot with a web interface. Browse and search sounds on a web page, then play them in Discord voice channels or copy links to paste in chat.

## Features

- **Web Interface**: Browse, search, and preview sounds from a responsive web UI
- **Group previews**: Click a group to play a shuffled member, or click again to stop without advancing the shuffle
- **Group clips**: Group previews open the selected member's video clip synced to audio playback, with controls to hide or close the viewer
- **Discord Integration**: Play sounds in voice channels via slash commands
- **Sound Management**: Add sounds from URLs (supports any site yt-dlp can download from)

## Requirements

- Python 3.14+
- [uv](https://docs.astral.sh/uv/) (Python package manager)
- [FFmpeg](https://ffmpeg.org/) (for audio processing)
- Node.js 24+ (for building web assets)
- A Discord bot token

## Quick Start

### 1. Install dependencies

```bash
# Install Python dependencies
uv sync

# On Linux/macOS, include uvloop for better async performance
uv sync --extra unix

# Install Node.js dependencies and build web assets
npm ci
npm run build
```

### 2. Configure environment

Create a `.env` file in the project root:

```env
# Required: Discord bot token
token=your_discord_bot_token_here

# Optional: Comma-separated guild IDs for local command registration
test_guild_ids=123456789,987654321

# Optional: Override default paths
# state_file=config/state.json
# sounds_folder=mount/sounds
# static_folder=web/dist
# templates_folder=web/template
```

### 3. Create mount directories

```bash
mkdir -p mount/sounds
```

### 4. Run the bot

```bash
uv run python -m soundbot
```

The web interface will be available at `http://localhost:8080`.

## Docker

### Using Docker Compose

1. Copy `.env.example` to `.env` and configure your settings
2. Run:

```bash
docker-compose up --build
```

### Environment Variables for Docker

| Variable | Description |
|----------|-------------|
| `token` | Discord bot token (required) |
| `test_guild_ids` | Comma-separated guild IDs for command registration |
| `SOUNDBOT_PORT_8080` | Host port to map to container port 8080 |
| `DOCKERCONFDIR` | Base path for config/data volumes |
| `YTDLP_POT_PROVIDER_URL` | bgutil POT provider URL (e.g. `http://pot-provider:4416`) |
| `YTDLP_COOKIES_FILE` | Optional cookies file used for one retry after an anonymous yt-dlp failure; in Docker, bind the client-local file read-only (the example path is `/run/secrets/yt-dlp-cookies.txt`) |

## Project Structure

```
├── src/soundbot/          # Python backend
│   ├── core/              # Settings and state management
│   ├── discord/           # Discord bot client and commands
│   ├── models/            # Data models
│   ├── services/          # Business logic
│   └── web/               # FastAPI web server and routes
├── web/                   # Frontend assets
│   ├── scripts/           # TypeScript source
│   ├── styles/            # CSS
│   ├── static/            # Static assets
│   └── template/          # Jinja2 templates
├── config/                 # Runtime data (sounds, state)
├── Dockerfile
├── docker-compose.yml
└── pyproject.toml
```

## Development

### Running locally

```bash
# Install all dependencies
uv sync
npm ci

# Build web assets
npm run build

# Run the bot (serves web UI at http://localhost:8080)
uv run python -m soundbot
```

> **Note:** A file lock prevents multiple instances from running simultaneously. If using Docker, stop it first with `docker compose stop`.

### Media timing & testing

Video clips are decoded and re-encoded at cut boundaries (capped at 1280px wide) so frame timing stays accurate and synced with the muted web viewer.

Run the backend test suite with `uv run pytest` (requires `ffmpeg` and `ffprobe` on `PATH` for timeline tests).

### CLI tools

The CLI shares the same sound services and exclusive state lock as the bot. Stop the bot before running CLI commands (including `info` and `list`); `--help` does not acquire the lock.

```bash
uv run soundbot-cli --help
# Or via module entry point:
uv run python -m soundbot.cli --help
```

In Docker, stop the bot container and run one-off commands with `/app/.venv/bin/python -m soundbot.cli ...` using the same config/data mounts, then restart the bot once the command exits.

Management commands print JSON and exit nonzero on failure. Names and aliases resolve exactly. `add` and `import-file` add **full-length** sounds without overwriting existing entries:

```bash
soundbot-cli add friday20221216 'https://www.youtube.com/watch?v=VIDEO_ID'
# Import a local file (copies the source into SoundBot storage):
soundbot-cli import-file friday20221216 /input/report.mp4 \
  --source-url 'https://www.youtube.com/watch?v=VIDEO_ID' \
  --source-title 'Weather Report 12/16/22'

# Inspect and trim without re-downloading (timestamps: HH:MM:SS, MM:SS, or seconds):
soundbot-cli info friday20221216
soundbot-cli trim friday20221216 8.9 17.7
soundbot-cli list

soundbot-cli group create lynchfridays
soundbot-cli group add lynchfridays friday20221216
soundbot-cli group list lynchfridays
soundbot-cli group list
soundbot-cli group remove lynchfridays friday20221216
soundbot-cli group delete lynchfridays

# Permanently delete a sound along with its retained original and derivatives:
soundbot-cli delete friday20221216 --yes

# Maintenance commands:
soundbot-cli clip VIDEO NAME START END [--volume N] [--overwrite]
soundbot-cli regenerate-audio [--sound NAME] [--dry-run]
soundbot-cli check-sounds [--remove]
soundbot-cli backfill-durations [--state-file PATH] [--sounds-folder PATH] [--write]
```

Unlike `import-file`, `clip` references the external video path in place instead of copying it, so the source file must remain reachable where the bot runs. In Docker, bind-mount any external media directory read-only (e.g. `/path/to/media:/media:ro`).

### Watch mode for frontend development

Run these in separate terminals:

```bash
# Terminal 1: Watch and rebuild CSS/TypeScript on changes
npm run dev

# Terminal 2: Run the Python backend
uv run python -m soundbot
```

### Platform Notes

- **Windows**: Uses standard `asyncio` event loop
- **Linux/macOS**: Uses `uvloop` for improved async performance (install with `uv sync --extra unix`)

## Discord Commands

### Slash Commands (Sound Management)

| Command | Description |
|---------|-------------|
| `/add <name> <url>` | Add a new sound from URL (YouTube, etc.) with optional start/end times |
| `/delete <name>` | Delete a sound |
| `/rename <old> <new>` | Rename a sound |
| `/trim <name>` | Set new start/end timestamps |
| `/adjust <name>` | Adjust timestamps relatively (add/remove seconds) |
| `/volume <name> <level>` | Set volume (0.1-5.0, 1.0 = normal) |
| `/info <name>` | Get sound details |
| `/list [search]` | List all sounds or search |

Sound names may contain up to **500 Unicode code points**.

### Text Commands (Playback)

| Command | Description |
|---------|-------------|
| `!soundname` | Play a sound (supports partial matching) |
| `!stop` | Stop current playback |
| `!leave` | Leave voice channel |
| `!sounds [search]` | Quick list of sounds |

The bot automatically joins the best voice channel:
1. The channel you're currently in
2. A channel with users who recently used the soundbot
3. The most populated channel

## License

MIT
