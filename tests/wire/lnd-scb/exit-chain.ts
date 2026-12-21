/** Reconcile publication by exact witness bytes on the isolated txindex miner.
 * An empty mempool or a missing coin is never permission to publish again. */
import assert from 'node:assert/strict';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import type { IWalletDataStorage } from '../../../src/storage';
import { resumeOutpointScan } from '../../../src/direct-funding/lnd-rescan';
import type { ILndRegtestFunding } from '../../../src/lnd';
import { openingEndpoint } from '../../../src/direct-funding/lnd-opening';
import { findOutpointSpends } from '../../../src/direct-funding/lnd-chain';
import { localInfo } from '../../../src/direct-funding/lnd-recovery';
import { checkCancellation } from './archived-opening';
import { Advance, ExitJournal, IBlock } from './exit-journal';

interface IScan {
	store: IWalletDataStorage;
	requestId: string;
}
type Session = Pick<ILndRegtestFunding, 'core' | 'lnd' | 'terms'> & {
	scan?: IScan;
};
type Publish = (hex: string) => Promise<string>;
interface ICoin {
	bestblock: string;
	confirmations: number;
	value: number;
	scriptPubKey: { hex: string };
}
interface ISeen {
	hex: string;
	blockhash?: string;
	confirmations?: number;
}

export type Observed =
	| 'close-mempool'
	| 'immature'
	| 'sweep-mempool'
	| 'recovered';

interface IPin {
	role: 'decision' | 'close' | 'payout';
	block: IBlock;
	tx: Transaction;
}
// A displaced journal block always stops recovery. A fork can also replace
// later records, so check every affected input in one walk of the new branch.
export async function checkRecoveryBlock(
	core: Session['core'],
	tip: IBlock,
	pin: IPin,
	later: readonly IPin[] = [],
	scan?: IScan
): Promise<void> {
	const { block } = pin;
	if (
		block.height <= tip.height &&
		(await core.rpc('getblockhash', [block.height])) === block.hash
	)
		return;
	const watched = [pin, ...later].flatMap(({ tx, role }) => {
		assert.equal(tx.ins.length, role === 'decision' ? 2 : 1);
		return tx.ins.map((input, index) => ({
			point: {
				txid: Buffer.from(input.hash).reverse().toString('hex'),
				vout: input.index
			},
			expected: tx.getId(),
			label:
				role === 'decision'
					? index === 0
						? 'payer input'
						: 'provider input'
					: role + ' spend'
		}));
	});
	const points = watched.map((item) => item.point);
	const spends = scan
		? await resumeOutpointScan(
				core,
				scan.store,
				scan.requestId,
				points,
				block,
				tip
		  )
		: await findOutpointSpends(core, points, tip, block);
	if (!Array.isArray(spends) && spends.missingBlock) {
		const { height, hash } = spends.missingBlock;
		throw new Error('Missing block ' + height + ' ' + hash);
	}
	if (!Array.isArray(spends))
		throw new Error(
			[
				'Scan pending',
				spends.phase,
				spends.cursorHeight,
				spends.restarted ? 'restarted' : 'saved'
			].join(' ')
		);
	for (const { index, txid, confirmations } of spends) {
		const { label, expected } = watched[index];
		if (txid === expected) continue;
		const where =
			confirmations === 0
				? 'in mempool'
				: 'at ' + (tip.height - confirmations + 1) + ' depth ' + confirmations;
		throw new Error('Competing ' + label + ' ' + where + ' ' + txid);
	}
	throw new Error(
		pin.role === 'decision'
			? 'Displaced recovery decision'
			: 'Displaced ' + pin.role + ' block'
	);
}

export async function checkTip(
	session: Session,
	pins: readonly IPin[] = []
): Promise<IBlock> {
	const { core, lnd, terms } = session;
	const info = await core.rpc<{
		chain: string;
		pruned: boolean;
		initialblockdownload: boolean;
		bestblockhash: string;
		blocks: number;
	}>('getblockchaininfo');
	if (!session.scan && info.pruned)
		throw new Error('Pruned recovery requires a read-only scan');
	assert(
		info.chain === 'regtest' &&
			typeof info.pruned === 'boolean' &&
			info.initialblockdownload === false
	);
	const tip = { hash: info.bestblockhash, height: info.blocks };
	for (const [index, pin] of pins.entries())
		await checkRecoveryBlock(
			core,
			tip,
			pin,
			pins.slice(index + 1),
			session.scan
		);
	if (session.scan) throw new Error('No displaced recovery block');
	const tips =
		await core.rpc<{ status: string; hash: string }[]>('getchaintips');
	assert(
		tips.length === 1 &&
			tips[0].status === 'active' &&
			tips[0].hash === tip.hash,
		'Competing chain history'
	);
	assert.equal(
		await localInfo(openingEndpoint(lnd), terms, tip.hash),
		tip.height
	);
	await checkCancellation(session);
	return tip;
}

// The saved witness, mempool membership and active block are separate
// evidence. A node restart can remove one without changing the txid.
export async function locateRecoveryTransaction(
	core: Session['core'],
	tx: Transaction,
	tip: IBlock,
	pin?: IBlock
): Promise<IBlock | undefined> {
	const row = await core.rpc<ISeen | null>('getrawtransaction', [
		tx.getId(),
		1
	]);
	assert(row, 'Missing recovery transaction');
	assert(row.hex === tx.toHex(), 'Different recovery transaction');
	if (row.blockhash === undefined) {
		const ids = await core.rpc<string[]>('getrawmempool');
		assert(
			!pin &&
				(row.confirmations === undefined || row.confirmations === 0) &&
				Array.isArray(ids) &&
				ids.includes(tx.getId()),
			'Missing recovery transaction'
		);
		return;
	}
	const depth = row.confirmations;
	assert(
		depth && Number.isSafeInteger(depth) && depth > 0 && depth <= tip.height,
		'Invalid recovery depth'
	);
	const block = { height: tip.height - depth + 1, hash: row.blockhash };
	assert.equal(
		await core.rpc('getblockhash', [block.height]),
		block.hash,
		'Stale recovery transaction'
	);
	if (pin) assert.deepEqual(block, pin, 'Displaced transaction');
	return block;
}

export async function reconcileExit(
	journal: ExitJournal,
	session: Session,
	fundingHex: string,
	publish: Publish,
	stop: (step: string) => Promise<void>,
	write: Advance,
	unchanged: () => void
): Promise<Observed> {
	const { core } = session;
	const record = journal.record;
	assert(record?.pair);
	const { pair, stage, anchor } = record;
	const funding = Transaction.fromHex(fundingHex);
	const close = Transaction.fromHex(pair.closeHex);
	const sweep = Transaction.fromHex(pair.sweepHex);
	const pins: IPin[] = [{ role: 'decision', block: anchor, tx: funding }];
	if (record.inclusion)
		pins.push({ role: 'close', block: record.inclusion, tx: close });
	if (record.payout)
		pins.push({ role: 'payout', block: record.payout, tx: sweep });
	const tip = await checkTip(session, pins);
	const payout = sweep.ins[0].index;
	assert(
		close.ins.length === 1 &&
			close.ins[0].index === 0 &&
			close.ins[0].hash.equals(funding.getHash())
	);
	assert(
		sweep.ins.length === 1 &&
			sweep.ins[0].hash.equals(close.getHash()) &&
			sweep.ins[0].sequence === 144
	);
	assert(
		close.outs[payout].value === 100000 &&
			sweep.outs.length === 1 &&
			sweep.outs[0].value === 99500
	);
	assert(
		sweep.outs[0].script.equals(
			address.toOutputScript(record.destination, networks.regtest)
		)
	);

	const fresh = async (): Promise<void> => {
		assert.equal(
			await core.rpc('getbestblockhash'),
			tip.hash,
			'Changed recovery tip'
		);
		unchanged();
		journal.check();
	};
	const coin = async (tx: Transaction, n: number): Promise<ICoin | null> => {
		const item = await core.rpc<ICoin | null>('gettxout', [
			tx.getId(),
			n,
			true
		]);
		if (item !== null)
			assert(
				item.bestblock === tip.hash &&
					item.scriptPubKey.hex === tx.outs[n].script.toString('hex') &&
					item.value === tx.outs[n].value / 1e8,
				'Mismatched recovery output'
			);
		return item;
	};
	const seen = (tx: Transaction, pin?: IBlock): Promise<IBlock | undefined> =>
		locateRecoveryTransaction(core, tx, tip, pin);
	const advance: Advance = async (next, fields) => {
		await fresh();
		await write(next, fields);
	};
	const allowed = async (tx: Transaction, expected: boolean): Promise<void> => {
		const [result] = await core.rpc<
			Array<{ allowed: boolean; txid: string; 'reject-reason': string }>
		>('testmempoolaccept', [[tx.toHex()]]);
		assert.equal(result.txid, tx.getId());
		assert.equal(result.allowed, expected);
		if (!expected) assert.match(result['reject-reason'], /non-BIP68-final/i);
	};
	const send = async (
		tx: Transaction,
		kind: 'close' | 'sweep'
	): Promise<void> => {
		await allowed(tx, true);
		await advance(kind === 'close' ? 'publishing-close' : 'publishing-sweep');
		await fresh();
		assert.equal(await publish(tx.toHex()), tx.getId());
		await stop('sent-' + kind);
		await seen(tx);
		await fresh();
	};
	const first = await seen(funding);
	assert(first && anchor.height - first.height + 1 >= 6);
	const opening = await coin(funding, 0);
	if (stage === 'ready') {
		assert(opening && opening.confirmations >= 6, 'Funding already spent');
		await send(close, 'close');
		return 'close-mempool';
	}
	assert(opening === null, 'Unknown close publication');
	const included = await seen(close, record.inclusion);
	const delayed = await coin(close, payout);
	if (!included) {
		assert(stage === 'publishing-close' && delayed?.confirmations === 0);
		await fresh();
		return 'close-mempool';
	}
	assert(included.height > anchor.height);
	const depth = tip.height - included.height + 1;
	if (stage === 'publishing-close' || stage === 'waiting') {
		assert(
			delayed && delayed.confirmations === depth,
			'Delayed output already spent'
		);
		if (stage === 'publishing-close')
			await advance('waiting', { inclusion: included });
		if (depth < pair.delay) {
			await allowed(sweep, false);
			await fresh();
			await stop('immature');
			return 'immature';
		}
		await stop('mature');
		await send(sweep, 'sweep');
		return 'sweep-mempool';
	}
	assert(stage === 'publishing-sweep' || stage === 'complete');
	assert(delayed === null && depth >= pair.delay, 'Unknown sweep publication');
	const paid = await seen(sweep, record.payout);
	const output = await coin(sweep, 0);
	assert(output, 'Missing sweep payout');
	if (!paid) {
		assert(stage === 'publishing-sweep' && output.confirmations === 0);
		await fresh();
		return 'sweep-mempool';
	}
	assert(
		paid.height >= included.height + pair.delay &&
			output.confirmations === tip.height - paid.height + 1
	);
	if (stage === 'publishing-sweep') await advance('complete', { payout: paid });
	await fresh();
	return 'recovered';
}
