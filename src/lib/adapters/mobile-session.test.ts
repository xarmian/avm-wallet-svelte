import { beforeEach, expect, it, vi } from 'vitest';
import algosdk from 'algosdk';

// An in-memory WalletConnect v1 bridge. It holds messages until someone subscribes to the topic.
const bridge = vi.hoisted(() => {
	type Message = { topic: string; type: string; payload: string };
	const sockets = new Set<FakeSocket>();
	const waiting: Message[] = [];
	/** While `offline`, new sockets fail to open. `refused` counts them. */
	const network = { offline: false, refused: 0 };
	class FakeSocket {
		readyState = 0;
		topics = new Set<string>();
		onopen?: () => void;
		onclose?: () => void;
		onerror?: () => void;
		onmessage?: (event: { data: string }) => void;
		constructor() {
			sockets.add(this);
			setTimeout(() => {
				if (this.readyState === 3) return;
				if (network.offline) {
					network.refused++;
					return this.close();
				}
				this.readyState = 1;
				this.onopen?.();
			}, 0);
		}
		send(raw: string) {
			const message = JSON.parse(raw) as Message;
			if (message.type === 'sub') {
				this.topics.add(message.topic);
				for (const held of waiting.splice(0)) {
					if (held.topic === message.topic) this.deliver(held);
					else waiting.push(held);
				}
			} else if (message.type === 'pub') {
				const to = [...sockets].filter((socket) => socket.topics.has(message.topic));
				if (to.length === 0) waiting.push(message);
				to.forEach((socket) => socket.deliver(message));
			}
		}
		deliver(message: Message) {
			setTimeout(() => this.onmessage?.({ data: JSON.stringify(message) }), 0);
		}
		close() {
			this.readyState = 3;
			sockets.delete(this);
			this.onclose?.();
		}
	}
	(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
	/** Takes the side that listens on `topic` offline. The sockets of the other side stay open. */
	const goOffline = (topic: string) => {
		network.offline = true;
		network.refused = 0;
		[...sockets].filter((socket) => socket.topics.has(topic)).forEach((socket) => socket.close());
	};
	return { sockets, waiting, network, goOffline };
});

import client from '@walletconnect/client';
import { PeraWalletAdapter } from './pera.js';
import { DeflyWalletAdapter } from './defly.js';
import { createWalletStore } from '../state/wallet-store.svelte.js';
import type { WalletScope } from '../state/scope.svelte.js';
import { createSigning, SignerDisconnectedError } from '../signing.js';

type WalletConnect = InstanceType<typeof client.default>;
const WalletConnect = client.default ?? (client as unknown as typeof client.default);

type Adapter = PeraWalletAdapter | DeflyWalletAdapter;

const peraAccount = algosdk.generateAccount();
const deflyAccount = algosdk.generateAccount();
const peraAddress = String(peraAccount.addr);
const deflyAddress = String(deflyAccount.addr);

/** The phones that received a signing request, in order. */
const asked: string[] = [];

const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

const connectorOf = (adapter: Adapter) =>
	(adapter as unknown as { session: { sdk: { connector: WalletConnect | null } } }).session.sdk
		.connector;

async function load<T extends Adapter>(AdapterClass: new () => T): Promise<T> {
	const adapter = new AdapterClass();
	await adapter.initialize({} as never);
	return adapter;
}

/** A page reload: the sockets of the old page close and the adapters are built again. */
async function reload(...old: Adapter[]) {
	old.forEach((adapter) => connectorOf(adapter)?.transportClose());
	return { pera: await load(PeraWalletAdapter), defly: await load(DeflyWalletAdapter) };
}

/** Connects through a phone that approves the pairing. It answers requests unless `holds` is set. */
async function pair(adapter: Adapter, phoneName: string, address: string, holds = false) {
	const connecting = adapter.connect();
	await vi.waitFor(() => expect(connectorOf(adapter)?.handshakeTopic).toBeTruthy());
	const phone = new WalletConnect({
		uri: connectorOf(adapter)!.uri,
		storageId: `phone-${phoneName}`
	});
	const held: (() => void)[] = [];
	phone.on('session_request', () => phone.approveSession({ chainId: 4160, accounts: [address] }));
	phone.on('call_request', (_error, payload) => {
		asked.push(phoneName);
		const answer = () =>
			phone.approveRequest({ id: payload.id, result: [btoa(`signed by ${phoneName}`)] });
		if (holds) held.push(answer);
		else answer();
	});
	await connecting;
	await pause();
	return held;
}

function payment(account: algosdk.Account) {
	return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
		sender: account.addr,
		receiver: account.addr,
		amount: 1,
		suggestedParams: {
			fee: 1000,
			minFee: 1000,
			flatFee: true,
			firstValid: 1,
			lastValid: 100,
			genesisHash: new Uint8Array(32),
			genesisID: 'test-v1'
		}
	});
}

async function sign(adapter: Adapter, account: algosdk.Account) {
	const [signed] = await adapter.signTransactions([[payment(account)]]);
	return new TextDecoder().decode(signed);
}

beforeEach(() => {
	localStorage.clear();
	bridge.sockets.clear();
	bridge.waiting.length = 0;
	bridge.network.offline = false;
	asked.length = 0;
	vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ servers: [] }) }));
});

it('does not restore a Pera session in Defly', async () => {
	const pera = await load(PeraWalletAdapter);
	await pair(pera, 'pera', peraAddress);

	const page = await reload(pera);
	expect(await page.defly.reconnect()).toBeNull();
	expect(await page.pera.reconnect()).toEqual([{ address: peraAddress }]);
});

it('sends each signing request to its own phone after a reload', async () => {
	const pera = await load(PeraWalletAdapter);
	const defly = await load(DeflyWalletAdapter);
	await pair(pera, 'pera', peraAddress);
	await pair(defly, 'defly', deflyAddress);

	const page = await reload(pera, defly);
	expect(await page.pera.reconnect()).toEqual([{ address: peraAddress }]);
	expect(await page.defly.reconnect()).toEqual([{ address: deflyAddress }]);
	expect(await sign(page.pera, peraAccount)).toBe('signed by pera');
	expect(await sign(page.defly, deflyAccount)).toBe('signed by defly');
	expect(asked).toEqual(['pera', 'defly']);
});

it('keeps Pera restoring and signing after Defly disconnects', async () => {
	const pera = await load(PeraWalletAdapter);
	const defly = await load(DeflyWalletAdapter);
	await pair(pera, 'pera', peraAddress);
	await pair(defly, 'defly', deflyAddress);

	await defly.disconnect();
	await pause();
	expect(await sign(pera, peraAccount)).toBe('signed by pera');

	const page = await reload(pera, defly);
	expect(await page.defly.reconnect()).toBeNull();
	expect(await page.pera.reconnect()).toEqual([{ address: peraAddress }]);
	expect(await sign(page.pera, peraAccount)).toBe('signed by pera');
});

it('moves a session of an earlier version to its owner only when the owner is clear', async () => {
	const pera = await load(PeraWalletAdapter);
	await pair(pera, 'pera', peraAddress);
	const session = JSON.stringify(connectorOf(pera)!.session);
	const peraMarker = localStorage.getItem('PeraWallet.Wallet')!;

	/** Storage as an earlier version left it. */
	const earlier = () => {
		localStorage.clear();
		localStorage.setItem('walletconnect', session);
		localStorage.setItem('PeraWallet.Wallet', peraMarker);
	};

	earlier();
	let page = await reload(pera);
	expect(await page.defly.reconnect()).toBeNull();
	expect(await page.pera.reconnect()).toEqual([{ address: peraAddress }]);
	expect(localStorage.getItem('walletconnect')).toBeNull();
	expect(await sign(page.pera, peraAccount)).toBe('signed by pera');

	earlier();
	const deflyMarker = JSON.stringify({ type: 'defly-wallet', accounts: [deflyAddress] });
	localStorage.setItem('DeflyWallet.Wallet', deflyMarker);
	page = await reload(page.pera, page.defly);
	expect(await page.pera.reconnect()).toBeNull();
	expect(await page.defly.reconnect()).toBeNull();
	expect(localStorage.getItem('walletconnect')).toBe(session);
	expect(localStorage.getItem('PeraWallet.Wallet')).toBe(peraMarker);
	expect(localStorage.getItem('DeflyWallet.Wallet')).toBe(deflyMarker);
});

it('delivers both signatures after a second request and a restore during the first', async () => {
	const pera = await load(PeraWalletAdapter);
	const held = await pair(pera, 'pera', peraAddress, true);

	const first = sign(pera, peraAccount);
	await vi.waitFor(() => expect(held).toHaveLength(1));
	const second = sign(pera, peraAccount);
	expect(await pera.reconnect()).toEqual([{ address: peraAddress }]);
	await vi.waitFor(() => expect(held).toHaveLength(2));

	held.forEach((answer) => answer());
	expect(await Promise.all([first, second])).toEqual(['signed by pera', 'signed by pera']);
});

it('delivers a signature that the phone approved while the page was offline', async () => {
	const pera = await load(PeraWalletAdapter);
	const held = await pair(pera, 'pera', peraAddress, true);

	let signature: string | undefined;
	void sign(pera, peraAccount).then((signed) => (signature = signed));
	await vi.waitFor(() => expect(held).toHaveLength(1));

	const { clientId } = connectorOf(pera)!;
	bridge.goOffline(clientId);
	held[0]();
	await vi.waitFor(() => expect(bridge.waiting.map(({ topic }) => topic)).toEqual([clientId]));

	// After a refused attempt the connector pauses for a second, and ignores `online` meanwhile.
	await vi.waitFor(() => expect(bridge.network.refused).toBeGreaterThan(0), { timeout: 1500 });
	bridge.network.offline = false;
	window.dispatchEvent(new Event('online'));
	await vi.waitFor(() => expect(signature).toBe('signed by pera'), { timeout: 2000 });
});

it('keeps a new session when the cleanup of the old connector comes late', async () => {
	const pera = await load(PeraWalletAdapter);
	await pair(pera, 'old phone', peraAddress);

	const old = connectorOf(pera)! as unknown as {
		connected: boolean;
		_sendRequest(...args: unknown[]): Promise<void>;
	};
	const send = old._sendRequest.bind(old);
	let release = () => {};
	const released = new Promise<void>((resolve) => (release = resolve));
	old._sendRequest = async (...args) => {
		await released;
		await send(...args);
	};

	await pera.disconnect();
	await pair(pera, 'new phone', peraAddress);
	expect(old.connected).toBe(true);
	release();
	await vi.waitFor(() => expect(old.connected).toBe(false));

	expect(await sign(pera, peraAccount)).toBe('signed by new phone');
	const page = await reload(pera);
	expect(await page.pera.reconnect()).toEqual([{ address: peraAddress }]);
	expect(await sign(page.pera, peraAccount)).toBe('signed by new phone');
});

/** An instance that restored `deflyAddress` before another one connected a different phone. */
async function replacedDefly() {
	const other = await load(DeflyWalletAdapter);
	await pair(other, 'old phone', deflyAddress);
	const defly = await load(DeflyWalletAdapter);
	expect(await defly.reconnect()).toEqual([{ address: deflyAddress }]);
	await other.disconnect();
	await pair(other, 'new phone', peraAddress);
	return defly;
}

it('asks no phone to sign for an account that the replaced session does not hold', async () => {
	const defly = await replacedDefly();
	const signer = { address: deflyAddress, walletId: 'defly' as const };
	const walletStore = createWalletStore('replaced-session');
	walletStore.addAccounts([{ ...signer, authenticated: false, isWatch: false }]);
	const { signTransactions } = createSigning({
		walletStore,
		registry: { getAdapter: () => defly },
		providerStore: { algodClient: null }
	} as unknown as Pick<WalletScope, 'walletStore' | 'registry' | 'providerStore'>);

	const error = await signTransactions([[payment(deflyAccount)]], signer).catch((e) => e);
	expect(error).toBeInstanceOf(SignerDisconnectedError);
	expect(asked).toEqual([]);
});

it('asks no phone to authenticate an account that the replaced session does not hold', async ({
	onTestFinished
}) => {
	const defly = await replacedDefly();
	const params = { genesisHash: new Uint8Array(32), genesisID: 'test-v1', minFee: 1000 };
	(defly as unknown as { config: unknown }).config = {
		algodClient: { getTransactionParams: () => ({ do: async () => params }) }
	};
	// Keep the authentication note in the same realm as the transaction.
	const encoder = new TextEncoder();
	const encode = encoder.encode.bind(encoder);
	const spy = vi
		.spyOn(TextEncoder.prototype, 'encode')
		.mockImplementation((text) => Uint8Array.from(encode(text)));
	onTestFinished(() => spy.mockRestore());

	const error = await defly.authenticate(deflyAddress).catch((e) => e);
	expect(error).toBeInstanceOf(SignerDisconnectedError);
	expect(asked).toEqual([]);
});

it.each([
	['Pera Wallet', PeraWalletAdapter],
	['Defly Wallet', DeflyWalletAdapter]
])('%s: connect rejects when the phone rejects the pairing', async (name, AdapterClass) => {
	const adapter: Adapter = await load<Adapter>(AdapterClass);
	const dialog = () => document.querySelector('[id$="-wallet-connect-modal-wrapper"]');

	const rejected = expect(adapter.connect()).rejects.toThrow(`${name} declined the connection.`);
	await vi.waitFor(() => expect(connectorOf(adapter)?.handshakeTopic).toBeTruthy());
	expect(dialog()).not.toBeNull();
	const phone = new WalletConnect({ uri: connectorOf(adapter)!.uri, storageId: 'phone-rejects' });
	phone.on('session_request', () => phone.rejectSession());
	await rejected;
	expect(dialog()).toBeNull();

	await pair(adapter, 'approves', peraAddress);
	expect(adapter.accounts).toEqual([{ address: peraAddress }]);
});
