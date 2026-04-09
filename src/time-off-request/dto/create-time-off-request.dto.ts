import {
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { LeaveType } from '../../common/enums/leave-type.enum';

export class CreateTimeOffRequestDto {
  @IsString()
  @IsNotEmpty()
  employeeId: string;

  @IsString()
  @IsNotEmpty()
  locationId: string;

  @IsEnum(LeaveType)
  leaveType: LeaveType;

  /** ISO date string: YYYY-MM-DD */
  @IsDateString()
  startDate: string;

  /** ISO date string: YYYY-MM-DD */
  @IsDateString()
  endDate: string;

  /** Number of leave days requested (calendar/business day calculation is client-side) */
  @IsNumber()
  @Min(0.5)
  daysRequested: number;

  @IsOptional()
  @IsString()
  employeeNote?: string;
}
