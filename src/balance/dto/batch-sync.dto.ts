import {
  IsArray,
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { LeaveType } from '../../common/enums/leave-type.enum';

export class BatchSyncEntryDto {
  @IsString()
  @IsNotEmpty()
  employeeId: string;

  @IsString()
  @IsNotEmpty()
  locationId: string;

  @IsEnum(LeaveType)
  leaveType: LeaveType;

  @IsNumber()
  @Min(0)
  totalDays: number;

  @IsNumber()
  @Min(0)
  usedDays: number;
}

export class BatchSyncDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BatchSyncEntryDto)
  entries: BatchSyncEntryDto[];

  @IsDateString()
  generatedAt: string;

  @IsString()
  @IsNotEmpty()
  source: string;
}
