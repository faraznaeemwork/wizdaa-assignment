/**
 * Extended lifecycle integration tests.
 * Covers multi-step scenarios and edge cases with real SQLite.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { BadRequestException } from '@nestjs/common';
import { RequestService } from '../../src/time-off-request/request.service';
import { BalanceService } from '../../src/balance/balance.service';
import { SyncService } from '../../src/sync/sync.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { SyncLog } from '../../src/sync/entities/sync-log.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';

describe('Lifecycle — extended integration', () => {
  let module: TestingModule;
  let requestService: RequestService;
  let balanceService: BalanceService;
  let balanceRepo: Repository<TimeOffBalance>;
  let requestRepo: Repository<TimeOffRequest>;
  let dataSource: DataSource;
  let hcmService: jest.Mocked<HcmService>;

  const seedBalance = (overrides: Partial<TimeOffBalance> = {}) =>
    balanceRepo.save(
      balanceRepo.create({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        leaveType: LeaveType.VACATION,
        totalDays: 20,
        usedDays: 0,
        pendingDays: 0,
        ...overrides,
      }),
    );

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
        RequestService,
        BalanceService,
        SyncService,
        {
          provide: HcmService,
          useValue: {
            getBalance: jest.fn(),
            submitTimeOff: jest.fn(),
            cancelTimeOff: jest.fn(),
          },
        },
      ],
    }).compile();

    requestService = module.get(RequestService);
    balanceService = module.get(BalanceService);
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    dataSource = module.get(DataSource);
    hcmService = module.get(HcmService);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM time_off_requests');
    await dataSource.query('DELETE FROM time_off_balances');
    await dataSource.query('DELETE FROM sync_logs');
    jest.clearAllMocks();

    hcmService.getBalance.mockResolvedValue({
      employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
      totalDays: 20, usedDays: 0, availableDays: 20,
    });
    hcmService.submitTimeOff.mockResolvedValue({
      hcmRequestId: 'hcm-1', status: 'APPROVED', remainingBalance: 15,
    });
    hcmService.cancelTimeOff.mockResolvedValue(undefined);
  });

  // ---------------------------------------------------------------------------
  // Multiple requests for one employee
  // ---------------------------------------------------------------------------

  describe('Multiple sequential requests', () => {
    it('allows two separate requests that together use all available days', async () => {
      await seedBalance({ totalDays: 10, usedDays: 0, pendingDays: 0 });

      const req1 = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });
      const req2 = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-05', daysRequested: 5,
      });

      expect(req1.status).toBe(RequestStatus.PENDING);
      expect(req2.status).toBe(RequestStatus.PENDING);

      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      expect(bal!.pendingDays).toBe(10);
      expect(bal!.availableDays).toBe(0);
    });

    it('rejects the third request when no days remain after two', async () => {
      await seedBalance({ totalDays: 8, usedDays: 0, pendingDays: 0 });

      await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-03', daysRequested: 4,
      });
      await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-04', daysRequested: 4,
      });

      await expect(
        requestService.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: '2026-08-01', endDate: '2026-08-01', daysRequested: 1,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // Approve then cancel flow
  // ---------------------------------------------------------------------------

  describe('Multiple approve → cancel cycles', () => {
    it('balance fully recovers after two approve→cancel cycles', async () => {
      await seedBalance({ totalDays: 10, usedDays: 0, pendingDays: 0 });

      for (let i = 0; i < 2; i++) {
        hcmService.submitTimeOff.mockResolvedValueOnce({
          hcmRequestId: `hcm-cycle-${i}`, status: 'APPROVED', remainingBalance: 5,
        });

        const req = await requestService.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: `2026-0${6 + i}-01`, endDate: `2026-0${6 + i}-05`, daysRequested: 5,
        });
        await requestService.approveRequest(req.id, {});
        await requestService.cancelRequest(req.id);
      }

      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      expect(bal!.usedDays).toBe(0);
      expect(bal!.pendingDays).toBe(0);
      expect(bal!.availableDays).toBe(10);
    });
  });

  // ---------------------------------------------------------------------------
  // Different leave types
  // ---------------------------------------------------------------------------

  describe('Different leave types are independent', () => {
    it('VACATION and SICK balances are tracked separately', async () => {
      await balanceRepo.save([
        balanceRepo.create({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 0, pendingDays: 0 }),
        balanceRepo.create({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.SICK, totalDays: 5, usedDays: 0, pendingDays: 0 }),
      ]);

      hcmService.getBalance.mockImplementation(async (_, __, leaveType) => ({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType,
        totalDays: leaveType === LeaveType.VACATION ? 10 : 5,
        usedDays: 0, availableDays: leaveType === LeaveType.VACATION ? 10 : 5,
      }));

      await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });
      await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.SICK,
        startDate: '2026-07-01', endDate: '2026-07-03', daysRequested: 3,
      });

      const vacBal = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      const sickBal = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.SICK } });

      expect(vacBal!.pendingDays).toBe(5);
      expect(sickBal!.pendingDays).toBe(3);
    });
  });

  // ---------------------------------------------------------------------------
  // Batch sync followed by request creation
  // ---------------------------------------------------------------------------

  describe('Batch sync → request creation', () => {
    it('allows request after batch sync increases available days', async () => {
      await seedBalance({ totalDays: 5, usedDays: 5, pendingDays: 0 }); // 0 available

      // Batch sync: HCM grants more days
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 5 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'HCM_bonus',
      });

      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 5, availableDays: 10,
      });

      const req = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      expect(req.status).toBe(RequestStatus.PENDING);
    });

    it('rejects request after batch sync reduces available days below requested', async () => {
      await seedBalance({ totalDays: 20, usedDays: 0, pendingDays: 0 });

      // Batch sync: HCM corrects used days
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 8 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'HCM_correction',
      });

      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 10, usedDays: 8, availableDays: 2,
      });

      await expect(
        requestService.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // Balance state across reject→create sequences
  // ---------------------------------------------------------------------------

  describe('Reject releases days for future requests', () => {
    it('rejected request frees up balance for a new request', async () => {
      await seedBalance({ totalDays: 5, usedDays: 0, pendingDays: 0 });

      const req1 = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      // At this point all 5 days are reserved as pending
      await expect(
        requestService.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: '2026-07-01', endDate: '2026-07-05', daysRequested: 3,
        }),
      ).rejects.toThrow(BadRequestException);

      // Reject the first request
      await requestService.rejectRequest(req1.id, {});

      // Now 5 days available again — should succeed
      const req2 = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-03', daysRequested: 3,
      });

      expect(req2.status).toBe(RequestStatus.PENDING);

      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      expect(bal!.pendingDays).toBe(3);
    });
  });

  // ---------------------------------------------------------------------------
  // requiresReview flag after batch conflict
  // ---------------------------------------------------------------------------

  describe('requiresReview flag', () => {
    it('pending request is flagged for review after batch conflict', async () => {
      await seedBalance({ totalDays: 15, usedDays: 3, pendingDays: 0 });

      const req = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-07', daysRequested: 7,
      });

      expect(req.requiresReview).toBeFalsy();

      // HCM batch makes used = 13, so available = 15-13-7 = -5 → conflict
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 13 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'HCM_correction',
      });

      const flagged = await requestRepo.findOne({ where: { id: req.id } });
      expect(flagged!.requiresReview).toBe(true);
    });

    it('non-conflicting batch does not flag requests for review', async () => {
      await seedBalance({ totalDays: 15, usedDays: 3, pendingDays: 0 });

      const req = await requestService.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      // Batch that keeps available > 0
      await balanceService.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 5 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'HCM_normal',
      });

      const updated = await requestRepo.findOne({ where: { id: req.id } });
      expect(updated!.requiresReview).toBeFalsy();
    });
  });
});
