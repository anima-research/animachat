# AnimaChat (Arc)

AnimaChat (formerly Arc / `deprecated-claude-app`) is a full-featured branching chat application built by Anima Research for long-running conversations across Anthropic, AWS Bedrock, OpenRouter, and OpenAI-compatible models—including deprecated Claude models and multi-participant group chats.

## Features

- **Conversation Branching & Tree Navigation**: Edit messages, regenerate responses, split messages, and navigate full conversation trees without losing prior branches.
- **Stepped Rolling Context & Prompt Caching**: Context-window management designed to preserve prefix cache hits across long conversations.
- **Multi-Provider Model Routing**: Supports Anthropic (direct API and optional Claude Code tokens), AWS Bedrock, OpenRouter, and OpenAI-compatible endpoints, with per-user or profile-based API key management.
- **Import, Export & Sharing**: Import conversations (including forks) from `claude.ai`, export full JSON conversation trees, and create read-only share links for either a single branch or the full tree.
- **In-Conversation Search & Bookmarks**: Search across all branches of a conversation with highlighted snippets and jump directly to matching nodes.
- **Real-Time Streaming**: WebSocket-backed streaming with virtualized/windowed rendering for very long conversations.

## Repository Structure

```text
animachat/
├── deprecated-claude-app/
│   ├── backend/          # Node.js / Express / WebSocket TypeScript server
│   ├── frontend/         # Vue 3 + Vuetify + Vite TypeScript client
│   └── shared/           # Shared domain types and utilities (@deprecated-claude/shared)
├── frontend/             # Legacy top-level frontend assets
└── README.md
```

For detailed backend/frontend deployment notes, API endpoints, and capability grants, see [deprecated-claude-app/README.md](deprecated-claude-app/README.md).

## Quickstart

### Prerequisites

- Node.js 18+ and `npm`
- At least one configured model provider (`ANTHROPIC_API_KEY`, AWS Bedrock credentials, `OPENROUTER_API_KEY`, or `OPENAI_API_KEY`)

### Install & Run Locally

```bash
cd deprecated-claude-app
npm install

# Configure backend environment
cp backend/.env.example backend/.env
# Set JWT_SECRET and your provider credentials in backend/.env

# Start backend (http://localhost:3010) and frontend (http://localhost:5173)
npm run dev
```

### Build & Test

```bash
cd deprecated-claude-app
npm run build

# Run frontend unit tests (from deprecated-claude-app/frontend)
npm test
```

## License

See [LICENSE](LICENSE).
