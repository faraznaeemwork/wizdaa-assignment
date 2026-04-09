# Time-Off Microservice

ExampleHR Time-Off Microservice — manages the full lifecycle of time-off requests and keeps leave balances in sync with the HCM (Human Capital Management) system.

**Tech Stack:** NestJS · TypeORM · SQLite · TypeScript · Jest · Docker

---

## Architecture Overview

```
┌─────────────────────────────────────────────────┐
│              ExampleHR Clients                   │
│         (Employees, Managers, Admin)             │
└────────────────────┬────────────────────────────┘
                     │ REST
┌────────────────────▼────────────────────────────┐
│           Time-Off Microservice                  │
│  ┌──────────────────────────────────────────┐   │
│  │  BalanceController  RequestController    │   │
│  └────────────┬──────────────┬─────────────┘   │
│  ┌────────────▼──────────────▼─────────────┐   │
│  │   BalanceService        RequestService   │   │
│  │   (shadow balance +     (request        │   │
│  │    sync logic)           lifecycle)     │   │
│  └────────────┬──────────────┬─────────────┘   │
│  ┌────────────▼──────────────▼─────────────┐   │
│  │            HcmService                    │   │
│  │    (retry + circuit-break wrapper)       │   │
│  └────────────────────┬────────────────────┘   │
│  ┌─────────────────────────────────────────┐   │
│  │         SQLite (TypeORM)                 │   │
│  │  time_off_balances · time_off_requests  │   │
│  │  sync_logs                               │   │
│  └─────────────────────────────────────────┘   │
└─────────────────────────┬───────────────────────┘
                          │ HTTP (real-time + batch)
┌─────────────────────────▼───────────────────────┐
│          HCM System (Workday / SAP)              │
│          (or: Mock HCM on port 3001)             │
└─────────────────────────────────────────────────┘
```

**Key design decisions:**
- Local "shadow" balance with `pendingDays` reservation — prevents double-booking without relying on HCM for every request.
- Optimistic locking on `time_off_balances` — safe under concurrent requests.
- Defensive double-validation: local check first, then HCM real-time verify.
- Graceful degradation when HCM is unavailable (reads/creates proceed on local balance; approvals are blocked).

---

## Prerequisites

**Option A — Docker (recommended, no Node.js required):**
- Docker ≥ 24
- Docker Compose ≥ 2

**Option B — Local:**
- Node.js v23 (tested on v23.11.0)
- npm ≥ 9

---

## Running the Project

### Option A: Docker (Recommended)

Runs both the microservice and mock HCM server in containers with a single command. No Node.js installation needed.

```bash
# Start everything (builds images on first run)
docker compose up --build

# Run in background
docker compose up --build -d

# Stop
docker compose down

# Stop and delete the SQLite volume
docker compose down -v
```

Services started:
| Service | URL | Description |
|---------|-----|-------------|
| Time-Off Microservice | http://localhost:3000 | Main API |
| Mock HCM Server | http://localhost:3001 | Simulated HCM |

> The microservice waits for mock HCM to pass its health check before starting.

---

### Option B: Local Setup

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env as needed (defaults work out of the box with mock HCM)
```

### Local: Start Services

```bash
# Terminal 1 — Mock HCM server
npm run start:mock-hcm
# Runs on http://localhost:3001

# Terminal 2 — Time-Off Microservice
npm run start:dev        # development (watch mode)
npm run build && npm start  # production
# Runs on http://localhost:3000
```

---

## Quick-Start: Manual Testing Walkthrough

Once the services are running (Docker or local), run these commands in order:

```bash
# 1. Seed a balance in mock HCM
curl -X POST http://localhost:3001/admin/balances \
  -H "Content-Type: application/json" \
  -d '{"employeeId":"emp-1","locationId":"loc-nyc","leaveType":"VACATION","totalDays":15,"usedDays":0}'

# 2. Sync balance to the microservice
curl -X POST http://localhost:3000/balances/emp-1/loc-nyc/VACATION/sync

# 3. Check balance (availableDays = totalDays - usedDays - pendingDays)
curl http://localhost:3000/balances/emp-1/loc-nyc

# 4. Create a time-off request
curl -X POST http://localhost:3000/time-off-requests \
  -H "Content-Type: application/json" \
  -d '{
    "employeeId": "emp-1",
    "locationId": "loc-nyc",
    "leaveType": "VACATION",
    "startDate": "2026-07-01",
    "endDate": "2026-07-05",
    "daysRequested": 5,
    "employeeNote": "Summer vacation"
  }'

# 5. Approve it (replace <id> with the id from step 4)
curl -X PATCH http://localhost:3000/time-off-requests/<id>/approve \
  -H "Content-Type: application/json" \
  -d '{"managerNote":"Approved!"}'

# 6. Verify balance — usedDays should now be 5
curl http://localhost:3000/balances/emp-1/loc-nyc
```

### Simulate an HCM outage

```bash
# Trigger outage
curl -X POST http://localhost:3001/admin/config \
  -H "Content-Type: application/json" \
  -d '{"simulateOutage":true}'

# Creating a request still works (degraded mode, uses local balance)
# Approving a request returns 503

# Restore HCM
curl -X POST http://localhost:3001/admin/config \
  -H "Content-Type: application/json" \
  -d '{"simulateOutage":false}'
```

> **Note:** The mock HCM stores state in memory. After restarting the container, re-seed balances with step 1 above. The microservice's SQLite database persists in the `sqlite_data` Docker volume across restarts.

---

## API Reference

### Balance Endpoints

```
GET    /balances/:employeeId/:locationId            → List all leave-type balances
                                                      Query: ?leaveType=VACATION

POST   /balances/:employeeId/:locationId/:leaveType/sync
                                                   → On-demand real-time pull from HCM

POST   /balances/batch-sync                        → HCM batch webhook
       Body: { entries: [...], generatedAt, source }
```

### Time-Off Request Endpoints

```
POST   /time-off-requests                          → Create request (PENDING)
GET    /time-off-requests                          → List (filters: employeeId, locationId, status)
GET    /time-off-requests/:id                      → Get specific request
PATCH  /time-off-requests/:id/approve              → Manager approves
PATCH  /time-off-requests/:id/reject               → Manager rejects
PATCH  /time-off-requests/:id/cancel               → Employee cancels
```

### Mock HCM Admin API (development/testing only)

```
POST   /admin/balances                             → Seed a balance
POST   /admin/balances/bonus                       → Add bonus days (work anniversary)
GET    /admin/balances                             → List all balances
GET    /admin/time-off                             → List all time-off records
POST   /admin/config                               → Toggle: simulateOutage, alwaysInsufficientBalance
POST   /admin/reset                                → Reset all state
POST   /api/batch-push                             → Trigger batch push to ExampleHR webhook
```

---

## Example Requests

```bash
# Seed a balance in mock HCM
curl -X POST http://localhost:3001/admin/balances \
  -H "Content-Type: application/json" \
  -d '{"employeeId":"emp-1","locationId":"loc-nyc","leaveType":"VACATION","totalDays":15}'

# Sync to local
curl -X POST http://localhost:3000/balances/emp-1/loc-nyc/VACATION/sync

# Create a time-off request
curl -X POST http://localhost:3000/time-off-requests \
  -H "Content-Type: application/json" \
  -d '{
    "employeeId": "emp-1",
    "locationId": "loc-nyc",
    "leaveType": "VACATION",
    "startDate": "2026-07-01",
    "endDate": "2026-07-05",
    "daysRequested": 5,
    "employeeNote": "Summer vacation"
  }'

# Approve it (use the id from above response)
curl -X PATCH http://localhost:3000/time-off-requests/<id>/approve \
  -H "Content-Type: application/json" \
  -d '{"managerNote":"Approved, enjoy!"}'

# Get balance
curl http://localhost:3000/balances/emp-1/loc-nyc
```

---

## Testing

> **Important:** Stop Docker before running tests — both use port 3001.
> ```bash
> docker compose down
> ```

### Run All Tests

```bash
npm run test:all
```

### Run by Layer

```bash
# Unit tests (mocked dependencies, no I/O)
npm run test:unit

# Integration tests (real SQLite in-memory, mocked HCM)
npm run test:integration

# E2E tests (real HTTP + real mock HCM server)
# Note: E2E starts its own mock HCM — do not run Docker at the same time
npm run test:e2e
```

### Coverage Report

```bash
npm run test:coverage
# Covers unit + integration layers
# Output: coverage/
```

### Expected Results

```
Unit:        112 tests — 10 suites  PASS
Integration:  39 tests —  4 suites  PASS
E2E:          37 tests —  2 suites  PASS
─────────────────────────────────────────
Total:       188 tests — 16 suites  PASS
```

### Test Structure

```
test/
├── unit/
│   ├── balance.service.spec.ts        # BalanceService isolated unit tests
│   ├── balance.service.extra.spec.ts  # BalanceService edge cases & error paths
│   ├── request.service.spec.ts        # RequestService isolated unit tests
│   ├── request.service.extra.spec.ts  # RequestService edge cases & extra scenarios
│   ├── hcm.service.spec.ts            # HcmService retry logic & HTTP error handling
│   └── sync.service.spec.ts           # SyncService status derivation & persistence
├── integration/
│   ├── balance.integration.spec.ts    # BalanceService + real SQLite
│   ├── request.integration.spec.ts    # RequestService + real SQLite
│   ├── sync.integration.spec.ts       # SyncService + real SQLite (log persistence)
│   └── lifecycle.integration.spec.ts  # Multi-step lifecycle scenarios
├── e2e/
│   ├── time-off.e2e-spec.ts           # Full HTTP E2E against mock HCM
│   ├── balance.e2e-spec.ts            # Balance endpoints + mock HCM admin API
│   ├── setup.ts                       # Starts mock HCM before tests
│   ├── teardown.ts                    # Stops mock HCM after tests
│   └── jest-e2e.json
└── jest.config.js
```

**Total: 188 tests** (151 unit + integration, 37 E2E) — all passing.

**Test scenarios covered:**

| Scenario | Layer |
|----------|-------|
| Insufficient balance → request rejected | Unit, Integration, E2E |
| Zero or negative daysRequested → rejected | Unit |
| Balance drift detection & re-sync | Unit, Integration, E2E |
| Concurrent requests → no double-booking | Integration |
| Approve flow → balance committed | Integration, E2E |
| Reject flow → balance restored | Integration, E2E |
| Cancel PENDING → pending days released | Integration, E2E |
| Cancel APPROVED → used days restored + HCM cancel | Integration, E2E |
| HCM outage → degraded create, blocked approve | Unit, E2E |
| HCM INSUFFICIENT_BALANCE on approve → auto-reject | Unit, Integration, E2E |
| HCM retry on 5xx / network error | Unit |
| HCM no retry on 4xx (immediate domain error) | Unit |
| Batch sync → balance updated for multiple employees | Integration, E2E |
| Batch sync conflict → pending requests flagged | Integration, E2E |
| Sync log created for every sync operation | Integration |
| Multiple approve → cancel cycles restore balance fully | Integration |
| Different leave types tracked independently | Integration |
| Work anniversary bonus → new requests allowed | E2E |
| Input validation (missing fields, bad dates) | Unit, E2E |
| Status machine violations (double-approve etc.) | Unit, E2E |
| Mock HCM admin API (seed, bonus, reset, outage toggle) | E2E |

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 3000 | Service port |
| `NODE_ENV` | development | Environment |
| `DB_PATH` | ./time_off.db | SQLite file path (use `:memory:` for tests) |
| `HCM_BASE_URL` | http://localhost:3001 | HCM base URL |
| `HCM_API_KEY` | mock-api-key | HCM authentication key |
| `HCM_TIMEOUT_MS` | 5000 | HCM request timeout |
| `HCM_RETRY_ATTEMPTS` | 3 | Retry attempts for HCM 5xx / network errors |

---

## Project Structure

```
.
├── src/
│   ├── main.ts                        # Bootstrap
│   ├── app.module.ts                  # Root module
│   ├── config/configuration.ts        # Env config
│   ├── common/
│   │   ├── enums/                     # LeaveType, RequestStatus
│   │   └── filters/                   # Global exception filter
│   ├── balance/                       # Balance feature module
│   │   ├── entities/time-off-balance.entity.ts
│   │   ├── dto/batch-sync.dto.ts
│   │   ├── balance.service.ts
│   │   ├── balance.controller.ts
│   │   └── balance.module.ts
│   ├── time-off-request/              # Request feature module
│   │   ├── entities/time-off-request.entity.ts
│   │   ├── dto/
│   │   ├── request.service.ts
│   │   ├── request.controller.ts
│   │   └── request.module.ts
│   ├── hcm/                           # HCM integration
│   │   ├── hcm.service.ts             # Retry-wrapped HTTP client
│   │   ├── hcm.module.ts
│   │   └── hcm.types.ts
│   └── sync/                          # Sync audit logs
│       ├── entities/sync-log.entity.ts
│       ├── sync.service.ts
│       └── sync.module.ts
├── mock-hcm/
│   ├── server.ts                      # Express mock HCM server
│   └── store.ts                       # In-memory state store
├── test/
│   ├── unit/                          # 6 suites — 112 tests
│   ├── integration/                   # 4 suites — 39 tests
│   ├── e2e/                           # 2 suites — 37 tests
│   └── jest.config.js
├── Dockerfile                         # Production image (Node 23 Alpine)
├── Dockerfile.mock-hcm                # Mock HCM container
├── docker-compose.yml                 # Orchestrates both services + SQLite volume
├── .dockerignore
├── .env.example                       # Environment variable reference
├── TRD.md                             # Technical Requirements Document
└── README.md
```
