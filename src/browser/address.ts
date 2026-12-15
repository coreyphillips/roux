import { address, networks } from 'bitcoinjs-lib';
import { assertNativeSegwit } from '../swaps/verify';
import type { RouxNetwork } from '../types';

/** Display the actual output saved in a swap, including after recovery. */
export function destinationAddress(
	scriptHex: string,
	network: RouxNetwork
): string {
	if (!/^(?:[0-9a-f]{2})+$/i.test(scriptHex)) {
		throw new Error('Invalid destination');
	}
	const script = assertNativeSegwit(Buffer.from(scriptHex, 'hex'));
	return address.fromOutputScript(
		script,
		network === 'mainnet'
			? networks.bitcoin
			: network === 'regtest'
			? networks.regtest
			: networks.testnet
	);
}
