import { expect } from 'chai';
import { IOpeningEvidence, observeLndOpening } from '../../src/lnd';

interface IObservation {
	phase: 'pending' | 'active';
	lnd: Parameters<typeof observeLndOpening>[0];
	recipient: string;
	provider: string;
	point: string;
	evidence: IOpeningEvidence;
}

describe('External funding to a stock LND recipient', function () {
	this.timeout(150_000);
	it('observes the signed allocation before signing and after confirmation', async function () {
		if (process.env.ROUX_LND_OPENING_REGTEST !== '1') return this.skip();
		// The opt-in run requires the Beignet source checkout with the live
		// harness. The published package omits test sources.
		const {
			runExternalFundingRegtest
		} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
		const phases: string[] = [];
		await runExternalFundingRegtest(
			async (event: IObservation): Promise<void> => {
				const { phase, lnd, recipient, provider, point, evidence } = event;
				// Only the first open of a fresh disposable node uses these indices.
				const result = await observeLndOpening(
					lnd,
					{
						recipient,
						provider,
						point,
						capacitySat: 150000,
						localBalanceSat: 100000,
						maxReserveSat: 1500
					},
					evidence,
					{ funding: 0, payment: 0 }
				);
				expect(result).to.deep.equal({
					state: phase,
					point,
					localBalanceSat: 100000,
					reserveSat: 1500
				});
				phases.push(phase);
			}
		);
		expect(phases).to.deep.equal(['pending', 'active']);
	});
});
