import type { Transaction } from 'algosdk';
import { BROWSER } from 'esm-env';
import { decodeBase64, encodeBase64 } from '../base64.js';
import { SignerDisconnectedError } from '../signing.js';
import { BaseWalletAdapter } from './base.js';
import type { WalletAccount, SigningOptions } from './types.js';
import kibisisIcon from '../icons/kibisis_icon.svg';
import type {
	ARC0027ErrorCodeEnum,
	AVMWebClient,
	IAVMWebClientCallbackOptions,
	IDisableResult,
	IDiscoverResult,
	IEnableResult,
	ISignTransactionsResult
} from '@agoralabs-sh/avm-web-provider';

type Answer<Result> = IAVMWebClientCallbackOptions<Result>;

/** How long an installed extension may take to answer on its own, in milliseconds. */
const PRESENCE_LIMIT = 3_000;
/** How long the user may take to approve. The SDK drops later answers. */
const APPROVAL_LIMIT = 180_000;
/** The extension no longer lets this site use the account. */
const UNAUTHORIZED_SIGNER: ARC0027ErrorCodeEnum.UnauthorizedSignerError = 4100;
const NOT_FOUND = 'Kibisis was not found. It may need to be installed or enabled.';

/**
 * Kibisis Wallet adapter.
 * Uses the AVM Web Provider protocol for browser extension communication.
 */
export class KibisisWalletAdapter extends BaseWalletAdapter {
	readonly id = 'kibisis' as const;
	readonly name = 'Kibisis';
	readonly icon = kibisisIcon;
	readonly supportsAuth = true;

	private client: AVMWebClient | null = null;
	private readonly providerId = 'f6d1c86b-4493-42fb-b88d-a62407b4cdf6';

	protected async onInitialize(): Promise<void> {
		if (!BROWSER) return;

		const { AVMWebClient } = await import('@agoralabs-sh/avm-web-provider');
		this.client = AVMWebClient.init();
	}

	async connect(): Promise<WalletAccount[]> {
		if (!BROWSER) {
			throw new Error('Kibisis is only available in browser environments');
		}

		if (!this.client) {
			await this.onInitialize();
		}

		const client = this.client;
		if (!client) throw new Error('Kibisis client not initialized');

		const { providerId } = this;
		const { genesisHash } = this.requireConfig();

		// A failed attempt leaves a connection that already works alone.
		if (!(await this.isPresent(client))) throw new Error(NOT_FOUND);

		const answer = await this.ask<IEnableResult>(
			(callback) => client.onEnable(callback),
			() => client.enable({ providerId, genesisHash }),
			APPROVAL_LIMIT
		);
		if (!answer) throw new Error('Kibisis did not answer in time. Try again.');
		if (answer.error) {
			throw new Error(answer.error.message ?? 'Failed to connect Kibisis wallet');
		}

		const accounts = (answer.result?.accounts ?? []).map(({ address, name }) => ({
			address,
			name
		}));
		if (accounts.length > 0) this.setConnected(accounts);
		else this.clearConnected();
		return accounts;
	}

	async reconnect(saved = this._accounts): Promise<WalletAccount[] | null> {
		// The extension remembers the site, and signing finds out whether it still does.
		const listed = new Set(saved.map((a) => a.address));
		this.setConnected(
			this._accounts.length > 0 ? this._accounts.filter((a) => listed.has(a.address)) : saved
		);
		return this._accounts.length > 0 ? this._accounts : null;
	}

	async disconnect(): Promise<void> {
		try {
			const client = this.client;
			if (!BROWSER || !client) return;

			const { providerId } = this;
			const { genesisHash } = this.requireConfig();
			const answer = await this.ask<IDisableResult>(
				(callback) => client.onDisable(callback),
				() => client.disable({ providerId, genesisHash }),
				PRESENCE_LIMIT
			);
			// The connection ends here even if the extension refuses.
			if (answer?.error) console.warn('Kibisis failed to disconnect:', answer.error.message);
		} finally {
			this.clearConnected();
		}
	}

	/** Leaves the extension alone: the site is still allowed there after a reload or a new setup. */
	async destroy(): Promise<void> {
		this.clearConnected();
	}

	private async isPresent(client: AVMWebClient): Promise<boolean> {
		const answer = await this.ask<IDiscoverResult>(
			(callback) => client.onDiscover(callback),
			() => client.discover({ providerId: this.providerId }),
			PRESENCE_LIMIT
		);
		return answer !== null;
	}

	/** Sends a request and waits for Kibisis. Resolves with null when no answer comes in time. */
	private ask<Result extends { providerId: string }>(
		listen: (callback: (answer: Answer<Result>) => void) => string,
		send: () => string,
		limit: number
	): Promise<Answer<Result> | null> {
		return new Promise((resolve, reject) => {
			let requestId = '';
			const settle = (answer: Answer<Result> | null) => {
				clearTimeout(timer);
				this.client?.removeListener(listener);
				resolve(answer);
			};
			const listener = listen((answer) => {
				if (answer.requestId !== requestId) return;
				// An error may come without a provider.
				const from = answer.error?.providerId ?? answer.result?.providerId;
				if (from ? from !== this.providerId : !answer.error) return;
				settle(answer);
			});
			const timer = setTimeout(() => settle(null), limit);
			try {
				requestId = send();
			} catch (error) {
				reject(error);
				settle(null);
			}
		});
	}

	async signTransactions(
		transactions: Transaction[][],
		options?: SigningOptions
	): Promise<Uint8Array[]> {
		if (!BROWSER) {
			throw new Error('Kibisis is only available in browser environments');
		}

		const client = this.client;
		if (!client) throw new Error('Kibisis client not initialized');

		const { providerId } = this;
		const signer = options?.signer;
		const disconnected = (message: string) =>
			signer === undefined ? new Error(message) : new SignerDisconnectedError(signer, this.id);

		// Flatten transaction groups and encode as base64
		const txns = transactions.flat().map((txn) => ({
			txn: encodeBase64(txn.toByte())
		}));

		if (!(await this.isPresent(client))) {
			this.clearConnected();
			throw disconnected(NOT_FOUND);
		}

		const answer = await this.ask<ISignTransactionsResult>(
			(callback) => client.onSignTransactions(callback),
			() => client.signTransactions({ providerId, txns }),
			APPROVAL_LIMIT
		);
		if (!answer) throw new Error('Kibisis did not answer in time. Try again.');

		const { error, result } = answer;
		if (error?.code === UNAUTHORIZED_SIGNER) {
			this.setConnected(
				signer === undefined ? [] : this._accounts.filter((a) => a.address !== signer)
			);
			throw disconnected('Kibisis no longer allows this account here. Connect it again.');
		}
		if (error || !result) {
			throw new Error(error?.message ?? 'Failed to sign transactions with Kibisis');
		}

		return result.stxns.map((stxn) => (stxn ? decodeBase64(stxn) : new Uint8Array(0)));
	}
}

/**
 * Factory function for creating Kibisis adapter instances.
 */
export function createKibisisAdapter(): KibisisWalletAdapter {
	return new KibisisWalletAdapter();
}
