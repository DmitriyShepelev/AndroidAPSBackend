# AndroidAPS Backend

AI-powered backend server for [AndroidAPS](https://androidaps.readthedocs.io/) that provides intelligent insulin dosing recommendations by querying diabetes data from a MongoDB (Nightscout) database via the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/).

## Overview

This Express.js server acts as a bridge between an AndroidAPS mobile client and an LLM (Azure OpenAI). It connects to a MongoDB MCP server to access CGM readings, treatments, device status, Samsung Health data, and meal logs, then uses an LLM with domain-specific prompts to generate personalized insulin dose suggestions.

### Key Features

- **Meal Dose Recommendations** — calculates insulin doses using both historical matching and formula-based methods, with activity-level adjustments
- **Correction Dose Recommendations** — computes correction boluses based on current glucose, target range, ISF, and IOB
- **General Natural Language Queries** — ask free-form questions about your diabetes data (e.g., "What was my average glucose yesterday?")
- **Conversational Sessions** — maintains multi-turn conversation context with automatic expiration
- **Dynamic LLM Model Selection** — lists available Azure OpenAI deployments and allows per-request model switching
- **MCP Integration** — connects to MongoDB through MCP with automatic reconnection and retry logic
- **Samsung Health Integration** — incorporates exercise, steps, heart rate, sleep, and other health data
- **Nutrition / MealLogger Integration** — supports detailed meal logging with macro breakdowns and barcode scanning

## Architecture

```
┌──────────────┐       ┌───────────────────┐       ┌──────────────┐       ┌──────────┐
│  AndroidAPS  │──────▶│  This Backend     │──────▶│  MongoDB MCP │──────▶│ MongoDB  │
│  Mobile App  │◀──────│  (Express + LLM)  │◀──────│  Server      │◀──────│(Nightscout)│
└──────────────┘       └───────────────────┘       └──────────────┘       └──────────┘
                              │
                              ▼
                       ┌──────────────┐
                       │  Azure OpenAI│
                       │  (GPT models)│
                       └──────────────┘
```

## Prerequisites

- **Node.js** ≥ 22.0.0
- **MongoDB MCP Server** — a running MCP server that exposes MongoDB `find`, `count`, `aggregate`, and `connect` tools
- **Azure OpenAI** — an Azure OpenAI resource with at least one deployed model
- **Azure Identity** — credentials configured (Managed Identity in Azure, or `az login` locally)

## Getting Started

### 1. Clone the repository

```bash
git clone <repository-url>
cd AndroidAPSBackend
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a `.env` file in the project root:

```env
# Server
PORT=3000

# MCP (MongoDB) Connection
MCP_ENDPOINT=http://localhost:8080/mcp
MCP_RECONNECT_DELAY_MS=15000

# Azure OpenAI
LLM_API_ENDPOINT=https://<your-resource>.openai.azure.com
LLM_API_VERSION=2024-02-15-preview
LLM_DEPLOYMENTS_ENDPOINT=https://management.azure.com/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<account>/deployments?api-version=2023-05-01
```

### 4. Run the server

```bash
# Production
npm start

# Development (with auto-reload)
npm run dev
```

The server will start on the configured `PORT` and automatically attempt to connect to the MCP server with retry logic (5 attempts with exponential backoff).

## Docker

### Build

```bash
docker build -t androidaps-backend .
```

### Run

```bash
docker run -p 3000:3000 \
  -e PORT=3000 \
  -e MCP_ENDPOINT=http://mcp-server:8080/mcp \
  -e LLM_API_ENDPOINT=https://<your-resource>.openai.azure.com \
  -e LLM_API_VERSION=2024-02-15-preview \
  -e LLM_DEPLOYMENTS_ENDPOINT=https://management.azure.com/... \
  androidaps-backend
```

The Dockerfile uses a multi-stage build with `node:22-alpine` and runs as a non-root user for security.

## API Reference

### Health Check

```
GET /health
```

Returns server status, MCP connection state, and session statistics.

### Query

```
POST /query
```

Send a natural language question about your diabetes data. The LLM will use MCP tools to query MongoDB and formulate a response.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `query` | string | ✅ | Natural language question |
| `sessionId` | string | | Existing session ID for conversation continuity |
| `llmModel` | string | | Azure OpenAI deployment name to use |

**Headers:**
- `X-User-Timezone` — (optional) user's timezone for time-aware responses

**Example:**

```bash
curl -X POST http://localhost:3000/query \
  -H "Content-Type: application/json" \
  -H "X-User-Timezone: America/New_York" \
  -d '{"query": "What was my average glucose today?"}'
```

### Meal Dose

```
POST /meal-dose
```

Get an insulin dose recommendation for a specific meal.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `meal` | object | ✅ | Meal data (nutrition info, macros, etc.) |
| `sessionId` | string | | Session ID for context |
| `llmModel` | string | | Azure OpenAI deployment name |
| `lookbackMinutes` | number | | How far back to search for similar meals (default: 60) |
| `additionalContext` | string | | Extra context for the LLM (e.g., "I'm about to exercise") |

### Correction Dose

```
POST /correction-dose
```

Get a correction dose recommendation based on current glucose.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `currentGlucose` | number | | Current glucose reading in mg/dL |
| `sessionId` | string | | Session ID for context |
| `llmModel` | string | | Azure OpenAI deployment name |

### LLM Models

```
GET /llm-models
```

Lists all available Azure OpenAI model deployments.

### Session Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/sessions` | Create a new conversation session |
| `GET` | `/sessions` | Get session statistics |
| `GET` | `/sessions/:id` | Get session details and messages |
| `GET` | `/sessions/:id/history?max=20` | Get conversation history |
| `DELETE` | `/sessions/:id` | Delete a session |

Sessions expire automatically after **10 minutes** of inactivity and store up to **50 messages** each.

## Dosing Logic

The system prompt (`system_prompt.md`) encodes comprehensive insulin dosing formulas:

### Meal Dosing

1. **Historical Matching** — finds similar past meals and their outcomes (4-hour post-meal glucose analysis), adjusting for activity differences
2. **Formula-Based** — calculates doses using net carbs, protein, and body weight:
   - **Option A (All Regular):** `Protein_Regular + Carb_Regular`
   - **Option B (Rapid + Regular):** `Carb_Rapid + Protein_Regular`
3. **Activity Adjustment** — compares 24-hour activity to 7-day average and suggests dose reduction for high-activity periods

### Correction Dosing

Uses ISF (Insulin Sensitivity Factor) scaled by body weight, with adjustments for active insulin on board (IOB) and recent activity levels.

### Basal Analysis

Analyzes fasting glucose patterns to suggest basal rate adjustments, accounting for insulin timing delays (~2 hours for rapid-acting).

## Data Sources

The server queries three MongoDB collections via MCP:

| Collection | Contents |
|------------|----------|
| `entries` | CGM sensor readings (glucose values every ~5 minutes) |
| `treatments` | Insulin boluses, temp basals, profile switches, notes |
| `devicestatus` | Pump status, loop IOB, Samsung Health data, MealLogger nutrition |

## Project Structure

```
AndroidAPSBackend/
├── server.js           # Main application — Express server, MCP client, LLM integration
├── system_prompt.md    # Domain-specific LLM system prompt with dosing formulas
├── package.json        # Dependencies and scripts
├── Dockerfile          # Multi-stage production Docker build
├── .dockerignore       # Docker build exclusions
└── .gitignore          # Git exclusions
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | ✅ | Server port (e.g., `3000`) |
| `MCP_ENDPOINT` | ✅ | URL of the MongoDB MCP server |
| `LLM_API_ENDPOINT` | ✅ | Azure OpenAI endpoint URL |
| `LLM_API_VERSION` | ✅ | Azure OpenAI API version |
| `LLM_DEPLOYMENTS_ENDPOINT` | ✅ | Azure ARM API URL for listing model deployments |
| `MCP_RECONNECT_DELAY_MS` | | MCP reconnect delay in ms (default: `15000`) |

## License

This project is part of the AndroidAPS ecosystem. Licensed under the MIT License (see LICENSE).
