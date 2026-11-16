import { createOrmOptions } from './database/orm-options.js';

// Bun loads .env for local CLI execution; Compose supplies its own environment.
export default createOrmOptions(process.env.DATABASE_URL ?? '', 'migration');
