import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RequestService } from '../../src/time-off-request/request.service';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { BalanceService } from '../../src/balance/balance.service';
import { HcmService } from '../../src/hcm/hcm.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const makeBalance = (overrides: Partial<TimeOffBalance> = {}): TimeOffBalance => {
  const b = new TimeOffBalance();
  b.id = 'bal-1';
  b.employeeId = 'emp-1';
  b.locationId = 'loc-1';
  b.leaveType = LeaveType.VACATION;
  b.totalDays = 15;
  b.usedDays = 3;
  b.pendingDays = 0;
  // availableDays is a computed getter on the entity class prototype — no override needed
  return Object.assign(b, overrides);
};

const makeRequest = (overrides: Partial<TimeOffRequest> = {}): TimeOffRequest => {
  const r = new TimeOffRequest();
  r.id = 'req-1';
  r.employeeId = 'emp-1';
  r.locationId = 'loc-1';
  r.leaveType = LeaveType.VACATION;
  r.startDate = '2026-06-01';
  r.endDate = '2026-06-05';
  r.daysRequested = 5;
  r.status = RequestStatus.PENDING;
  r.hcmConfirmed = false;
  return Object.assign(r, overrides);
};

const makeQr = (existingRequest?: TimeOffRequest): QueryRunner =>
  ({
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      findOne: jest.fn().mockResolvedValue(existingRequest),
      save: jest.fn().mockImplementation((_, e) => Promise.resolve(e)),
      create: jest.fn().mockImplementation((_, d) => Object.assign(new TimeOffRequest(), d)),
    },
  }) as unknown as QueryRunner;

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('RequestService — unit', () => {
  let service: RequestService;
  let requestRepo: jest.Mocked<Repository<TimeOffRequest>>;
  let balanceService: jest.Mocked<BalanceService>;
  let hcmService: jest.Mocked<HcmService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestService,
        {
          provide: getRepositoryToken(TimeOffRequest),
          useValue: {
            findOne: jest.fn(),
            find: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: BalanceService,
          useValue: {
            getOrSyncBalance: jest.fn(),
            syncFromHcm: jest.fn(),
            reservePendingDays: jest.fn().mockResolvedValue({}),
            releasePendingDays: jest.fn().mockResolvedValue({}),
            commitToUsed: jest.fn().mockResolvedValue({}),
            restoreFromUsed: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: HcmService,
          useValue: {
            getBalance: jest.fn(),
            submitTimeOff: jest.fn(),
            cancelTimeOff: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: { createQueryRunner: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(RequestService);
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    balanceService = module.get(BalanceService);
    hcmService = module.get(HcmService);
    dataSource = module.get(DataSource);
  });

  // ---------------------------------------------------------------------------
  // createRequest
  // ---------------------------------------------------------------------------

  describe('createRequest', () => {
    const createDto = {
      employeeId: 'emp-1',
      locationId: 'loc-1',
      leaveType: LeaveType.VACATION,
      startDate: '2026-06-01',
      endDate: '2026-06-05',
      daysRequested: 5,
    };

    it('creates a request and reserves pending days', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.createRequest(createDto);

      expect(balanceService.reservePendingDays).toHaveBeenCalledWith(
        'emp-1', 'loc-1', LeaveType.VACATION, 5, qr,
      );
      expect(qr.manager.create).toHaveBeenCalledWith(
        TimeOffRequest,
        expect.objectContaining({ status: RequestStatus.PENDING }),
      );
      expect(qr.commitTransaction).toHaveBeenCalled();
    });

    it('rejects when local balance is insufficient (before calling HCM)', async () => {
      balanceService.getOrSyncBalance.mockResolvedValue(
        makeBalance({ totalDays: 5, usedDays: 3, pendingDays: 0 }),
      );

      await expect(service.createRequest(createDto)).rejects.toThrow(BadRequestException);
      expect(hcmService.getBalance).not.toHaveBeenCalled();
    });

    it('syncs from HCM and re-validates when HCM reports lower balance', async () => {
      const staleLocalBalance = makeBalance({ totalDays: 15, usedDays: 3 });
      const syncedBalance = makeBalance({ totalDays: 8, usedDays: 7 }); // only 1 day available

      balanceService.getOrSyncBalance.mockResolvedValue(staleLocalBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 8, usedDays: 7, availableDays: 1,
      });
      balanceService.syncFromHcm.mockResolvedValue(syncedBalance);

      await expect(service.createRequest(createDto)).rejects.toThrow(BadRequestException);
    });

    it('proceeds in degraded mode when HCM is unavailable', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.createRequest(createDto);

      // Still creates the request using local balance
      expect(qr.commitTransaction).toHaveBeenCalled();
    });

    it('throws BadRequestException for invalid dates', async () => {
      await expect(
        service.createRequest({ ...createDto, startDate: 'not-a-date', endDate: '2026-06-05' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when startDate is after endDate', async () => {
      await expect(
        service.createRequest({ ...createDto, startDate: '2026-06-10', endDate: '2026-06-05' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rolls back on reservation failure', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);
      balanceService.reservePendingDays.mockRejectedValue(new BadRequestException('Insufficient'));

      await expect(service.createRequest(createDto)).rejects.toThrow();
      expect(qr.rollbackTransaction).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // getRequest
  // ---------------------------------------------------------------------------

  describe('getRequest', () => {
    it('returns request when found', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest());
      const result = await service.getRequest('req-1');
      expect(result.id).toBe('req-1');
    });

    it('throws NotFoundException when not found', async () => {
      requestRepo.findOne.mockResolvedValue(null);
      await expect(service.getRequest('missing')).rejects.toThrow(NotFoundException);
    });
  });

  // ---------------------------------------------------------------------------
  // approveRequest
  // ---------------------------------------------------------------------------

  describe('approveRequest', () => {
    it('approves request and commits balance on HCM success', async () => {
      const request = makeRequest();
      const balance = makeBalance({ pendingDays: 5 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.submitTimeOff.mockResolvedValue({
        hcmRequestId: 'hcm-123',
        status: 'APPROVED',
        remainingBalance: 7,
      });

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.approveRequest('req-1', {});

      expect(result.status).toBe(RequestStatus.APPROVED);
      expect(result.hcmRequestId).toBe('hcm-123');
      expect(balanceService.commitToUsed).toHaveBeenCalledWith(
        'emp-1', 'loc-1', LeaveType.VACATION, 5, qr,
      );
    });

    it('auto-rejects when HCM returns INSUFFICIENT_BALANCE', async () => {
      const request = makeRequest();
      const balance = makeBalance({ pendingDays: 5 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.submitTimeOff.mockRejectedValue(
        new BadRequestException('HCM error: Insufficient balance'),
      );
      balanceService.syncFromHcm.mockResolvedValue(makeBalance({ totalDays: 3, usedDays: 3 }));

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.approveRequest('req-1', {});

      expect(result.status).toBe(RequestStatus.REJECTED);
      expect(result.managerNote).toContain('Auto-rejected');
    });

    it('throws when trying to approve a non-PENDING request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.APPROVED }));
      await expect(service.approveRequest('req-1', {})).rejects.toThrow(BadRequestException);
    });

    it('auto-rejects when local balance is insufficient at approval time', async () => {
      const request = makeRequest({ daysRequested: 10 });
      const balance = makeBalance({ totalDays: 5, usedDays: 3, pendingDays: 0 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.approveRequest('req-1', {});

      expect(result.status).toBe(RequestStatus.REJECTED);
    });
  });

  // ---------------------------------------------------------------------------
  // rejectRequest
  // ---------------------------------------------------------------------------

  describe('rejectRequest', () => {
    it('rejects and releases pending days', async () => {
      const request = makeRequest();
      requestRepo.findOne.mockResolvedValue(request);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.rejectRequest('req-1', { managerNote: 'Not enough cover' });

      expect(result.status).toBe(RequestStatus.REJECTED);
      expect(balanceService.releasePendingDays).toHaveBeenCalledWith(
        'emp-1', 'loc-1', LeaveType.VACATION, 5, qr,
      );
    });

    it('throws when rejecting a non-PENDING request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.REJECTED }));
      await expect(service.rejectRequest('req-1', {})).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // cancelRequest
  // ---------------------------------------------------------------------------

  describe('cancelRequest', () => {
    it('cancels PENDING request and releases pending days', async () => {
      const request = makeRequest({ status: RequestStatus.PENDING });
      requestRepo.findOne.mockResolvedValue(request);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.cancelRequest('req-1');

      expect(result.status).toBe(RequestStatus.CANCELLED);
      expect(balanceService.releasePendingDays).toHaveBeenCalled();
      expect(hcmService.cancelTimeOff).not.toHaveBeenCalled();
    });

    it('cancels APPROVED request: calls HCM and restores usedDays', async () => {
      const request = makeRequest({ status: RequestStatus.APPROVED, hcmRequestId: 'hcm-abc' });
      requestRepo.findOne.mockResolvedValue(request);
      hcmService.cancelTimeOff.mockResolvedValue(undefined);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.cancelRequest('req-1');

      expect(hcmService.cancelTimeOff).toHaveBeenCalledWith('hcm-abc');
      expect(balanceService.restoreFromUsed).toHaveBeenCalled();
      expect(result.status).toBe(RequestStatus.CANCELLED);
    });

    it('throws when cancelling a REJECTED request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.REJECTED }));
      await expect(service.cancelRequest('req-1')).rejects.toThrow(BadRequestException);
    });

    it('propagates HCM error when cancellation fails', async () => {
      const request = makeRequest({ status: RequestStatus.APPROVED, hcmRequestId: 'hcm-abc' });
      requestRepo.findOne.mockResolvedValue(request);
      hcmService.cancelTimeOff.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await expect(service.cancelRequest('req-1')).rejects.toThrow(ServiceUnavailableException);
    });
  });

  // ---------------------------------------------------------------------------
  // getRequests
  // ---------------------------------------------------------------------------

  describe('getRequests', () => {
    it('returns filtered results', async () => {
      requestRepo.find.mockResolvedValue([makeRequest()]);

      const result = await service.getRequests({ employeeId: 'emp-1', status: RequestStatus.PENDING });

      expect(requestRepo.find).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', status: RequestStatus.PENDING },
        order: { createdAt: 'DESC' },
      });
      expect(result).toHaveLength(1);
    });
  });
});
