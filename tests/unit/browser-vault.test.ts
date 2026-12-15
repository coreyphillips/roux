import { strict as assert } from 'node:assert';
import { isPrivate } from '@bitcoinerlab/secp256k1';
import {
	BrowserVault,
	BrowserVaultError,
	IBrowserVaultOptions,
	IExternalVaultOptions
} from '../../src/browser/vault';

const options: IBrowserVaultOptions = {
	nodeId: '02' + 'ab'.repeat(32),
	provider: '03' + 'cd'.repeat(32),
	network: 'regtest',
	passphrase: 'blue sky near the horizon'
};

const external: IExternalVaultOptions = {
	provider: options.provider,
	network: options.network,
	passphrase: options.passphrase
};

/** Simulate two tabs sharing the same storage area and lock manager. */
class Browser {
	readonly slots = new Map<string, string>();
	private readonly locks = new Set<string>();
	writes: 'ok' | 'quota' | 'discard' = 'ok';
	revoke?: () => void;

	get held(): boolean {
		return this.locks.size > 0;
	}

	get slot(): string | null {
		return this.getItem('roux:browser-vault');
	}

	set slot(value: string | null) {
		if (value === null) this.slots.delete('roux:browser-vault');
		else this.slots.set('roux:browser-vault', value);
	}

	getItem(key: string): string | null {
		return this.slots.get(key) ?? null;
	}

	setItem(key: string, value: string): void {
		if (this.writes === 'quota') throw new Error('full');
		if (this.writes === 'ok') this.slots.set(key, value);
	}

	async request(
		name: string,
		opts: LockOptions,
		callback: LockGrantedCallback
	): Promise<void> {
		assert.deepEqual(opts, { mode: 'exclusive', ifAvailable: true });
		if (this.locks.has(name)) return callback(null);
		this.locks.add(name);
		try {
			const stolen = new Promise<void>((_, reject) => {
				this.revoke = (): void => reject(new Error('stolen'));
			});
			await Promise.race([callback({ name, mode: 'exclusive' }), stolen]);
		} finally {
			this.locks.delete(name);
		}
	}
}

describe('BrowserVault', function () {
	let browser: Browser;
	const globals = ['localStorage', 'navigator', 'location'] as const;
	const original = globals.map((name) =>
		Object.getOwnPropertyDescriptor(globalThis, name)
	);

	beforeEach(function () {
		browser = new Browser();
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: browser
		});
		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: { locks: browser }
		});
	});

	afterEach(function () {
		globals.forEach((name, i) => {
			const descriptor = original[i];
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		});
	});

	it('persists before returning, hides metadata and reopens with the same peer', async function () {
		assert.equal(BrowserVault.exists(), false);
		const vault = await BrowserVault.create(options);
		assert.equal(BrowserVault.exists(), true);
		const peer = vault.peerKey();
		assert(isPrivate(peer));
		vault.peerKey().fill(0);
		assert.deepEqual(vault.peerKey(), peer);
		const ledger = 'payment preimage ' + 'ü'.repeat(80000);
		vault.saveWalletData('swaps:reverse', ledger);
		const first = browser.slot!;
		assert.equal(first, vault.exportBackup());
		assert.equal(JSON.stringify(vault), '{}');
		const payload = Buffer.from(first.split(':')[1], 'base64');
		for (const plain of [
			...Object.values(options),
			'swaps:reverse',
			'payment preimage',
			Buffer.from(peer)
		]) {
			assert(!payload.includes(plain));
		}
		vault.saveWalletData('swaps:reverse', ledger);
		assert.notEqual(browser.slot, first);
		assert.equal(vault.loadWalletData('__proto__'), null);
		vault.saveWalletData('__proto__', 'value');
		await vault.close();
		assert.equal(browser.held, false);
		assert.throws(
			() => vault.loadWalletData('swaps:reverse'),
			BrowserVaultError
		);
		assert.throws(
			() => vault.saveWalletData('swaps:reverse', ''),
			BrowserVaultError
		);
		assert.throws(() => vault.peerKey(), BrowserVaultError);
		assert.equal(BrowserVault.exportBackup(), browser.slot);
		const unlocked = await BrowserVault.open({
			...options,
			provider: options.provider.toUpperCase()
		});
		assert.deepEqual(unlocked.peerKey(), peer);
		assert.equal(unlocked.loadWalletData('swaps:reverse'), ledger);
		assert.equal(unlocked.loadWalletData('__proto__'), 'value');
		await unlocked.close();
	});

	it('does not replace a missing, inaccessible or mismatched ledger', async function () {
		await assert.rejects(BrowserVault.open(options), /No vault/);
		await assert.rejects(
			BrowserVault.create({ ...options, passphrase: 'short' }),
			/12 characters/
		);
		assert.equal(browser.slot, null);
		await (await BrowserVault.create(options)).close();
		const raw = browser.slot!;
		await assert.rejects(BrowserVault.create(options), /already exists/);
		await assert.rejects(BrowserVault.restore(options, raw), /already exists/);
		await assert.rejects(
			BrowserVault.open({ ...options, passphrase: 'wrong passphrase' }),
			/Incorrect passphrase/
		);
		for (const change of [
			{ network: 'mainnet' as const },
			{ nodeId: options.provider },
			{ provider: options.nodeId }
		]) {
			await assert.rejects(
				BrowserVault.open({ ...options, ...change }),
				/original network/
			);
		}
		assert.equal(browser.slot, raw);
		assert.equal(browser.held, false);
	});

	it('authenticates backups before restoring the peer and records into an empty slot', async function () {
		const vault = await BrowserVault.create(options);
		vault.saveWalletData('swaps:submarine', 'refund key');
		const peer = vault.peerKey();
		await vault.close();
		const backup = BrowserVault.exportBackup();
		browser.slot = null;
		const tampered =
			backup.slice(0, 70) + (backup[70] === 'X' ? 'Y' : 'X') + backup.slice(71);
		await assert.rejects(
			BrowserVault.restore(options, ''),
			/Invalid vault format/
		);
		await assert.rejects(
			BrowserVault.restore(options, tampered),
			/damaged vault/
		);
		await assert.rejects(
			BrowserVault.restore({ ...options, nodeId: options.provider }, backup),
			/original network/
		);
		assert.equal(browser.slot, null);
		const restored = await BrowserVault.restore(options, backup);
		assert.equal(restored.loadWalletData('swaps:submarine'), 'refund key');
		assert.equal(browser.slot, backup);
		assert.deepEqual(restored.peerKey(), peer);
		await restored.close();
	});

	it('keeps the last successful data on a quota error or a silently discarded write', async function () {
		browser.writes = 'quota';
		await assert.rejects(BrowserVault.create(options), /Could not save/);
		assert.equal(browser.slot, null);
		browser.writes = 'ok';
		const vault = await BrowserVault.create(options);
		vault.saveWalletData('swap', 'saved');
		const originalRecord = browser.slot;
		for (const mode of ['quota', 'discard'] as const) {
			browser.writes = mode;
			assert.throws(
				() => vault.saveWalletData('swap', 'unsaved'),
				BrowserVaultError
			);
			assert.equal(vault.loadWalletData('swap'), 'saved');
			assert.equal(browser.slot, originalRecord);
		}
		browser.writes = 'ok';
		browser.slot = 'external change';
		assert.throws(() => vault.saveWalletData('swap', 'new'), /changed/);
		assert.throws(() => vault.loadWalletData('swap'), /changed/);
		assert.equal(browser.slot, 'external change');
		await vault.close();
	});

	it('blocks competing tabs and stops writes after losing the lock', async function () {
		const first = BrowserVault.create(options);
		await assert.rejects(BrowserVault.create(options), /another tab/);
		const vault = await first;
		await assert.rejects(BrowserVault.open(options), /another tab/);
		const backup = browser.slot;
		browser.revoke!();
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.throws(
			() => vault.saveWalletData('payment', 'value'),
			/Lost the vault lock/
		);
		assert.equal(browser.slot, backup);
		await vault.close();
	});

	it('keeps external payments independent of connected wallets and other providers', async function () {
		assert.equal(BrowserVault.hasExternal(external), false);
		assert.throws(
			() => BrowserVault.exportExternalBackup(external),
			/No vault/
		);
		const first = await BrowserVault.createExternal(external);
		const upper = { ...external, provider: options.provider.toUpperCase() };
		const other = { ...external, provider: options.nodeId };
		assert.equal(BrowserVault.hasExternal(upper), true);
		assert.equal(BrowserVault.hasExternal(other), false);
		assert.equal(
			BrowserVault.hasExternal({ ...external, network: 'mainnet' }),
			false
		);
		assert.equal(BrowserVault.exists(), false);
		await assert.rejects(BrowserVault.openExternal(upper), /another tab/);
		const second = await BrowserVault.createExternal(other);
		const wallet = await BrowserVault.create(options);
		first.saveWalletData('swap', 'first preimage');
		second.saveWalletData('swap', 'second preimage');
		wallet.saveWalletData('swap', 'node preimage');
		assert.equal(browser.slots.size, 3);
		for (const [name, raw] of browser.slots) {
			assert(!name.includes(options.provider));
			assert(!name.includes(options.network));
			assert(!Buffer.from(raw.split(':')[1], 'base64').includes('preimage'));
		}
		const peer = first.peerKey();
		assert(isPrivate(peer));
		assert.notDeepEqual(peer, second.peerKey());
		assert.notDeepEqual(peer, wallet.peerKey());
		assert.equal(BrowserVault.exportBackup(), wallet.exportBackup());
		assert.equal(
			BrowserVault.exportExternalBackup(upper),
			first.exportBackup()
		);
		assert.equal(
			BrowserVault.exportExternalBackup(other),
			second.exportBackup()
		);
		await first.close();
		await assert.rejects(
			BrowserVault.openExternal({
				...external,
				passphrase: 'incorrect passphrase'
			}),
			/Incorrect passphrase/
		);
		const reopened = await BrowserVault.openExternal(upper);
		assert.deepEqual(reopened.peerKey(), peer);
		assert.equal(reopened.loadWalletData('swap'), 'first preimage');
		assert.equal(second.loadWalletData('swap'), 'second preimage');
		assert.equal(wallet.loadWalletData('swap'), 'node preimage');
		await Promise.all([reopened.close(), second.close(), wallet.close()]);
		assert.equal(browser.held, false);
	});

	it('authenticates external snapshots and never rolls back current recovery data', async function () {
		const vault = await BrowserVault.createExternal(external);
		const old = vault.exportBackup();
		const peer = vault.peerKey();
		vault.saveWalletData('swaps:reverse', 'claim key');
		vault.saveWalletData('swaps:submarine', 'refund key');
		const backup = vault.exportBackup();
		await vault.close();
		await assert.rejects(
			BrowserVault.createExternal(external),
			/already exists/
		);
		await assert.rejects(
			BrowserVault.restoreExternal(external, old),
			/already exists/
		);
		assert.equal(BrowserVault.exportExternalBackup(external), backup);
		browser.slots.clear();
		for (const change of [
			{ network: 'mainnet' as const },
			{ provider: options.nodeId }
		]) {
			await assert.rejects(
				BrowserVault.restoreExternal({ ...external, ...change }, backup),
				/original network/
			);
		}
		await assert.rejects(
			BrowserVault.restore(options, backup),
			/original network/
		);
		assert.equal(browser.slots.size, 0);
		const wallet = await BrowserVault.create(options);
		await assert.rejects(
			BrowserVault.restoreExternal(external, wallet.exportBackup()),
			/original network/
		);
		await wallet.close();
		assert.equal(BrowserVault.hasExternal(external), false);
		const restored = await BrowserVault.restoreExternal(external, backup);
		assert.deepEqual(restored.peerKey(), peer);
		assert.equal(restored.loadWalletData('swaps:reverse'), 'claim key');
		assert.equal(restored.loadWalletData('swaps:submarine'), 'refund key');
		await restored.close();
	});

	it('rejects invalid provider identities and unstable file origins before creating external data', async function () {
		await assert.rejects(
			BrowserVault.createExternal({ ...external, provider: 'invalid' }),
			/provider public key/
		);
		Object.defineProperty(globalThis, 'location', {
			configurable: true,
			value: { protocol: 'file:', origin: 'null' }
		});
		await assert.rejects(
			BrowserVault.createExternal(external),
			/HTTPS or localhost/
		);
		assert.equal(browser.slots.size, 0);
	});

	it('refuses to continue without Web Locks or accessible storage', async function () {
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			get() {
				throw new Error('denied');
			}
		});
		assert.throws(() => BrowserVault.exists(), /storage is unavailable/);
		await assert.rejects(
			BrowserVault.create(options),
			/storage is unavailable/
		);
		assert.equal(browser.held, false);
		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: {}
		});
		await assert.rejects(BrowserVault.create(options), /Web Locks/);
	});
});
