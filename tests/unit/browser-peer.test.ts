import { strict as assert } from 'node:assert';
import { BrowserPeerLink } from '../../src/browser/peer';
import { parseNodeUri } from '../../src/uri';

describe('browser peer boundaries', () => {
	it('rejects TCP, insecure WebSockets and missing relay hints before dialing', async () => {
		const link = new BrowserPeerLink({ network: 'mainnet' });
		const pubkey = link.nodeIdHex();
		try {
			for (const address of [
				'example.org:9735',
				'ws://127.0.0.1:9735',
				'iroh:' + 'ab'.repeat(32)
			]) {
				await assert.rejects(
					link.connectNode(parseNodeUri(pubkey + '@' + address)),
					/Use a wss/
				);
			}
			await assert.rejects(
				link.connectPeer(pubkey, '127.0.0.1', 9735),
				/Use connectNode/
			);
		} finally {
			await link.close();
		}
	});
});
