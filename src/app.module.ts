import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import configuration from './config/configuration';
import { TimeOffBalance } from './balance/entities/time-off-balance.entity';
import { TimeOffRequest } from './time-off-request/entities/time-off-request.entity';
import { SyncLog } from './sync/entities/sync-log.entity';
import { BalanceModule } from './balance/balance.module';
import { RequestModule } from './time-off-request/request.module';
import { SyncModule } from './sync/sync.module';
import { HcmModule } from './hcm/hcm.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'sqlite',
        database: config.get<string>('database.path'),
        entities: [TimeOffBalance, TimeOffRequest, SyncLog],
        synchronize: true,
        logging: config.get<string>('nodeEnv') === 'development',
      }),
    }),
    HcmModule,
    SyncModule,
    BalanceModule,
    RequestModule,
  ],
})
export class AppModule {}
