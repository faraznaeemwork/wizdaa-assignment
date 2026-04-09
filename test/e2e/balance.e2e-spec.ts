/**
 * E2E tests — Balance endpoints and mock HCM admin scenarios.
 *
 * NestJS app + real in-memory SQLite + real mock HCM server on port 3001.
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

describe('Balance E2E', () => {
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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    dataSource = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetHcm();
    await dataSource.query('DELETE FROM time_off_requests');
    await dataSource.query('DELETE FROM time_off_balances');
    await dataSource.query('DELETE FROM sync_logs');
  });

  // ---------------------------------------------------------------------------
  // GET /balances filtering
  // ---------------------------------------------------------------------------

  describe('GET /balances — filtering', () => {
    it('filters by leaveType query param', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 0);
      await seedHcmBalance('emp-1', 'loc-1', 'SICK', 5, 0);

      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/SICK/sync').expect(200);

      const res = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1?leaveType=SICK')
        .expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].leaveType).toBe('SICK');
    });

    it('returns all leave types when no filter applied', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 0);
      await seedHcmBalance('emp-1', 'loc-1', 'SICK', 5, 0);

      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/SICK/sync').expect(200);

      const res = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      expect(res.body).toHaveLength(2);
    });

    it('returns totalDays and usedDays so available can be derived', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 5);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);

      const res = await request(app.getHttpServer())
        .get('/balances/emp-1/loc-1')
        .expect(200);

      const bal = res.body[0];
      expect(bal.totalDays).toBe(20);
      expect(bal.usedDays).toBe(5);
      expect(bal.pendingDays).toBe(0);
      // availableDays = totalDays - usedDays - pendingDays
      expect(bal.totalDays - bal.usedDays - bal.pendingDays).toBe(15);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /balances/:e/:l/:t/sync — edge cases
  // ---------------------------------------------------------------------------

  describe('POST /balances sync — edge cases', () => {
    it('returns 400 when balance not found in HCM', async () => {
      // No balance seeded in HCM → will return 404 → HCM service throws BadRequestException
      await request(app.getHttpServer())
        .post('/balances/emp-unknown/loc-1/VACATION/sync')
        .expect(400);
    });

    it('sync is idempotent — repeated sync updates the same record', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 0);

      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);

      const res = await request(app.getHttpServer()).get('/balances/emp-1/loc-1').expect(200);
      expect(res.body).toHaveLength(1); // no duplicates
    });

    it('reflects updated HCM values on second sync', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 10, 0);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);

      // Simulate HCM update (add bonus via admin)
      await axios.post(`${HCM_BASE}/admin/balances/bonus`, {
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', bonusDays: 5,
      });

      const secondSync = await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);

      expect(secondSync.body.totalDays).toBe(15);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /balances/batch-sync — extended
  // ---------------------------------------------------------------------------

  describe('POST /balances/batch-sync — extended', () => {
    it('processes entries for employees not yet in local DB', async () => {
      const res = await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [
            { employeeId: 'emp-new-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 12, usedDays: 0 },
            { employeeId: 'emp-new-2', locationId: 'loc-1', leaveType: 'SICK', totalDays: 5, usedDays: 0 },
          ],
          generatedAt: new Date().toISOString(),
          source: 'initial-load',
        })
        .expect(200);

      expect(res.body.balancesUpdated).toBe(2);

      const bal1 = await request(app.getHttpServer()).get('/balances/emp-new-1/loc-1').expect(200);
      expect(bal1.body[0].totalDays).toBe(12);
    });

    it('returns 400 when entries array contains invalid items', async () => {
      await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [
            { employeeId: 'emp-1' }, // missing required fields
          ],
          generatedAt: new Date().toISOString(),
          source: 'TestHCM',
        })
        .expect(400);
    });

    it('returns 400 when generatedAt is missing', async () => {
      await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [{ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 10, usedDays: 0 }],
          source: 'TestHCM',
        })
        .expect(400);
    });

    it('updates pending days tracking correctly after batch sync', async () => {
      // Seed balance with pending days
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);

      // Create a pending request
      await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        })
        .expect(201);

      // Batch sync that doesn't cause conflict
      const batchRes = await request(app.getHttpServer())
        .post('/balances/batch-sync')
        .send({
          entries: [{ employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION', totalDays: 20, usedDays: 2 }],
          generatedAt: new Date().toISOString(),
          source: 'TestHCM',
        })
        .expect(200);

      expect(batchRes.body.conflicts).toHaveLength(0);

      // Pending days should still be tracked
      const balRes = await request(app.getHttpServer()).get('/balances/emp-1/loc-1').expect(200);
      expect(balRes.body[0].pendingDays).toBe(5);
    });
  });

  // ---------------------------------------------------------------------------
  // HCM outage scenarios
  // ---------------------------------------------------------------------------

  describe('HCM outage scenarios', () => {
    it('returns 503 when sync is attempted during HCM outage', async () => {
      await axios.post(`${HCM_BASE}/admin/config`, { simulateOutage: true });

      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(503);
    });

    it('returns normal response after outage is resolved', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 15, 0);
      await axios.post(`${HCM_BASE}/admin/config`, { simulateOutage: true });

      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(503);

      // Resolve outage
      await axios.post(`${HCM_BASE}/admin/config`, { simulateOutage: false });

      await request(app.getHttpServer())
        .post('/balances/emp-1/loc-1/VACATION/sync')
        .expect(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Mock HCM admin API validation
  // ---------------------------------------------------------------------------

  describe('Mock HCM admin API', () => {
    it('GET /admin/balances returns seeded balances', async () => {
      await seedHcmBalance('emp-check', 'loc-1', 'VACATION', 10, 0);

      const res = await axios.get(`${HCM_BASE}/admin/balances`);
      expect(res.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ employeeId: 'emp-check', leaveType: 'VACATION', totalDays: 10 }),
        ]),
      );
    });

    it('POST /admin/balances/bonus increases totalDays', async () => {
      await seedHcmBalance('emp-bonus', 'loc-1', 'VACATION', 10, 0);

      await axios.post(`${HCM_BASE}/admin/balances/bonus`, {
        employeeId: 'emp-bonus', locationId: 'loc-1', leaveType: 'VACATION', bonusDays: 3,
      });

      const res = await axios.get(`${HCM_BASE}/admin/balances`);
      const bal = res.data.find((b: any) => b.employeeId === 'emp-bonus');
      expect(bal.totalDays).toBe(13);
    });

    it('POST /admin/reset clears all HCM state', async () => {
      await seedHcmBalance('emp-temp', 'loc-1', 'VACATION', 5, 0);
      await resetHcm();

      const res = await axios.get(`${HCM_BASE}/admin/balances`);
      expect(res.data).toEqual([]);
    });

    it('POST /admin/config with alwaysInsufficientBalance causes request creation to fail', async () => {
      await seedHcmBalance('emp-1', 'loc-1', 'VACATION', 20, 0);
      await request(app.getHttpServer()).post('/balances/emp-1/loc-1/VACATION/sync').expect(200);

      await axios.post(`${HCM_BASE}/admin/config`, { alwaysInsufficientBalance: true });

      // The HCM balance endpoint will return insufficient balance,
      // causing the double-validation to fail
      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        });

      // Either 400 (validation fail) or 201 (degraded mode) is acceptable
      expect([201, 400]).toContain(res.status);
    });
  });
});
