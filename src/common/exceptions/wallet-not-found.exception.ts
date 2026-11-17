import { NotFoundException } from '@nestjs/common';

export class WalletNotFoundException extends NotFoundException {
  constructor() {
    super({
      statusCode: 404,
      code: 'WALLET_NOT_FOUND',
      message: 'Wallet not found',
    });
  }
}
