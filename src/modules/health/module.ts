import { Module, type DynamicModule } from '@nestjs/common';
import { HealthController, readiness } from './routes.js';

@Module({})
export class HealthModule {
  static register(check: () => Promise<boolean>): DynamicModule {
    return {
      module: HealthModule,
      controllers: [HealthController],
      providers: [{ provide: readiness, useValue: check }]
    };
  }
}
