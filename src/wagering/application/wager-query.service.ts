import type { WagerStore } from './wager-store.js';
import {
  WagerApplicationError,
  WagerApplicationErrorCode,
} from './wager-application-error.js';
import { transactionView } from './wager-result.js';

export class WagerQueryService {
  constructor(private readonly store: WagerStore) {}
  async byId(id: string) {
    const tx = await this.store.findById(id);
    if (!tx)
      throw new WagerApplicationError(
        WagerApplicationErrorCode.TransactionNotFound,
      );
    return transactionView(tx);
  }
  async byExternal(providerId: string, externalId: string) {
    const tx = await this.store.findByExternal(providerId, externalId);
    if (!tx)
      throw new WagerApplicationError(
        WagerApplicationErrorCode.TransactionNotFound,
      );
    return transactionView(tx);
  }
}
