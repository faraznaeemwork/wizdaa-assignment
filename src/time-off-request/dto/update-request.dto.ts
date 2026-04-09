import { IsOptional, IsString } from 'class-validator';

export class ApproveRejectRequestDto {
  @IsOptional()
  @IsString()
  managerNote?: string;
}
