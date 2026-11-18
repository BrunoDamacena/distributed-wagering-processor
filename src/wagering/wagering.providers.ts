import { RetryReferenceService } from './application/retry-reference.service.js';
import {
  REFERENCE_RETRY_STORE,
  type ReferenceRetryStore,
} from './application/reference-retry-store.js';
import type { Provider } from '@nestjs/common';
import { MikroOrmWagerStore } from './infrastructure/mikro-orm-wager.store.js';
import { WAGER_STORE, type WagerStore } from './application/wager-store.js';
import { ProcessWagerService } from './application/process-wager.service.js';
import { WagerQueryService } from './application/wager-query.service.js';
import { WagerHttpExceptionFilter } from './http/wager-http-exception.filter.js';

export const wageringProviders: Provider[] = [
  MikroOrmWagerStore,
  { provide: REFERENCE_RETRY_STORE, useExisting: MikroOrmWagerStore },
  {
    provide: RetryReferenceService,
    useFactory: (store: ReferenceRetryStore) =>
      new RetryReferenceService(store),
    inject: [REFERENCE_RETRY_STORE],
  },
  { provide: WAGER_STORE, useExisting: MikroOrmWagerStore },
  {
    provide: ProcessWagerService,
    useFactory: (store: WagerStore) => new ProcessWagerService(store),
    inject: [WAGER_STORE],
  },
  {
    provide: WagerQueryService,
    useFactory: (store: WagerStore) => new WagerQueryService(store),
    inject: [WAGER_STORE],
  },
  WagerHttpExceptionFilter,
];
