import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';
import { LeaveType } from '../../common/enums/leave-type.enum';
import { RequestStatus } from '../../common/enums/request-status.enum';

@Entity('time_off_requests')
@Index(['employeeId', 'status'])
@Index(['employeeId', 'locationId'])
export class TimeOffRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  employeeId: string;

  @Column({ type: 'varchar' })
  locationId: string;

  @Column({ type: 'varchar', enum: LeaveType })
  leaveType: LeaveType;

  /** ISO date string YYYY-MM-DD */
  @Column({ type: 'varchar' })
  startDate: string;

  /** ISO date string YYYY-MM-DD */
  @Column({ type: 'varchar' })
  endDate: string;

  @Column({ type: 'real' })
  daysRequested: number;

  @Column({
    type: 'varchar',
    enum: RequestStatus,
    default: RequestStatus.PENDING,
  })
  status: RequestStatus;

  @Column({ type: 'varchar', nullable: true })
  employeeNote: string;

  @Column({ type: 'varchar', nullable: true })
  managerNote: string | null;

  /**
   * ID returned by HCM when the request was submitted.
   * Null until the request is approved and submitted to HCM.
   */
  @Column({ type: 'varchar', nullable: true })
  hcmRequestId: string | null;

  /** True once HCM has acknowledged this deduction. */
  @Column({ type: 'boolean', default: false })
  hcmConfirmed: boolean;

  /**
   * Set when a batch sync from HCM reveals the available balance may
   * no longer cover this pending request. Requires manager review.
   */
  @Column({ type: 'boolean', default: false })
  requiresReview: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
