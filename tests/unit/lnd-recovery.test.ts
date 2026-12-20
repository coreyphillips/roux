import assert from 'node:assert/strict';
import type {
	IOpeningSnapshot,
	IOpeningTerms
} from '../../src/direct-funding/lnd-opening';
import {
	fundingWindow,
	recoveryState
} from '../../src/direct-funding/lnd-recovery';

const { terms, snapshot, active } = require('./lnd-opening.json') as {
	terms: IOpeningTerms;
	snapshot: IOpeningSnapshot;
	active: IOpeningSnapshot['open']['channels'][number];
};
const pending = {
	...snapshot.pending.pending_open_channels[0],
	confirmation_height: 0,
	confirmations_until_active: 1,
	funding_expiry_blocks: 2016
};
const closed = {
	channel_point: terms.point,
	remote_pubkey: terms.provider,
	chan_id: '0',
	close_type: 'FUNDING_CANCELED',
	settled_balance: String(terms.localBalanceSat),
	capacity: String(terms.capacitySat)
};
const window = { expiryHeight: 2123, requiredConfs: 1 };
const mempool = { output: 'mempool', confirmations: 0 } as const;
const confirmed = { output: 'confirmed', confirmations: 6 } as const;
const empty = { pending_open_channels: [] };
const none = { channels: [] };

describe('Delayed stock LND funding', () => {
	it('requires more than the safety margin plus negotiated confirmation depth', () => {
		assert.deepEqual(fundingWindow(pending, 107), window);
		for (const change of [
			{ funding_expiry_blocks: undefined },
			{ funding_expiry_blocks: 2017 },
			{ funding_expiry_blocks: 145 },
			{ funding_expiry_blocks: 150, confirmations_until_active: 6 },
			{ funding_expiry_blocks: -1 },
			{ confirmations_until_active: undefined },
			{ confirmations_until_active: 0 },
			{ confirmation_height: 107 },
			{ confirmation_height: undefined }
		])
			assert.throws(
				() => fundingWindow({ ...pending, ...change }, 107),
				/window/
			);
		assert.equal(
			fundingWindow({ ...pending, funding_expiry_blocks: 146 }, 107)
				.expiryHeight,
			253
		);
	});
	it('warns before expiry and rejects inconsistent countdowns', () => {
		const state = (remaining: number): ReturnType<typeof recoveryState> =>
			recoveryState(
				terms,
				window,
				1979,
				mempool,
				{
					pending_open_channels: [
						{ ...pending, funding_expiry_blocks: remaining }
					]
				},
				none,
				[]
			);
		assert.equal(state(144), 'expiry-near');
		assert.equal(state(145), 'unresolved');
		assert.equal(
			recoveryState(
				terms,
				window,
				107,
				mempool,
				{ pending_open_channels: [pending] },
				none,
				[]
			),
			'waiting'
		);
	});
	it('requires matching inclusion height and remaining depth before expiry', () => {
		const row = {
			...pending,
			funding_expiry_blocks: 1,
			confirmation_height: 2118,
			confirmations_until_active: 1
		};
		const observe = (
			entry: typeof row,
			confirmations = 5
		): ReturnType<typeof recoveryState> =>
			recoveryState(
				terms,
				{ ...window, requiredConfs: 6 },
				2122,
				{ ...confirmed, confirmations },
				{ pending_open_channels: [entry] },
				none,
				[]
			);
		assert.equal(observe(row), 'expiry-near');
		assert.equal(observe({ ...row, confirmation_height: 2119 }), 'unresolved');
		assert.equal(
			observe({ ...row, confirmations_until_active: 2 }),
			'unresolved'
		);
		assert.equal(
			observe(
				{ ...row, confirmation_height: 2117, confirmations_until_active: 0 },
				6
			),
			'unresolved'
		);
	});
	it('keeps a deadline cancellation unresolved even at greater depth', () => {
		for (const requiredConfs of [1, 6]) {
			const review = { ...window, requiredConfs };
			for (const confirmations of [1, 5, 6, 120]) {
				const height = window.expiryHeight + confirmations - 1;
				const output = { ...confirmed, confirmations };
				assert.equal(
					recoveryState(terms, review, height, output, empty, none, [closed]),
					'unresolved'
				);
				assert.equal(
					recoveryState(
						terms,
						review,
						height,
						output,
						empty,
						{ channels: [active] },
						[]
					),
					confirmations >= requiredConfs ? 'open' : 'unresolved'
				);
			}
		}
	});
	it('distinguishes six confirmations at expiry from first inclusion after expiry', () => {
		const review = { ...window, requiredConfs: 6 };
		for (const [firstHeight, expected] of [
			[2118, 'unresolved'],
			[2123, 'unresolved'],
			[2124, 'confirmed-after-cancellation']
		] as const)
			assert.equal(
				recoveryState(terms, review, firstHeight + 5, confirmed, empty, none, [
					closed
				]),
				expected
			);
		assert.equal(
			recoveryState(
				terms,
				review,
				2123,
				{ output: 'unknown', confirmations: 0 },
				empty,
				none,
				[closed]
			),
			'unresolved'
		);
	});
	it('keeps an unconfirmed cancellation distinct from late inclusion', () => {
		assert.equal(
			recoveryState(terms, window, 2123, mempool, empty, none, [closed]),
			'canceled-unconfirmed'
		);
		assert.equal(
			recoveryState(terms, window, 2129, confirmed, empty, none, [closed]),
			'confirmed-after-cancellation'
		);
		for (const height of [2122, 2123, 2128]) {
			assert.equal(
				recoveryState(terms, window, height, confirmed, empty, none, [closed]),
				'unresolved'
			);
		}
		for (const status of [
			{ ...confirmed, confirmations: 5 },
			{ output: 'unknown' as const, confirmations: 0 }
		]) {
			assert.equal(
				recoveryState(terms, window, 2129, status, empty, none, [closed]),
				'unresolved'
			);
		}
		assert.equal(
			recoveryState(
				terms,
				{ ...window, requiredConfs: 7 },
				2129,
				confirmed,
				empty,
				none,
				[closed]
			),
			'unresolved'
		);
	});
	it('refuses missing, conflicting, activated or unrelated channel histories', () => {
		const state = (rows: (typeof closed)[]): ReturnType<typeof recoveryState> =>
			recoveryState(terms, window, 2129, confirmed, empty, none, rows);
		for (const rows of [
			[],
			[closed, closed],
			[{ ...closed, channel_point: 'another:0' }]
		]) {
			assert.equal(state(rows), 'unresolved');
		}
		for (const change of [
			{ chan_id: '1' },
			{ close_type: 'LOCAL_FORCE_CLOSE' },
			{ capacity: '0' },
			{ remote_pubkey: terms.recipient },
			{ settled_balance: '0' }
		]) {
			assert.equal(state([{ ...closed, ...change }]), 'unresolved');
		}
		assert.equal(
			recoveryState(
				terms,
				window,
				2129,
				confirmed,
				empty,
				{ channels: [active] },
				[]
			),
			'open'
		);
		assert.equal(
			recoveryState(
				terms,
				window,
				2129,
				confirmed,
				empty,
				{ channels: [active] },
				[closed]
			),
			'unresolved'
		);
		assert.equal(
			recoveryState(
				terms,
				window,
				2129,
				confirmed,
				{ pending_open_channels: [pending] },
				none,
				[closed]
			),
			'unresolved'
		);
	});
});
