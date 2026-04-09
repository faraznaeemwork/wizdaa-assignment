/**
 * E2E tests — full HTTP stack.
 *
 * NestJS app + real in-memory SQLite + real mock HCM server on port 3001.
 * Every test resets the mock HCM state via /admin/reset.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import * as request from 'supertest';
import axios from 'axios';
import { AllExceptionsFilter } from '../../src/common/filters/http-exception.filter';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { SyncLog } from '../../src/sync/entities/sync-log.entity';
import { BalanceModule } from '../../src/balance/balance.module';
import { RequestModule } from '../../src/time-off-request/request.module';
import { SyncModule } from '../../src/sync/sync.module';
import { HcmModule } from '../../src/hcm/hcm.module';
import { RequestStatus } from '../../src/common/enums/request-status.enum';

const HCM_BASE = 'http://localhost:3001';

const resetHcm = () => axios.post(`${HCM_BASE}/admin/reset`);
const seedHcmBalance = (
  employeeId: string,
  locationId: string,
  leaveType: string,
  totalDays: number,
  usedDays = 0,
) =>
  axios.post(`${HCM_BASE}/admin/balances`, {
    employeeId, locationId, leaveType, totalDays, usedDays,
  });

describe('Time-Off E2E', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [() => ({
            port: 3000,
            nodeEnv: 'test',
            database: { path: ':memory:' },
            hcm: {
              baseUrl: HCM_BASE,
              apiKey: 'test-key',
              timeoutMs: 5000,
              retryAttempts: 2,
            },
          })],
        }),
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [TimeOffBalance, TimeOffRequest, SyncLog],
          synchronize: true,
          dropSchema: true,
        }),
        HcmModule,
        SyncModule,
        BalanceModule,
        RequestModule,
      ],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    // Reset mock HCM state
    await resetHcm();
    // Clear local SQLite DB so each test starts fresh
    await dataSource.query('DELETE FROM time_off_requests');
    await dataSource.query('DELETE FROM time_off_balances');
    await dataSource.query('DELETE FROM sync_logs');
  });

  // ---------------------------------------------------------------------------
  // GET /balances
  // ---------------------------------------------------------------------------

  describe('GET /balances/:employeeId/:locationId', () => {
    it('returns 404 when no balance exists', async () => {
      await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(404);
    });

    it('returns balance after sync', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20);

      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      const res = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].totalDays).toBe(20);
      expect(res.body[0].usedDays).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /balances/:e/:l/:t/sync
  // ---------------------------------------------------------------------------

  describe('POST /balances/:employeeId/:locationId/:leaveType/sync', () => {
    it('syncs from HCM and persists locally', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 3);

      const res = await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      expect(res.body.totalDays).toBe(15);
      expect(res.body.usedDays).toBe(3);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /balances/batch-sync
  // ---------------------------------------------------------------------------

  describe('POST /balances/batch-sync', () => {
    it('processes batch and updates balances', async () => {
      const res = await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [
            { employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 20, usedDays: 5 },
            { employeeId: 'emp-2', locationId: 'loc-1', leaveType: 'SICK', totalDays: 10, usedDays: 0 },
          ],
          generatedAt: new Date().toISOString(),
          source: 'TestHCM',
        })
        .expect(200);

      expect(res.body.balancesUpdated).toBe(2);
      expect(res.body.conflicts).toHaveLength(0);
    });

    it('detects conflict via batch sync', async () => {
      // Seed balance with pending days
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 3);
      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      // Create a pending request reserving 5 days
      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-07-01', endDate: '2026-07-05', daysRequested: 5,
        })
        .expect(201);

      // Now HCM sends batch: used jumped to 12 → available = 15-12-5 = -2 (conflict)
      const res = await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [
            { employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 15, usedDays: 12 },
          ],
          generatedAt: new Date().toISOString(),
          source: 'TestHCM',
        })
        .expect(200);

      expect(res.body.conflicts).toHaveLength(1);
    });

    it('returns 400 for missing required fields', async () => {
      await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({ entries: 'not-an-array' })
        .expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /time-off-requests
  // ---------------------------------------------------------------------------

  describe('POST /time-off-requests', () => {
    it('creates a pending request when balance is sufficient', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      expect(res.body.status).toBe(RequestStatus.PENDING);
      expect(res.body.daysRequested).toBe(5);
      expect(res.body.id).toBeDefined();
    });

    it('returns 400 when balance is insufficient', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 5, 4); // only 1 available
      // Sync to local
      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 3,
        })
        .expect(400);
    });

    it('returns 400 for missing fields', async () => {
      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-1' })
        .expect(400);
    });

    it('returns 400 when startDate is after endDate', async () => {
      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-10', endDate: '2026-06-05', daysRequested: 3,
        })
        .expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Full lifecycle: create → approve
  // ---------------------------------------------------------------------------

  describe('Full approve lifecycle', () => {
    it('create → GET by id → approve → verify balance', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      // Create
      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      const requestId = createRes.body.id;

      // GET by id
      const getRes = await request(app.getHttpServer())
        .get(`/time-off-requests/${requestId}`)
        .expect(200);
      expect(getRes.body.status).toBe(RequestStatus.PENDING);

      // Approve
      const approveRes = await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerNote: 'All good' })
        .expect(200);

      expect(approveRes.body.status).toBe(RequestStatus.APPROVED);
      expect(approveRes.body.hcmConfirmed).toBe(true);

      // Verify balance via GET
      const balRes = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      const vacBal = balRes.body.find((b: any) => b.leaveType === 'VACATION');
      expect(vacBal.usedDays).toBe(5);
      expect(vacBal.pendingDays).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Full lifecycle: create → reject
  // ---------------------------------------------------------------------------

  describe('Full reject lifecycle', () => {
    it('create → reject → balance restored', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/reject`)
        .send({ managerNote: 'Not enough cover' })
        .expect(200);

      const balRes = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      const vacBal = balRes.body.find((b: any) => b.leaveType === 'VACATION');
      expect(vacBal.pendingDays).toBe(0);
      expect(vacBal.usedDays).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Full lifecycle: create → approve → cancel
  // ---------------------------------------------------------------------------

  describe('Full cancel APPROVED lifecycle', () => {
    it('create → approve → cancel → balance fully restored', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/approve`)
        .send({})
        .expect(200);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/cancel`)
        .expect(200);

      const balRes = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      const vacBal = balRes.body.find((b: any) => b.leaveType === 'VACATION');
      expect(vacBal.usedDays).toBe(0);
      expect(vacBal.pendingDays).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // HCM outage handling
  // ---------------------------------------------------------------------------

  describe('HCM outage handling', () => {
    it('creates request in degraded mode when HCM is down (uses local balance)', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);
      // Sync balance locally first
      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      // Trigger outage
      await axios.post(`${HCM_BASE}/admin/config`, { simulateOutage: true });

      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      expect(res.body.status).toBe(RequestStatus.PENDING);
    });

    it('returns 503 when HCM is down and approval is attempted', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);
      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      // Trigger outage
      await axios.post(`${HCM_BASE}/admin/config`, { simulateOutage: true });

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/approve`)
        .send({})
        .expect(503);
    });
  });

  // ---------------------------------------------------------------------------
  // Work anniversary bonus scenario
  // ---------------------------------------------------------------------------

  describe('Work anniversary bonus scenario', () => {
    it('detects increased balance after work anniversary and allows new request', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 10, 8); // 2 days available
      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      // Request 2 days (exactly at limit)
      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2,
        })
        .expect(201);

      // Work anniversary: HCM grants 5 bonus days, total now 15
      await axios.post(`${HCM_BASE}/admin/balances/bonus`, {
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', bonusDays: 5,
      });

      // HCM pushes batch to ExampleHR
      await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [
            { employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 15, usedDays: 8 },
          ],
          generatedAt: new Date().toISOString(),
          source: 'HCM_anniversary',
        })
        .expect(200);

      // Employee can now request 3 more days (available = 15-8-2=5 → request 3)
      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-08-01', endDate: '2026-08-03', daysRequested: 3,
        })
        .expect(201);

      expect(res.body.status).toBe(RequestStatus.PENDING);
    });
  });

  // ---------------------------------------------------------------------------
  // List requests with filters
  // ---------------------------------------------------------------------------

  describe('GET /time-off-requests', () => {
    it('filters by employeeId', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);
      await seedHcmBalance('emp-2', 'loc-1', 'VACATION', 20, 0);

      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2 })
        .expect(201);

      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-2', locationId: 'loc-1', leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2 })
        .expect(201);

      const res = await request(app.getHttpServer())
        .get('/time-off-requests?employeeId=emp-1')
        .expect(200);

      expect(res.body.every((r: any) => r.employeeId === 'emp-1')).toBe(true);
    });

    it('filters by status', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const r1 = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2 })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${r1.body.id}/reject`)
        .send({})
        .expect(200);

      const res = await request(app.getHttpServer())
        .get('/time-off-requests?status=REJECTED')
        .expect(200);

      expect(res.body.some((r: any) => r.id === r1.body.id)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Error cases
  // ---------------------------------------------------------------------------

  describe('Error handling', () => {
    it('returns 404 for unknown request ID', async () => {
      await request(app.getHttpServer())
        .get('/time-off-requests/nonexistent-id')
        .expect(404);
    });

    it('returns 400 when approving already-approved request', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2 })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/approve`)
        .send({})
        .expect(200);

      // Try to approve again
      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/approve`)
        .send({})
        .expect(400);
    });

    it('returns 400 when rejecting an already rejected request', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-02', daysRequested: 2 })
        .expect(201);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/reject`)
        .send({})
        .expect(200);

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${createRes.body.id}/reject`)
        .send({})
        .expect(400);
    });
  });
});
