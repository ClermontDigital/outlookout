import { chaos } from '../support/dovecot/chaos.ts';
await chaos('full', (process.env.SEEDS ?? '1,2,5,8').split(',').map(Number));
