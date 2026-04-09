/**
 * Unit tests for SyncService.
 * Repository is mocked — no database access.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SyncService } from '../../src/sync/sync.service';
import { SyncLog, SyncStatus, SyncType } from '../../src/sync/entities/sync-log.entity';

describe('SyncService — unit', () => {
  let service: SyncService;
  let syncLogRepo: jest.Mocked<Repository<SyncLog>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SyncService,
        {
          provide: getRepositoryToken(SyncLog),
          useValue: {
            save: jest.fn(),
            find: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get(SyncService);
    syncLogRepo = module.get(getRepositoryToken(SyncLog));
    syncLogRepo.save.mockImplementation(async (e) => e as SyncLog);
    syncLogRepo.find.mockResolvedValue([]);
  });

  // ---------------------------------------------------------------------------
  // log — status derivation
  // ---------------------------------------------------------------------------

  describe('log — status derivation', () => {
    it('records SUCCESS when no conflicts and no failure', async () => {
      const result = await service.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'test',
        balancesUpdated: 1,
        conflictsDetected: 0,
      });

      expect(result.status).toBe(SyncStatus.SUCCESS);
      expect(syncLogRepo.save).toHaveBeenCalledTimes(1);
    });

    it('records PARTIAL when conflicts > 0', async () => {
      const result = await service.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'batch-worker',
        balancesUpdated: 3,
        conflictsDetected: 2,
      });

      expect(result.status).toBe(SyncStatus.PARTIAL);
    });

    it('records FAILED when failed flag is set', async () => {
      const result = await service.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'test',
        balancesUpdated: 0,
        conflictsDetected: 0,
        failed: true,
        errorMessage: 'HCM timeout',
      });

      expect(result.status).toBe(SyncStatus.FAILED);
      expect(result.errorMessage).toBe('HCM timeout');
    });

    it('FAILED takes precedence over conflicts', async () => {
      const result = await service.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'test',
        balancesUpdated: 1,
        conflictsDetected: 3,
        failed: true,
      });

      expect(result.status).toBe(SyncStatus.FAILED);
    });

    it('persists conflictDetails when provided', async () => {
      const details = JSON.stringify([{ employeeId: 'emp-1', requestIds: ['r-1'] }]);

      const result = await service.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'test',
        balancesUpdated: 1,
        conflictsDetected: 1,
        conflictDetails: details,
      });

      expect(result.conflictDetails).toBe(details);
    });

    it('stores null for optional fields when not provided', async () => {
      const result = await service.log({
        syncType: SyncType.MANUAL,
        triggeredBy: 'admin',
        balancesUpdated: 0,
        conflictsDetected: 0,
      });

      expect(result.conflictDetails).toBeNull();
      expect(result.errorMessage).toBeNull();
    });

    it('sets completedAt to current time', async () => {
      const before = Date.now();
      const result = await service.log({
        syncType: SyncType.REALTIME_PULL,
        triggeredBy: 'test',
        balancesUpdated: 1,
        conflictsDetected: 0,
      });
      const after = Date.now();

      const ts = result.completedAt.getTime();
      expect(ts).toBeGreaterThanOrEqual(before);
      expect(ts).toBeLessThanOrEqual(after);
    });

    it('sets all payload fields on the persisted log entry', async () => {
      const result = await service.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: 'batch-service',
        balancesUpdated: 5,
        conflictsDetected: 0,
      });

      expect(result.syncType).toBe(SyncType.BATCH_PUSH);
      expect(result.triggeredBy).toBe('batch-service');
      expect(result.balancesUpdated).toBe(5);
      expect(result.conflictsDetected).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // getLogs
  // ---------------------------------------------------------------------------

  describe('getLogs', () => {
    it('returns logs ordered by createdAt DESC with default limit 50', async () => {
      await service.getLogs();

      expect(syncLogRepo.find).toHaveBeenCalledWith({
        order: { createdAt: 'DESC' },
        take: 50,
      });
    });

    it('respects custom limit', async () => {
      await service.getLogs(10);

      expect(syncLogRepo.find).toHaveBeenCalledWith({
        order: { createdAt: 'DESC' },
        take: 10,
      });
    });

    it('returns empty array when no logs exist', async () => {
      syncLogRepo.find.mockResolvedValue([]);

      const result = await service.getLogs();

      expect(result).toEqual([]);
    });

    it('returns all logs from repository', async () => {
      const fakeLogs = [
        Object.assign(new SyncLog(), { id: 'log-1', status: SyncStatus.SUCCESS }),
        Object.assign(new SyncLog(), { id: 'log-2', status: SyncStatus.PARTIAL }),
      ];
      syncLogRepo.find.mockResolvedValue(fakeLogs);

      const result = await service.getLogs();

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('log-1');
    });
  });
});
