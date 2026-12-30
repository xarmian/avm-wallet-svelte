import type { Transaction } from 'algosdk';
import type lute from 'lute-connect';
import { BROWSER } from 'esm-env';
import { encodeBase64 } from '../base64.js';
import { BaseWalletAdapter } from './base.js';
import type { WalletAccount, SigningOptions } from './types.js';
import luteIcon from '../icons/lute_icon.png';

type LuteConnect = InstanceType<typeof lute.default>;

// Not instanceof: bytes delivered by the extension can come from another realm.
function isBytes(value: unknown): value is Uint8Array {
	return Object.prototype.toString.call(value) === '[object Uint8Array]';
}

/**
 * Lute Wallet adapter.
 * Requires genesis ID for connection.
 */
export class LuteWalletAdapter extends BaseWalletAdapter {
	readonly id = 'lute' as const;
	readonly name = 'Lute Wallet';
	readonly icon = luteIcon;
	readonly supportsAuth = true;

	private wallet: LuteConnect | null = null;

	protected async onInitialize(): Promise<void> {
		if (!BROWSER) return;

		const { default: sdk } = await import('lute-connect');
		// A bundler hands over the class itself; Node, and the package's types, wrap it in a module.
		const LuteConnect = sdk.default ?? (sdk as unknown as typeof sdk.default);
		this.wallet = new LuteConnect('avm-wallet-svelte');
	}

	async connect(): Promise<WalletAccount[]> {
		if (!BROWSER) {
			throw new Error('Lute is only available in browser environments');
		}

		if (!this.wallet) {
			await this.onInitialize();
		}

		if (!this.wallet) {
			throw new Error('Failed to initialize Lute wallet');
		}

		const config = this.requireConfig();

		const addresses = await this.wallet.connect(config.genesisId);

		const accounts = addresses.map((address) => ({ address }));
		this.hold(accounts);
		return accounts;
	}

	async reconnect(saved: WalletAccount[] = []): Promise<WalletAccount[] | null> {
		// Lute has no session to restore: it can sign for any account the user connected before.
		this.hold(saved);
		return this._accounts.length > 0 ? this._accounts : null;
	}

	/** Adds accounts to those held. Lute keeps no list per site, so earlier ones stay usable. */
	private hold(accounts: WalletAccount[]): void {
		const held = new Set(this._accounts.map((a) => a.address));
		this.setConnected([...this._accounts, ...accounts.filter((a) => !held.has(a.address))]);
	}

	async disconnect(): Promise<void> {
		// Lute keeps no session to end.
		this.clearConnected();
	}

	async signTransactions(
		transactions: Transaction[][],
		_options?: SigningOptions
	): Promise<Uint8Array[]> {
		if (!BROWSER) {
			throw new Error('Lute is only available in browser environments');
		}

		if (!this.wallet) {
			throw new Error('Lute wallet not initialized');
		}

		// Flatten and encode transactions as base64
		const txns = transactions.flat().map((txn) => ({
			txn: encodeBase64(txn.toByte())
		}));

		const result: Array<Uint8Array | { blob?: Uint8Array } | null | undefined> =
			await this.wallet.signTxns(txns);

		// lute-connect resolves with the signed transaction bytes themselves (null for an
		// entry it did not sign). Older wallet builds wrapped each entry as { blob }.
		// A missing entry becomes empty bytes, which the signer refuses.
		return result.map((entry) => {
			if (isBytes(entry)) return entry;
			if (entry && isBytes(entry.blob)) return entry.blob;
			return new Uint8Array(0);
		});
	}
}

/**
 * Factory function for creating Lute adapter instances.
 */
export function createLuteAdapter(): LuteWalletAdapter {
	return new LuteWalletAdapter();
}
