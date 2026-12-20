import assert from 'node:assert/strict';
import { checkInclusion } from '../wire/lnd-scb/archived-opening';

describe('Independent recovery depth for a canceled stock LND opening', () => {
	const status = { height: 2128, confirmations: 6, expiryHeight: 2123 };
	it('accepts matching first inclusion at or beyond the deadline', () => {
		assert.equal(checkInclusion(2123, 6, status), 2123);
		assert.equal(checkInclusion(0, 1, { ...status, height: 2129 }), 2124);
	});
	it('refuses earlier inclusion or a different recorded inclusion height', () => {
		assert.throws(
			() => checkInclusion(0, 1, { ...status, confirmations: 7 }),
			/predates/
		);
		assert.throws(() => checkInclusion(2124, 1, status), /archived height/);
	});
	it('retains six confirmations even when LND requested one', () => {
		for (const confirmations of [0, 1, 5, 5.5, NaN]) {
			assert.throws(
				() => checkInclusion(0, 1, { ...status, confirmations }),
				/depth/
			);
		}
		for (const required of [0, -1, 1.5, 7, NaN])
			assert.throws(() => checkInclusion(0, required, status));
	});
});
