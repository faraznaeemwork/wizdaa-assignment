import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { HcmService } from './hcm.service';

@Module({
  imports: [HttpModule, ConfigModule],
  providers: [HcmService],
  exports: [HcmService],
})
export class HcmModule {}
