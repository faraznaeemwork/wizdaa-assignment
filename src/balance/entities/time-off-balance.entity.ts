import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  VersionColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Unique,
  Index,
} from 'typeorm';
import { LeaveType } from '../../common/enums/leave-type.enum';

/**
 * Shadow balance record. ExampleHR maintains this as a local cache of
 * what HCM has told us, plus a `pendingDays` reservation for requests
 * that are PENDING approval (not yet deducted from HCM).
 *
 * availableDays = totalDays - usedDays - pendingDays  (computed, not stored)
 */
@Entity('time_off_balances')
@Unique(['employeeId', 'locationId', 'leaveType'])
@Index(['employeeId', 'locationId'])
export class TimeOffBalance {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  employeeId: string;

  @Column({ type: 'varchar' })
  locationId: string;

  @Column({ type: 'varchar', enum: LeaveType })
  leaveType: LeaveType;

  /** Total days granted (source: HCM). Updated on every sync. */
  @Column({ type: 'real', default: 0 })
  totalDays: number;

  /** Days already consumed (confirmed by HCM approval). Updated on approve or batch sync. */
  @Column({ type: 'real', default: 0 })
  usedDays: number;

  /**
   * Days reserved for PENDING requests.
   * Incremented on request creation, decremented on reject/cancel.
   * Moved to usedDays on approval.
   */
  @Column({ type: 'real', default: 0 })
  pendingDays: number;

  /** Last raw totalDays value received from HCM (used to detect drift). */
  @Column({ type: 'real', nullable: true })
  lastHcmTotalDays: number;

  /** Timestamp of the last successful sync from HCM. */
  @Column({ type: 'datetime', nullable: true })
  lastSyncedAt: Date;

  /**
   * Optimistic lock version. Prevents concurrent request creation
   * from double-booking the same days.
   */
  @VersionColumn()
  version: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  get availableDays(): number {
    return Math.max(0, this.totalDays - this.usedDays - this.pendingDays);
  }
}
