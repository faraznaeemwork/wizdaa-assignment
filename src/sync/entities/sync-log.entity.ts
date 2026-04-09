import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
} from 'typeorm';

export enum SyncType {
  REALTIME_PULL = 'REALTIME_PULL',
  BATCH_PUSH = 'BATCH_PUSH',
  MANUAL = 'MANUAL',
}

export enum SyncStatus {
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  PARTIAL = 'PARTIAL',
}

@Entity('sync_logs')
export class SyncLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', enum: SyncType })
  syncType: SyncType;

  @Column({ type: 'varchar', default: 'system' })
  triggeredBy: string;

  @Column({ type: 'varchar', enum: SyncStatus })
  status: SyncStatus;

  @Column({ type: 'integer', default: 0 })
  balancesUpdated: number;

  @Column({ type: 'integer', default: 0 })
  conflictsDetected: number;

  /** JSON array of conflict descriptions */
  @Column({ type: 'text', nullable: true })
  conflictDetails: string | null;

  @Column({ type: 'text', nullable: true })
  errorMessage: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @Column({ type: 'datetime', nullable: true })
  completedAt: Date;
}
