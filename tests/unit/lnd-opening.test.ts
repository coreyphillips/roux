import { expect } from 'chai';
import { Transaction } from 'bitcoinjs-lib';
import {
	inspectOpening,
	IOpeningEvidence,
	IOpeningSnapshot,
	IOpeningTerms
} from '../../src/direct-funding/lnd-opening';

// Captured on a disposable Bitcoin regtest chain using LND v0.21.0-beta.
// The signature came from funding_signed before either input was signed.
const fixture = require('./lnd-opening.json') as {
	terms: IOpeningTerms;
	evidence: IOpeningEvidence;
	snapshot: IOpeningSnapshot;
	active: IOpeningSnapshot['open']['channels'][number];
};
const indices = { funding: 0, payment: 0 };

describe('LND receiver opening observation', () => {
	const read = ({
		terms,
		evidence,
		snapshot
	}: typeof fixture): ReturnType<typeof inspectOpening> =>
		inspectOpening(terms, evidence, indices, snapshot);
	const active = (): typeof fixture => {
		const sample = structuredClone(fixture);
		sample.snapshot.pending.pending_open_channels = [];
		sample.snapshot.open.channels.push(sample.active);
		return sample;
	};
	it('matches a pending and then active channel to the same signed payout', () => {
		const facts = {
			point: fixture.terms.point,
			localBalanceSat: 100000,
			reserveSat: 1500
		};
		expect(read(fixture)).to.deep.equal({ ...facts, state: 'pending' });
		expect(read(active())).to.deep.equal({ ...facts, state: 'active' });
	});
	it('requires the receiving node, network, sync, peer and incoming direction', () => {
		const sample = structuredClone(fixture);
		const row = sample.snapshot.pending.pending_open_channels[0].channel;
		const info = sample.snapshot.info;
		info.chains[0].network = 'mainnet';
		expect(() => read(sample)).to.throw('regtest');
		info.chains[0].network = 'regtest';
		info.synced_to_chain = false;
		expect(() => read(sample)).to.throw('synced');
		info.synced_to_chain = true;
		info.identity_pubkey = sample.terms.provider;
		expect(() => read(sample)).to.throw('receiver');
		info.identity_pubkey = sample.terms.recipient;
		row.remote_node_pub = sample.terms.recipient;
		expect(() => read(sample)).to.throw('pending');
		row.remote_node_pub = sample.terms.provider;
		row.initiator = 'INITIATOR_LOCAL';
		expect(() => read(sample)).to.throw('pending');
	});
	it('rejects absent and overlapping observations', () => {
		const sample = structuredClone(fixture);
		sample.snapshot.open.channels.push(sample.active);
		expect(() => read(sample)).to.throw('ambiguous');
		sample.snapshot.open.channels = [];
		sample.snapshot.pending.pending_open_channels = [];
		expect(() => read(sample)).to.throw('Missing');
	});
	it('requires an exact balance, bounded reserve and supported channel type', () => {
		const sample = structuredClone(fixture);
		const row = sample.snapshot.pending.pending_open_channels[0].channel;
		for (const value of ['01', '1501', '-1', '1.5']) {
			row.local_chan_reserve_sat = value;
			expect(() => read(sample)).to.throw('reserve');
		}
		row.local_chan_reserve_sat = '1500';
		row.local_balance = '99999';
		expect(() => read(sample)).to.throw('terms');
		row.local_balance = '100000';
		row.commitment_type = 'SIMPLE_TAPROOT';
		expect(() => read(sample)).to.throw('terms');
	});
	it('rejects inactive, zero-conf and changed active channels', () => {
		for (const delta of [
			{ active: false },
			{ zero_conf: true },
			{ push_amount_sat: '0' },
			{ initiator: true },
			{ chan_status_flags: 'Closing' }
		]) {
			const sample = active();
			Object.assign(sample.active, delta);
			expect(() => read(sample)).to.throw('active');
		}
	});
	it('checks both wallet keys and their separate derivation locators', () => {
		const { terms, evidence, snapshot } = fixture;
		expect(() =>
			inspectOpening(terms, evidence, { funding: 1, payment: 0 }, snapshot)
		).to.throw('locator');
		expect(() =>
			inspectOpening(terms, evidence, { funding: 0, payment: -1 }, snapshot)
		).to.throw('index');
		const sample = structuredClone(fixture);
		sample.snapshot.paymentKey.raw_key_bytes =
			snapshot.fundingKey.raw_key_bytes;
		expect(() => read(sample)).to.throw('payout');
		sample.snapshot.fundingKey.raw_key_bytes =
			snapshot.paymentKey.raw_key_bytes;
		expect(() => read(sample)).to.throw('funding output');
	});
	it('rejects the wrong script even when the pending outpoint agrees', () => {
		const sample = structuredClone(fixture);
		const tx = Transaction.fromHex(sample.evidence.fundingHex);
		tx.outs[0].script[2] ^= 1;
		sample.evidence.fundingHex = tx.toHex();
		sample.terms.point = tx.getId() + ':0';
		sample.snapshot.pending.pending_open_channels[0].channel.channel_point =
			sample.terms.point;
		expect(() => read(sample)).to.throw('funding output');
	});
	it('requires the signed commitment to spend this output', () => {
		const sample = structuredClone(fixture);
		const tx = Transaction.fromHex(sample.evidence.commitmentHex);
		tx.ins[0].index = 1;
		sample.evidence.commitmentHex = tx.toHex();
		expect(() => read(sample)).to.throw('another output');
		tx.ins[0].index = 0;
		tx.outs[3].value--;
		sample.evidence.commitmentHex = tx.toHex();
		expect(() => read(sample)).to.throw('signature');
	});
	it('rejects a locally reported amount different from the signed payout', () => {
		const sample = structuredClone(fixture);
		sample.terms.localBalanceSat++;
		sample.snapshot.pending.pending_open_channels[0].channel.local_balance =
			'100001';
		expect(() => read(sample)).to.throw('payout');
	});
	it('requires the exact signature and canonical unsigned transactions', () => {
		const sample = structuredClone(fixture);
		sample.evidence.fundingSignedHex += '00';
		expect(() => read(sample)).to.throw('encoding');
		sample.evidence.fundingSignedHex = '00'.repeat(64);
		expect(() => read(sample)).to.throw('signature');
		sample.evidence.fundingHex += 'aa';
		expect(() => read(sample)).to.throw();
	});
});
