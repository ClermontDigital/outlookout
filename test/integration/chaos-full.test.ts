import { chaos } from '../support/dovecot/chaos.ts';
await chaos('full', (process.env.SEEDS ?? '1,2,3,4,5,6').split(',').map(Number));
