import type { ILndRegtestFunding, IOpeningTerms } from '../../../src/lnd';
import { readBackup } from './reader';

export type Session = Pick<
	ILndRegtestFunding,
	'lnd' | 'core' | 'providerSignedHex' | 'receiverCommitmentPoint' | 'evidence'
> &
	Pick<IOpeningTerms, 'point' | 'provider' | 'recipient'> & {
		payerPoint: string;
	};

// Both chain tests use the same locally reviewed fixture terms.
export function openingOptions(
	event: Session,
	requestId: string
): ILndRegtestFunding {
	const {
		recipient,
		provider,
		point,
		payerPoint,
		core,
		lnd,
		receiverCommitmentPoint,
		providerSignedHex,
		evidence
	} = event;
	return {
		core,
		lnd,
		receiverCommitmentPoint,
		providerSignedHex,
		evidence,
		readBackup,
		keys: { start: { funding: 0, payment: 0 }, count: 4 },
		terms: {
			recipient,
			provider,
			point,
			payerPoint,
			requestId,
			capacitySat: 150000,
			localBalanceSat: 100000,
			maxReserveSat: 1500,
			maxMinerFeeSat: 1000,
			expiresAtMs: Date.now() + 60000
		}
	};
}
