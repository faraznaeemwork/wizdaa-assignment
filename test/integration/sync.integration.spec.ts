/**
 * Integration tests for SyncService.
 * Uses a real in-memory SQLite database. Verifies sync logs are persisted.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { BalanceService } from '../../src/balance/balance.service';
import { SyncService } from '../../src/sync/sync.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { SyncLog, SyncStatus, SyncType } from '../../src/sync/entities/sync-log.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';

describe('SyncService — integration', () => {
  let module: TestingModule;
  let syncService: SyncService;
  let balanceService: BalanceService;
  let syncLogRepo: Repository<SyncLog>;
  let balanceRepo: Repository<TimeOffBalance>;
  let requestRepo: Repository<TimeOffRequest>;
  let dataSource: DataSource;
  let hcmService: jest.Mocked<HcmService>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [TimeOffBalance, TimeOffRequest, SyncLog],
          synchronize: true,
          dropSchema: true,
        }),
        TypeOrmModule.forFeature([TimeOffBalance, TimeOffRequest, SyncLog]),
      ],
      providers: [
        BalanceService,
        SyncService,
        {
          provide: HcmService,
          useValue: { getBalance: jest.fn() },
        },
      ],
    }).compile();

    syncService = module.get(SyncService);
    balanceService = module.get(BalanceService);
    syncLogRepo = module.get(getRepositoryToken(SyncLog));
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    dataSource = module.get(DataSource);
    hcmService = module.get(HcmService);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM sync_logs');
    await dataSource.query('DELETE FROM time_off_requests');
    await dataSource.query('DELETE FROM time_off_balances');
    jest.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // SyncService.log — persistence
  // ---------------------------------------------------------------------------

  describe('SyncService.log — persistence', () => {
    it('persists a SUCCESS log to the database', async () => {
      await syncService.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'integration-test',
        balancesUpdated: 1,
        conflictsDetected: 0,
      });

      const logs = await syncLogRepo.find();
      expect(logs).toHaveLength(1);
      expect(logs[0].status).toBe(SyncStatus.SUCCESS);
      expect(logs[0].syncType).toBe(SyncType.REALTIME_PULL);
      expect(logs[0].triggeredBy).toBe('integration-test');
    });

    it('persists a PARTIAL log when conflicts are present', async () => {
      await syncService.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'batch-test',
        balancesUpdated: 2,
        conflictsDetected: 1,
        conflictDetails: '{"emp":"emp-1"}',
      });

      const logs = await syncLogRepo.find();
      expect(logs[0].status).toBe(SyncStatus.PARTIAL);
      expect(logs[0].conflictsDetected).toBe(1);
      expect(logs[0].conflictDetails).toBe('{"emp":"emp-1"}');
    });

    it('persists a FAILED log with error message', async () => {
      await syncService.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'error-test',
        balancesUpdated: 0,
        conflictsDetected: 0,
        failed: true,
        errorMessage: 'HCM timeout after 5000ms',
      });

      const logs = await syncLogRepo.find();
      expect(logs[0].status).toBe(SyncStatus.FAILED);
      expect(logs[0].errorMessage).toBe('HCM timeout after 5000ms');
    });

    it('persists multiple logs independently', async () => {
      await syncService.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'test-1',
        balancesUpdated: 1,
        conflictsDetected: 0,
      });
      await syncService.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'test-2',
        balancesUpdated: 5,
        conflictsDetected: 0,
      });

      const logs = await syncLogRepo.find({ order: { createdAt: 'ASC' } });
      expect(logs).toHaveLength(2);
      expect(logs[0].triggeredBy).toBe('test-1');
      expect(logs[1].triggeredBy).toBe('test-2');
    });

    it('sets completedAt timestamp', async () => {
      const before = Date.now();
      await syncService.log({
        syncType: SyncType.MANUAL,
        triggeredBy: 'test',
        balancesUpdated: 0,
        conflictsDetected: 0,
      });
      const after = Date.now();

      const logs = await syncLogRepo.find();
      const ts = logs[0].completedAt.getTime();
      expect(ts).toBeGreaterThanOrEqual(before);
      expect(ts).toBeLessThanOrEqual(after);
    });
  });

  // ---------------------------------------------------------------------------
  // SyncService.getLogs
  // ---------------------------------------------------------------------------

  describe('SyncService.getLogs', () => {
    it('returns empty array when no logs exist', async () => {
      const logs = await syncService.getLogs();
      expect(logs).toEqual([]);
    });

    it('returns two logs when two entries exist', async () => {
      await syncService.log({ syncType: SyncType.REALTIME_PULL, triggeredBy: 'first', balancesUpdated: 1, conflictsDetected: 0 });
      await syncService.log({ syncType: SyncType.BATCH_PUSH, triggeredBy: 'second', balancesUpdated: 2, conflictsDetected: 0 });

      const logs = await syncService.getLogs();
      expect(logs).toHaveLength(2);
      // Both entries should be present (order may vary due to same-millisecond inserts in SQLite)
      const triggeredBys = logs.map((l) => l.triggeredBy);
      expect(triggeredBys).toContain('first');
      expect(triggeredBys).toContain('second');
    });

    it('respects custom limit', async () => {
      for (let i = 0; i < 5; i++) {
        await syncService.log({ syncType: SyncType.REALTIME_PULL, triggeredBy: `test-${i}`, balancesUpdated: 1, conflictsDetected: 0 });
      }

      const logs = await syncService.getLogs(3);
      expect(logs).toHaveLength(3);
    });
  });

  // ---------------------------------------------------------------------------
  // BalanceService.syncFromHcm — sync log creation
  // ---------------------------------------------------------------------------

  describe('BalanceService.syncFromHcm creates sync logs', () => {
    it('creates a SUCCESS sync log after successful HCM sync', async () => {
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      await balanceService.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      const logs = await syncLogRepo.find();
      expect(logs).toHaveLength(1);
      expect(logs[0].status).toBe(SyncStatus.SUCCESS);
      expect(logs[0].balancesUpdated).toBe(1);
    });

    it('propagates error when HCM is unavailable (no sync log created)', async () => {
      // syncFromHcm does not create a sync log on failure — error propagates directly
      const { ServiceUnavailableException } = await import('@nestjs/common');
      hcmService.getBalance.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      await expect(
        balanceService.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION),
      ).rejects.toThrow(ServiceUnavailableException);

      // No log created on HCM failure
      const logs = await syncLogRepo.find();
      expect(logs).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // BalanceService.processBatchSync — sync log creation
  // ---------------------------------------------------------------------------

  describe('BalanceService.processBatchSync creates sync logs', () => {
    it('creates a SUCCESS sync log for batch with no conflicts', async () => {
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 2 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      const logs = await syncLogRepo.find();
      expect(logs).toHaveLength(1);
      expect(logs[0].status).toBe(SyncStatus.SUCCESS);
      expect(logs[0].syncType).toBe(SyncType.BATCH_PUSH);
    });

    it('creates a PARTIAL sync log when conflicts detected', async () => {
      // Seed balance with pending days
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 15, usedDays: 3, pendingDays: 5,
      }));

      // Seed pending request
      await requestRepo.save(requestRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-05',
        daysRequested: 5, status: 'PENDING' as any,
      }));

      // Batch that causes conflict
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 12 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      const logs = await syncLogRepo.find();
      expect(logs).toHaveLength(1);
      expect(logs[0].status).toBe(SyncStatus.PARTIAL);
      expect(logs[0].conflictsDetected).toBe(1);
    });
  });
});
