import type { Provider } from '@nestjs/common';
import {
  RECONCILIATION_READER,
  type ReconciliationReader,
} from './application/reconciliation-reader.js';
import { ReconcileWalletService } from './application/reconcile-wallet.service.js';
import { MikroOrmReconciliationReader } from './infrastructure/mikro-orm-reconciliation.reader.js';

export const reconciliationProviders: Provider[] = [
  MikroOrmReconciliationReader,
  { provide: RECONCILIATION_READER, useExisting: MikroOrmReconciliationReader },
  {
    provide: ReconcileWalletService,
    useFactory: (reader: ReconciliationReader) =>
      new ReconcileWalletService(reader),
    inject: [RECONCILIATION_READER],
  },
];
