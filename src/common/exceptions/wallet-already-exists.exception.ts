import { ConflictException } from '@nestjs/common';

export class WalletAlreadyExistsException extends ConflictException {
  constructor() {
    super({
      statusCode: 409,
      code: 'WALLET_ALREADY_EXISTS',
      message: 'Wallet already exists for this player and currency',
    });
  }
}
