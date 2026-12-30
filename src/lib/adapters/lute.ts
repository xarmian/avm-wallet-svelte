import type { Transaction } from 'algosdk';
import type lute from 'lute-connect';
import { BROWSER } from 'esm-env';
import { encodeBase64 } from '../base64.js';
import { BaseWalletAdapter } from './base.js';
import type { WalletAccount, SigningOptions } from './types.js';
import luteIcon from '../icons/lute_icon.png';

type LuteConnect = InstanceType<typeof lute.default>;

// Names both the window opened here and the one lute-connect opens. They must match, so that
// lute.app loads in the window opened here, which is the one watched for closing.
const WINDOW_NAME = 'avm-wallet-svelte';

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
		this.wallet = new LuteConnect(WINDOW_NAME);
	}

	/**
	 * Call the SDK. Without the extension it waits for a message from the Lute window, which
	 * never comes if the browser blocks that window or the user closes it.
	 */
	private async request<T>(call: () => Promise<T>): Promise<T> {
		if ((window as { lute?: unknown }).lute) return call();

		// Same size and position as lute-connect uses.
		const features = `width=500,height=750,left=${100 + window.screenX},top=${100 + window.screenY}`;
		const win = window.open('', WINDOW_NAME, features);
		if (!win) {
			throw new Error(
				'Your browser blocked the Lute window. Allow pop-ups for this site and try again.'
			);
		}

		let timer: ReturnType<typeof setInterval> | undefined;
		const closed = new Promise<never>((_, reject) => {
			let closedChecks = 0;
			timer = setInterval(() => {
				closedChecks = win.closed ? closedChecks + 1 : 0;
				// Lute answers and then closes, so give an answer one more check to arrive.
				if (closedChecks < 2) return;
				const message = 'The Lute window was closed before the request was approved.';
				// The code lute-connect uses when the user rejects a request.
				reject(Object.assign(new Error(message), { code: 4100 }));
			}, 500);
		});
		try {
			return await Promise.race([call(), closed]);
		} finally {
			clearInterval(timer);
		}
	}

	async connect(): Promise<WalletAccount[]> {
		if (!BROWSER) {
			throw new Error('Lute is only available in browser environments');
		}

		if (!this.wallet) {
			await this.onInitialize();
		}

		const wallet = this.wallet;
		if (!wallet) {
			throw new Error('Failed to initialize Lute wallet');
		}

		const config = this.requireConfig();

		const addresses = await this.request(() => wallet.connect(config.genesisId));

		const accounts = addresses.map((address) => ({ address }));
		// Lute keeps no list per site, so accounts connected before stay usable.
		const added = new Set(addresses);
		this.setConnected([...this._accounts.filter((a) => !added.has(a.address)), ...accounts]);
		return accounts;
	}

	async reconnect(saved = this._accounts): Promise<WalletAccount[] | null> {
		// Lute has no session to restore: it can sign for any account the user connected before.
		this.setConnected(saved);
		return saved.length > 0 ? saved : null;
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

		const wallet = this.wallet;
		if (!wallet) {
			throw new Error('Lute wallet not initialized');
		}

		// Flatten and encode transactions as base64
		const txns = transactions.flat().map((txn) => ({
			txn: encodeBase64(txn.toByte())
		}));

		const result: Array<Uint8Array | { blob?: Uint8Array } | null | undefined> = await this.request(
			() => wallet.signTxns(txns)
		);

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
