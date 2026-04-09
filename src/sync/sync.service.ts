import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SyncLog, SyncStatus, SyncType } from './entities/sync-log.entity';

interface LogPayload {
  syncType: SyncType;
  triggeredBy: string;
  balancesUpdated: number;
  conflictsDetected: number;
  conflictDetails?: string | null;
  errorMessage?: string | null;
  failed?: boolean;
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    @InjectRepository(SyncLog)
    private readonly syncLogRepo: Repository<SyncLog>,
  ) {}

  async log(payload: LogPayload): Promise<SyncLog> {
    const entry = new SyncLog();
    entry.syncType = payload.syncType;
    entry.triggeredBy = payload.triggeredBy;
    entry.status = payload.failed
      ? SyncStatus.FAILED
      : payload.conflictsDetected > 0
        ? SyncStatus.PARTIAL
        : SyncStatus.SUCCESS;
    entry.balancesUpdated = payload.balancesUpdated;
    entry.conflictsDetected = payload.conflictsDetected;
    entry.conflictDetails = payload.conflictDetails ?? null;
    entry.errorMessage = payload.errorMessage ?? null;
    entry.completedAt = new Date();

    return this.syncLogRepo.save(entry);
  }

  async getLogs(limit = 50): Promise<SyncLog[]> {
    return this.syncLogRepo.find({
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }
}
