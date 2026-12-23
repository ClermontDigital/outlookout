import { chaos } from '../support/dovecot/chaos.ts';
await chaos('basic', (process.env.SEEDS ?? '3,4,5,32').split(',').map(Number));
