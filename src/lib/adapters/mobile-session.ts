import client from '@walletconnect/client';
import type { Transaction } from 'algosdk';
import { SignerDisconnectedError } from '../signing.js';

// A bundler hands over the class itself; Node, and the package's types, wrap it in a module.
type WalletConnect = InstanceType<typeof client.default>;
const WalletConnect = client.default ?? (client as unknown as typeof client.default);

type MobileWalletId = 'pera' | 'defly';
type Session = WalletConnect['session'];

/** The part of the Pera and Defly SDKs used here. */
interface MobileSdk {
	connector: WalletConnect | null;
	readonly platform: 'mobile' | 'web' | null;
	connect(): Promise<string[]>;
	reconnectSession(): Promise<string[]>;
	disconnect(): Promise<void>;
	signTransaction(groups: { txn: Transaction }[][]): Promise<Uint8Array[]>;
}

/** The key under which both SDKs save their session. */
const SHARED_KEY = 'walletconnect';

/** What each SDK saves when a phone connects. */
const MARKERS = {
	pera: { key: 'PeraWallet.Wallet', type: 'pera-wallet' },
	defly: { key: 'DeflyWallet.Wallet', type: 'defly-wallet' }
} as const;

const pointerKey = (id: MobileWalletId) => `avm-wallet:wc1:${id}`;

// Each session has its own key, so a connector left over from an ended session can only
// update or clear that session, never the one made after it.
const sessionKey = (id: MobileWalletId, clientId: string) => `${pointerKey(id)}:${clientId}`;

function readJson<T>(key: string): Partial<T> | null {
	try {
		return JSON.parse(localStorage.getItem(key) ?? 'null');
	} catch {
		return null;
	}
}

function readSession(key: string): Session | null {
	const session = readJson<Session>(key);
	return session?.connected ? (session as Session) : null;
}

function savedSession(id: MobileWalletId): Session | null {
	const clientId = localStorage.getItem(pointerKey(id));
	return clientId ? readSession(sessionKey(id, clientId)) : null;
}

function saveSession(id: MobileWalletId, session: Session): void {
	localStorage.setItem(sessionKey(id, session.clientId), JSON.stringify(session));
	localStorage.setItem(pointerKey(id), session.clientId);
}

function forgetSession(id: MobileWalletId): void {
	const clientId = localStorage.getItem(pointerKey(id));
	localStorage.removeItem(pointerKey(id));
	if (clientId) localStorage.removeItem(sessionKey(id, clientId));
}

function openConnector(id: MobileWalletId, session: Session): WalletConnect {
	return new WalletConnect({
		bridge: session.bridge,
		storageId: sessionKey(id, session.clientId)
	});
}

/**
 * Closes a connector for good, once a newer one has its session. The client has no public way:
 * after `transportClose()` it still opens a new socket when the browser comes back online, and
 * would take messages meant for the newer connector and drop them.
 */
function retire(connector: WalletConnect): void {
	connector.transportClose();
	const { _transport: transport } = connector as unknown as {
		_transport: { _socketCreate(): void; _nextSocket: WebSocket | null };
	};
	transport._socketCreate = () => {};
	// A socket that is still connecting would open and subscribe.
	transport._nextSocket?.close();
}

function markedWallets(): MobileWalletId[] {
	return (['pera', 'defly'] as const).filter(
		(id) => localStorage.getItem(MARKERS[id].key) !== null
	);
}

/**
 * Moves a session saved under the shared key to the wallet it belongs to. With markers of
 * both wallets the owner is unknown, so the session stays where it is.
 */
function moveSharedSession(): void {
	const session = readSession(SHARED_KEY);
	if (!session) return;

	// In earlier versions a closed pairing connector could reopen and save a copy of a session
	// that had moved on.
	const isCopy = Object.keys(MARKERS).some(
		(id) => localStorage.getItem(pointerKey(id as MobileWalletId)) === session.clientId
	);
	if (isCopy) return localStorage.removeItem(SHARED_KEY);

	const [owner, other] = markedWallets();
	if (!owner || other || savedSession(owner)) return;
	// Pera Web has a marker of another type, and no session here.
	if (readJson<{ type: string }>(MARKERS[owner].key)?.type !== MARKERS[owner].type) return;

	saveSession(owner, session);
	localStorage.removeItem(SHARED_KEY);
}

/**
 * Keeps the WalletConnect session of one mobile wallet apart from the other's. Both SDKs
 * save their session under the same key, where they restore and erase each other's.
 */
export class MobileSession {
	private sdk: MobileSdk;
	/** Stops what waits for the phone. It belongs to one session, like the SDK beside it. */
	private waiting = new Set<() => void>();
	/** Older connectors of this session, kept open while a request waits. */
	private older: WalletConnect[] = [];

	constructor(
		private readonly createSdk: () => MobileSdk,
		private readonly id: MobileWalletId,
		private readonly walletName: string
	) {
		this.sdk = createSdk();
	}

	async restore(): Promise<string[]> {
		moveSharedSession();
		if (this.sdk.platform !== 'web') return this.currentConnector(true)?.accounts ?? [];

		try {
			return await this.sdk.reconnectSession();
		} finally {
			// The SDK also opens whatever session it finds under the shared key.
			if (this.waiting.size === 0) this.dropConnector();
		}
	}

	async connect(): Promise<string[]> {
		const restored = await this.restore();
		if (restored.length > 0) return restored;

		const sdk = this.replaceSdk();
		const declined = this.whenDeclined(sdk);

		localStorage.removeItem(SHARED_KEY);
		try {
			const accounts = await this.untilStopped(
				Promise.race([sdk.connect(), declined]),
				new Error(`Connecting ${this.walletName} was canceled.`)
			);
			const connector = sdk.connector;
			if (connector?.connected && sdk.platform === 'mobile') {
				const session = connector.session;
				saveSession(this.id, session);
				// It may already have received that the phone ended the session, and still be
				// decrypting it. The newer connector does not get that message again.
				connector.on('disconnect', () =>
					localStorage.removeItem(sessionKey(this.id, session.clientId))
				);
				retire(connector);
				sdk.connector = this.open(session);
			} else {
				forgetSession(this.id);
				sdk.connector = null;
				this.end(connector);
			}
			return accounts;
		} catch (error) {
			const connector = sdk.connector;
			sdk.connector = null;
			this.end(connector);
			throw error;
		} finally {
			localStorage.removeItem(SHARED_KEY);
		}
	}

	/** Follows a session that was replaced. With a `signer`, only when the wallet holds it. */
	async sign(transactions: Transaction[][], signer?: string): Promise<Uint8Array[]> {
		const groups = transactions.map((group) => group.map((txn) => ({ txn })));

		if (this.sdk.platform === 'web') {
			this.requireAccount(await this.restore(), signer);
			return this.sdk.signTransaction(groups);
		}

		moveSharedSession();
		const ended =
			signer === undefined
				? new Error(`${this.walletName} is no longer connected. Connect it again.`)
				: new SignerDisconnectedError(signer, this.id);
		const connector = this.currentConnector(true);
		if (!connector) throw ended;
		this.requireAccount(connector.accounts, signer);
		return this.untilStopped(this.sdk.signTransaction(groups), ended);
	}

	async disconnect(): Promise<void> {
		moveSharedSession();
		this.currentConnector(false);
		this.replaceSdk();
		forgetSession(this.id);

		// Without a connector the SDK only clears storage, before its first await. A session
		// under the shared key is not this wallet's to erase, unless both wallets are marked:
		// with one marker gone, it would look like the other wallet's.
		const shared = markedWallets().length > 1 ? null : localStorage.getItem(SHARED_KEY);
		const cleared = this.sdk.disconnect();
		if (shared !== null) localStorage.setItem(SHARED_KEY, shared);
		await cleared;
	}

	private requireAccount(accounts: string[], signer?: string): void {
		if (signer !== undefined && !accounts.includes(signer)) {
			throw new SignerDisconnectedError(signer, this.id);
		}
	}

	/** Waits for the phone. Neither SDK settles its promise when the session or pairing ends. */
	private async untilStopped<T>(work: Promise<T>, reason: Error): Promise<T> {
		const waiting = this.waiting;
		let stop = () => {};
		const stopped = new Promise<never>((_, reject) => {
			stop = () => reject(reason);
		});
		waiting.add(stop);
		try {
			return await Promise.race([work, stopped]);
		} finally {
			waiting.delete(stop);
			// Left open, one could take the answer to a later request, which it does not know.
			if (waiting.size === 0) this.older.splice(0).forEach(retire);
		}
	}

	/**
	 * Rejects when the phone rejects the pairing, which neither SDK listens for. The connector
	 * reports it as a disconnect. The SDK sets its connector late, after a config download.
	 */
	private whenDeclined(sdk: MobileSdk): Promise<never> {
		let connector = sdk.connector;
		const declined = new Promise<never>((_, reject) => {
			const decline = () => reject(new Error(`${this.walletName} declined the connection.`));
			Object.defineProperty(sdk, 'connector', {
				configurable: true,
				get: () => connector,
				set: (next: WalletConnect | null) => {
					connector = next;
					next?.on('disconnect', decline);
				}
			});
		});
		// A session that ends after the pairing is not an unhandled rejection.
		declined.catch(() => {});
		return declined;
	}

	private open(session: Session): WalletConnect {
		const connector = openConnector(this.id, session);
		const waiting = this.waiting;
		connector.on('disconnect', () => waiting.forEach((stop) => stop()));
		return connector;
	}

	/**
	 * The connector of the saved session, or null without one. `fresh` opens it on a new socket,
	 * as an idle one may have gone dead.
	 */
	private currentConnector(fresh: boolean): WalletConnect | null {
		const session = savedSession(this.id);
		const connector = this.sdk.connector;

		if (connector && connector.clientId === session?.clientId) {
			if (!fresh) return connector;
			// The answer to an open request arrives on the connector that sent it, so that one
			// stays open beside the new one.
			if (this.waiting.size > 0) this.older.push(connector);
			else this.dropConnector();
		} else if (connector) {
			// Without a session, one that is not connected may be a pairing that waits for the phone.
			if (!session && !connector.connected) return null;
			// Another tab or instance ended this session.
			this.replaceSdk();
		}

		if (session) this.sdk.connector = this.open(session);
		return this.sdk.connector;
	}

	/**
	 * Ends what the SDK has open and starts a new one. The SDK looks up its connector late, after
	 * a config download: with an SDK per session, a request can not reach the session after it.
	 */
	private replaceSdk(): MobileSdk {
		const { sdk, waiting } = this;
		const connector = sdk.connector;
		sdk.connector = null;
		this.end(connector);
		// One that is still downloading its config would go on to show a QR code.
		Object.defineProperty(sdk, 'connector', {
			get: () => null,
			set: (late: WalletConnect | null) => this.end(late)
		});
		this.waiting = new Set();
		this.sdk = this.createSdk();
		waiting.forEach((stop) => stop());
		return this.sdk;
	}

	private dropConnector(): void {
		if (this.sdk.connector) retire(this.sdk.connector);
		this.sdk.connector = null;
	}

	/** Ends a session, or gives up a pairing that the phone may still approve. */
	private end(connector: WalletConnect | null): void {
		if (!connector) return;
		// Not awaited: the phone or the bridge may be out of reach.
		const kill = () => void connector.killSession().catch(() => {});
		if (connector.connected) return kill();

		// Drops the SDK's listener, which would mark the wallet as connected. A socket that is
		// still connecting can not be closed, so a late approval has to be ended when it comes.
		connector.off('connect');
		connector.on('connect', kill);
		connector.transportClose();
	}
}
