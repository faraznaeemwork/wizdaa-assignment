import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { BalanceService } from '../../src/balance/balance.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { SyncService } from '../../src/sync/sync.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';
import { SyncType } from '../../src/sync/entities/sync-log.entity';

const mockBalance = (overrides: Partial<TimeOffBalance> = {}): TimeOffBalance => {
  const b = new TimeOffBalance();
  b.id = 'bal-1';
  b.employeeId = 'emp-1';
  b.locationId = 'loc-1';
  b.leaveType = LeaveType.VACATION;
  b.totalDays = 15;
  b.usedDays = 3;
  b.pendingDays = 0;
  b.version = 1;
  b.lastSyncedAt = new Date();
  return Object.assign(b, overrides);
};

const makeQueryRunner = (balance: TimeOffBalance | null): QueryRunner => ({
  connect: jest.fn(),
  startTransaction: jest.fn(),
  commitTransaction: jest.fn(),
  rollbackTransaction: jest.fn(),
  release: jest.fn(),
  manager: {
    findOne: jest.fn().mockResolvedValue(balance),
    save: jest.fn().mockImplementation((_, entity) => Promise.resolve(entity)),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation((_, data) => Object.assign(new TimeOffBalance(), data)),
  },
} as unknown as QueryRunner);

describe('BalanceService — unit', () => {
  let service: BalanceService;
  let balanceRepo: jest.Mocked<Repository<TimeOffBalance>>;
  let requestRepo: jest.Mocked<Repository<TimeOffRequest>>;
  let hcmService: jest.Mocked<HcmService>;
  let syncService: jest.Mocked<SyncService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BalanceService,
        {
          provide: getRepositoryToken(TimeOffBalance),
          useValue: {
            findOne: jest.fn(),
            find: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(TimeOffRequest),
          useValue: { find: jest.fn() },
        },
        {
          provide: HcmService,
          useValue: { getBalance: jest.fn() },
        },
        {
          provide: SyncService,
          useValue: { log: jest.fn().mockResolvedValue({}) },
        },
        {
          provide: DataSource,
          useValue: {
            createQueryRunner: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get(BalanceService);
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    hcmService = module.get(HcmService);
    syncService = module.get(SyncService);
    dataSource = module.get(DataSource);
  });

  // ---------------------------------------------------------------------------
  // getBalance
  // ---------------------------------------------------------------------------

  describe('getBalance', () => {
    it('returns balances when found', async () => {
      const bal = mockBalance();
      balanceRepo.find.mockResolvedValue([bal]);

      const result = await service.getBalance('emp-1', 'loc-1');

      expect(result).toHaveLength(1);
      expect(result[0].employeeId).toBe('emp-1');
    });

    it('throws NotFoundException when no balance exists', async () => {
      balanceRepo.find.mockResolvedValue([]);
      await expect(service.getBalance('emp-1', 'loc-1')).rejects.toThrow(NotFoundException);
    });

    it('filters by leaveType when provided', async () => {
      const bal = mockBalance();
      balanceRepo.find.mockResolvedValue([bal]);

      await service.getBalance('emp-1', 'loc-1', LeaveType.VACATION);

      expect(balanceRepo.find).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // syncFromHcm
  // ---------------------------------------------------------------------------

  describe('syncFromHcm', () => {
    it('updates local balance with HCM data', async () => {
      const bal = mockBalance({ totalDays: 10 });
      balanceRepo.findOne.mockResolvedValue(bal);
      balanceRepo.save.mockImplementation(async (b) => b as TimeOffBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        leaveType: 'VACATION',
        totalDays: 15,
        usedDays: 5,
        availableDays: 10,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result.totalDays).toBe(15);
      expect(result.usedDays).toBe(5);
      expect(result.lastSyncedAt).toBeDefined();
      expect(syncService.log).toHaveBeenCalledWith(
        expect.objectContaining({ syncType: SyncType.REALTIME_PULL, balancesUpdated: 1 }),
      );
    });

    it('creates new balance record if none exists', async () => {
      balanceRepo.findOne.mockResolvedValue(null);
      balanceRepo.create.mockReturnValue(mockBalance({ totalDays: 0 }));
      balanceRepo.save.mockImplementation(async (b) => b as TimeOffBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        leaveType: 'VACATION',
        totalDays: 20,
        usedDays: 0,
        availableDays: 20,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result.totalDays).toBe(20);
    });
  });

  // ---------------------------------------------------------------------------
  // reservePendingDays
  // ---------------------------------------------------------------------------

  describe('reservePendingDays', () => {
    it('reserves days when sufficient balance available', async () => {
      const bal = mockBalance({ totalDays: 15, usedDays: 3, pendingDays: 0 });
      const qr = makeQueryRunner(bal);

      await service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 5 }),
      );
    });

    it('throws BadRequestException when insufficient balance', async () => {
      const bal = mockBalance({ totalDays: 5, usedDays: 3, pendingDays: 1 });
      const qr = makeQueryRunner(bal);

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 5, qr),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when balance record does not exist', async () => {
      const qr = makeQueryRunner(null);

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 2, qr),
      ).rejects.toThrow(NotFoundException);
    });

    it('handles exactly zero available days (boundary)', async () => {
      const bal = mockBalance({ totalDays: 5, usedDays: 5, pendingDays: 0 });
      const qr = makeQueryRunner(bal);

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 1, qr),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // releasePendingDays
  // ---------------------------------------------------------------------------

  describe('releasePendingDays', () => {
    it('decrements pendingDays correctly', async () => {
      const bal = mockBalance({ pendingDays: 3 });
      const qr = makeQueryRunner(bal);

      await service.releasePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 2, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 1 }),
      );
    });

    it('does not allow pendingDays to go below zero', async () => {
      const bal = mockBalance({ pendingDays: 1 });
      const qr = makeQueryRunner(bal);

      await service.releasePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 0 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // commitToUsed
  // ---------------------------------------------------------------------------

  describe('commitToUsed', () => {
    it('moves days from pending to used', async () => {
      const bal = mockBalance({ usedDays: 2, pendingDays: 5 });
      const qr = makeQueryRunner(bal);

      await service.commitToUsed('emp-1', 'loc-1', LeaveType.VACATION, 3, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 2, usedDays: 5 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // restoreFromUsed
  // ---------------------------------------------------------------------------

  describe('restoreFromUsed', () => {
    it('decrements usedDays when cancelling approved request', async () => {
      const bal = mockBalance({ usedDays: 5 });
      const qr = makeQueryRunner(bal);

      await service.restoreFromUsed('emp-1', 'loc-1', LeaveType.VACATION, 3, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ usedDays: 2 }),
      );
    });

    it('clamps usedDays at 0 (defensive)', async () => {
      const bal = mockBalance({ usedDays: 1 });
      const qr = makeQueryRunner(bal);

      await service.restoreFromUsed('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ usedDays: 0 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // processBatchSync
  // ---------------------------------------------------------------------------

  describe('processBatchSync', () => {
    const mockQr = () => {
      const qr = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        manager: {
          findOne: jest.fn(),
          find: jest.fn().mockResolvedValue([]),
          save: jest.fn().mockImplementation((_, e) => Promise.resolve(e)),
          create: jest.fn().mockImplementation((_, d) => Object.assign(new TimeOffBalance(), d)),
        },
      } as unknown as QueryRunner;
      return qr;
    };

    it('updates balances and reports no conflicts on happy path', async () => {
      const bal = mockBalance({ totalDays: 10, usedDays: 2, pendingDays: 0 });
      const qr = mockQr();
      (qr.manager.findOne as jest.Mock).mockResolvedValue(bal);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.processBatchSync({
        entries: [{ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 12, usedDays: 2 }],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.balancesUpdated).toBe(1);
      expect(result.conflicts).toHaveLength(0);
    });

    it('detects conflict when new available < pending', async () => {
      const bal = mockBalance({ totalDays: 15, usedDays: 3, pendingDays: 5 });
      const pendingReq = Object.assign(new TimeOffRequest(), {
        id: 'req-1',
        status: RequestStatus.PENDING,
        daysRequested: 5,
      });

      const qr = mockQr();
      (qr.manager.findOne as jest.Mock).mockResolvedValue(bal);
      (qr.manager.find as jest.Mock).mockResolvedValue([pendingReq]);
      dataSource.createQueryRunner.mockReturnValue(qr);

      // HCM says used is now 12 → available = 15-12-5 = -2 → conflict
      const result = await service.processBatchSync({
        entries: [{ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 12 }],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0].affectedRequestIds).toContain('req-1');
      expect(syncService.log).toHaveBeenCalledWith(
        expect.objectContaining({ conflictsDetected: 1 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // availableDays computed property
  // ---------------------------------------------------------------------------

  describe('TimeOffBalance.availableDays', () => {
    it('computes correctly', () => {
      const bal = mockBalance({ totalDays: 20, usedDays: 5, pendingDays: 3 });
      expect(bal.availableDays).toBe(12);
    });

    it('clamps to 0 when overcommitted', () => {
      const bal = mockBalance({ totalDays: 5, usedDays: 3, pendingDays: 4 });
      expect(bal.availableDays).toBe(0);
    });
  });
});
