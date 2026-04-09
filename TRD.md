# Technical Requirements Document (TRD)
## Time-Off Microservice — ExampleHR

**Version:** 1.0  
**Date:** 2026-04-09  
**Author:** Engineering

---

## 1. Context & Problem Statement

ExampleHR provides a time-off management interface for employees and managers. The Human Capital Management (HCM) system (e.g., Workday, SAP) remains the **source of truth** for employee leave balances. Two systems must stay in sync, but they update independently:

- ExampleHR processes employee requests in near real-time.
- HCM may update balances independently (work anniversary bonuses, year-start resets, manual adjustments).
- HCM provides both a realtime API and a batch push endpoint.
- HCM *may* return errors on insufficient balance, but this cannot be solely relied upon (defensive design required).

**Key Challenges:**
1. Balance drift — HCM changes balances without notifying ExampleHR immediately.
2. Double-booking — two requests arriving simultaneously could both pass the balance check.
3. Approval-time invalidation — balance may drop between request creation and manager approval.
4. Batch conflict — HCM batch push may reduce a balance that already has pending ExampleHR reservations.
5. HCM unavailability — we must not block read operations or degrade to data corruption.

---

## 2. Goals & Non-Goals

### Goals
- Manage the full lifecycle of a time-off request: PENDING → APPROVED | REJECTED | CANCELLED.
- Maintain a local shadow balance that prevents double-booking.
- Sync with HCM via realtime pull and batch push webhook.
- Detect and surface conflicts when HCM batch updates invalidate pending requests.
- Degrade gracefully when HCM is temporarily unavailable.
- All operations are auditable via sync logs.

### Non-Goals
- Implementing authentication/authorization (assumed to be handled by an API gateway).
- Business calendar / holiday management (daysRequested is client-calculated).
- Push notifications to employees.
- Multi-tenancy isolation beyond employeeId/locationId dimensions.

---

## 3. Data Model

### `time_off_balances`

| Column | Type | Notes |
|--------|------|-------|
| id | UUID PK | |
| employeeId | varchar | |
| locationId | varchar | Balances are per-employee per-location |
| leaveType | enum | VACATION, SICK, PERSONAL, BEREAVEMENT |
| totalDays | real | Source: HCM — updated on every sync |
| usedDays | real | Source: HCM — days confirmed consumed |
| pendingDays | real | ExampleHR-only — days reserved for PENDING requests |
| lastHcmTotalDays | real | Last known HCM value (drift detection) |
| lastSyncedAt | datetime | |
| version | integer | Optimistic lock counter |

**Derived:** `availableDays = max(0, totalDays - usedDays - pendingDays)`

**Unique constraint:** `(employeeId, locationId, leaveType)`

### `time_off_requests`

| Column | Type | Notes |
|--------|------|-------|
| id | UUID PK | |
| employeeId | varchar | |
| locationId | varchar | |
| leaveType | enum | |
| startDate | varchar | YYYY-MM-DD |
| endDate | varchar | YYYY-MM-DD |
| daysRequested | real | Client-provided |
| status | enum | PENDING, APPROVED, REJECTED, CANCELLED |
| employeeNote | varchar | nullable |
| managerNote | varchar | nullable |
| hcmRequestId | varchar | Assigned by HCM on approval |
| hcmConfirmed | boolean | True once HCM acknowledged deduction |
| requiresReview | boolean | Flagged true on batch sync conflict |

### `sync_logs`

| Column | Type | Notes |
|--------|------|-------|
| id | UUID PK | |
| syncType | enum | REALTIME_PULL, BATCH_PUSH, MANUAL |
| triggeredBy | varchar | 'system', 'HCM', etc. |
| status | enum | SUCCESS, FAILED, PARTIAL |
| balancesUpdated | integer | |
| conflictsDetected | integer | |
| conflictDetails | text | JSON array |
| errorMessage | text | nullable |
| completedAt | datetime | |

---

## 4. API Design

### Balance Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/balances/:employeeId/:locationId` | List all leave-type balances. Optional `?leaveType=` filter. |
| POST | `/balances/:employeeId/:locationId/:leaveType/sync` | On-demand real-time pull from HCM. |
| POST | `/balances/batch-sync` | Webhook: HCM pushes full corpus of balances. Detects conflicts. |

### Time-Off Request Endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | `/time-off-requests` | Employee submits a new request. |
| GET | `/time-off-requests` | List requests. Filters: `employeeId`, `locationId`, `status`. |
| GET | `/time-off-requests/:id` | Get a specific request. |
| PATCH | `/time-off-requests/:id/approve` | Manager approves. Submits to HCM. |
| PATCH | `/time-off-requests/:id/reject` | Manager rejects. Releases pending days. |
| PATCH | `/time-off-requests/:id/cancel` | Employee cancels. Restores balance accordingly. |

---

## 5. Core Algorithms

### 5.1 Create Request Flow

```
1. Validate input dates (start ≤ end, valid formats).
2. Load local balance (sync from HCM if none exists yet — first time for this employee).
3. Defensive local check: availableDays >= daysRequested.
   → Fail fast with 400 before touching HCM.
4. Verify with HCM real-time API.
   a. If HCM total < local total OR HCM used > local used:
      - Balance has drifted. Re-sync local record from HCM.
      - Re-run local check with updated values.
   b. If HCM is unreachable: log warning, proceed on local balance (degraded mode).
5. Begin DB transaction:
   a. Reserve pendingDays += daysRequested (with optimistic lock).
   b. Insert request with status=PENDING.
   c. Commit.
```

**Why local check first?** Avoids an HCM round-trip for obviously impossible requests (e.g., requesting 100 days on a 10-day balance). Reduces HCM load.

**Why HCM verification second?** HCM is the source of truth. An external system may have already consumed some balance we're unaware of.

**Why proceed when HCM is down?** The local balance is the best available information. Blocking all request creation during HCM outages is worse UX than a rare over-commitment (which manager approval will catch).

### 5.2 Approve Request Flow

```
1. Load request, assert status=PENDING.
2. Reload local balance, assert availableDays >= daysRequested.
   → If not: auto-reject with note "insufficient balance at approval time".
3. Submit to HCM real-time API (POST /api/time-off).
   a. HCM returns hcmRequestId → proceed.
   b. HCM returns 422 INSUFFICIENT_BALANCE:
      - Sync local balance from HCM.
      - Auto-reject with note "HCM rejected: insufficient balance".
   c. HCM unavailable → return 503. Manager must retry.
4. Begin DB transaction:
   a. pendingDays -= daysRequested.
   b. usedDays += daysRequested.
   c. Request: status=APPROVED, hcmRequestId=X, hcmConfirmed=true.
   d. Commit.
```

**Why block approval when HCM is down?** Approval deducts from HCM. If we can't confirm the deduction, we must not mark it APPROVED locally — that would create a phantom deduction that HCM never sees.

### 5.3 Batch Sync Flow

```
For each entry in payload:
  1. Find or create local balance record.
  2. Update totalDays, usedDays from HCM values.
  3. Compute newAvailable = totalDays - usedDays - pendingDays.
  4. If newAvailable < 0 AND pendingDays > 0:
     - Conflict detected. Identify all PENDING requests for this employee/location/leaveType.
     - Flag them: requiresReview = true.
     - Record conflict details in sync log.
All updates in a single DB transaction (all-or-nothing).
```

**Design decision:** We do NOT auto-reject flagged requests. A batch sync conflict means HCM used more days than we knew about — but the manager may choose to approve anyway (if the employee has carry-forward days, the data is stale, etc.). Surfacing the conflict to the manager is the correct behavior.

---

## 6. Balance Integrity Mechanisms

### 6.1 Optimistic Locking
The `time_off_balances` table uses a `@VersionColumn()`. If two requests arrive simultaneously and both read version=5, only one write will succeed (the other gets an optimistic lock conflict and the transaction rolls back). The client receives a 409 and should retry.

### 6.2 Pending Days Reservation
`pendingDays` is the ExampleHR-internal reservation. It prevents a second request from seeing the same available days as the first. HCM never sees this field — it's purely an ExampleHR integrity mechanism.

The invariant: `usedDays + pendingDays ≤ totalDays` is enforced in `reservePendingDays`.

### 6.3 DB Transactions
Every balance mutation (reserve, release, commit, restore) and its corresponding request state change occur inside a single DB transaction. If anything fails, the entire operation rolls back — leaving both tables in a consistent state.

### 6.4 Drift Detection
On every `createRequest`, we compare local balance with the HCM realtime response. A discrepancy triggers a sync before proceeding. This means the local shadow stays fresh even without proactive periodic syncing.

---

## 7. Alternatives Considered

### 7.1 Always Call HCM (No Local Shadow)

**Approach:** Skip local balance entirely. Every read and write goes directly to HCM.

**Pros:** Simpler code, always authoritative.  
**Cons:** HCM outage = service outage. HCM latency affects every user interaction. No way to show employees their balance without HCM being up. Rejected: unacceptable availability risk.

### 7.2 Local Balance = Full Authority (No HCM Verification)

**Approach:** Trust local balance entirely; submit to HCM only at approval time.

**Pros:** Fast, independent.  
**Cons:** Silent drift — if HCM changes the balance and we don't know, employees could request more than they have. Employees see stale data. Rejected: violates the "HCM is source of truth" principle.

### 7.3 Pessimistic DB Locking

**Approach:** Use `FOR UPDATE` locks instead of optimistic locking for balance rows.

**Pros:** No retry needed on concurrent requests.  
**Cons:** Serializes all requests for the same employee, creating a queue. For a typical employee submitting ~1 request per month, optimistic locking is preferable — contention is rare, and we avoid lock-wait deadlocks. Rejected in favor of optimistic locking.

### 7.4 Event-Driven Architecture (Message Queue)

**Approach:** Emit events on balance changes; consumers process asynchronously.

**Pros:** Decoupled, scalable.  
**Cons:** Adds operational complexity (Kafka/RabbitMQ), eventual consistency complicates the employee-facing "instant feedback" requirement. Suitable at larger scale but premature for this service. Rejected for MVP; noted as future evolution path.

### 7.5 GraphQL API

**Approach:** Use GraphQL instead of REST.

**Pros:** Flexible querying, strong typing.  
**Cons:** Added complexity for a service with well-defined, predictable access patterns. REST is simpler to test and debug. Rejected for MVP; REST endpoints cover all use cases cleanly.

---

## 8. Sync Strategy Summary

| Trigger | Mechanism | Direction | When |
|---------|-----------|-----------|------|
| Employee creates request | Real-time pull | HCM → Local | On drift detection |
| Manager approves request | Real-time push | Local → HCM | On every approval |
| Manager triggers sync | Real-time pull | HCM → Local | On demand |
| Year-start / anniversary | Batch push | HCM → Local | HCM-initiated webhook |

---

## 9. Error Handling Strategy

| Scenario | Response |
|----------|----------|
| HCM unavailable on CREATE | Proceed on local balance (degraded mode), log warning |
| HCM unavailable on APPROVE | Return 503 — do not approve without HCM confirmation |
| HCM INSUFFICIENT_BALANCE on APPROVE | Auto-reject request, sync local balance, log |
| HCM INVALID_DIMENSION | Return 400 — surface HCM's error message |
| Batch conflict detected | Flag pending requests `requiresReview=true`, log conflict details |
| Optimistic lock conflict | Return 409, client should retry |
| Validation error | Return 400 with specific field errors |
| Not found | Return 404 |

---

## 10. Test Strategy

Three-tier test pyramid:

### Unit Tests (`test/unit/`)
- Test each service method in complete isolation.
- Mock all external dependencies (TypeORM repositories, HcmService).
- Fast, no I/O. Cover all branches including error paths.
- **Target:** Every service method, every error branch.

### Integration Tests (`test/integration/`)
- Real in-memory SQLite database via TypeORM.
- HcmService is mocked (no network).
- Verify DB transactions are atomic, optimistic locking works, conflicts are persisted.
- **Target:** Full request lifecycle flows, concurrent request handling, batch sync.

### E2E Tests (`test/e2e/`)
- Real NestJS HTTP server + real mock HCM Express server.
- Tests the full HTTP stack end-to-end.
- Uses mock HCM admin API to seed data and simulate scenarios.
- **Target:** All API endpoints, happy paths, outage handling, work anniversary scenarios.

### Mock HCM Server
The mock HCM (`mock-hcm/server.ts`) is a real Express server with:
- Full balance management (set, get, list).
- Time-off submission with real balance deduction logic.
- Admin controls: simulate outage, always-fail mode, bonus days, reset.
- Batch push to ExampleHR webhook.

This ensures E2E tests exercise real HTTP transport and realistic HCM behavior, not just in-memory function mocks.

---

## 11. Security Considerations

- **Input validation:** All endpoints use NestJS `ValidationPipe` with `whitelist: true` — unknown fields are stripped and invalid payloads rejected before reaching service logic.
- **SQL injection:** All queries go through TypeORM's parameterized query builder — no raw SQL with user input.
- **API key:** HCM calls include an `x-api-key` header (configurable). The batch-sync endpoint should be protected by a shared secret in production (not implemented in MVP — assumed API gateway responsibility).
- **No secrets in logs:** The logger does not emit balance values or employee PII at INFO level.
- **Optimistic locking:** Prevents time-of-check/time-of-use (TOCTOU) race conditions on balance reads.
- **Environment config:** All secrets (HCM URL, API key) are loaded from environment variables, never hardcoded.

---

## 12. Future Considerations

- **Webhook signature verification:** HCM batch-push should include an HMAC signature; ExampleHR verifies before processing.
- **Retry queue:** Failed HCM submissions on approval could be queued for async retry instead of returning 503.
- **Balance history:** An audit log of every balance mutation (not just sync logs) for compliance.
- **Rate limiting:** Protect `/balances/batch-sync` from flooding.
- **Distributed locking:** If ExampleHR scales to multiple instances, optimistic locking may need to be supplemented with Redis-based distributed locks for the reserve/commit cycle.
