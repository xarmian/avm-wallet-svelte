import { afterEach, expect, it, vi } from 'vitest';
import { AVMWebProvider } from '@agoralabs-sh/avm-web-provider';
import { KibisisWalletAdapter } from './kibisis.js';

const KIBISIS_ID = 'f6d1c86b-4493-42fb-b88d-a62407b4cdf6';
const discovered = { name: 'Kibisis', networks: [], providerId: KIBISIS_ID };
const enabled = {
	accounts: [{ address: 'A' }],
	genesisHash: 'hash',
	genesisId: 'test-v1',
	providerId: KIBISIS_ID
};

const after = <T>(ms: number, answer: T) =>
	new Promise<T>((resolve) => setTimeout(() => resolve(answer), ms));

let extension: AVMWebProvider;

async function setup() {
	const adapter = new KibisisWalletAdapter();
	await adapter.initialize({ genesisHash: 'hash' } as never);
	vi.useFakeTimers();
	extension = AVMWebProvider.init(KIBISIS_ID);
	return adapter;
}

afterEach(() => {
	extension.removeAllListeners();
	vi.useRealTimers();
});

it('connect fails when no extension answers', async () => {
	const adapter = await setup();
	// Another wallet that answers a request meant for Kibisis.
	extension.onDiscover(() => ({ ...discovered, name: 'Other', providerId: 'other' }));

	const failed = expect(adapter.connect()).rejects.toThrow('Kibisis was not found');
	await vi.advanceTimersByTimeAsync(3000);
	await failed;
	expect(adapter.isConnected()).toBe(false);
});

it('a late answer after the limit does not connect', async () => {
	const adapter = await setup();
	let discoverTime = 3500;
	const onEnable = vi.fn(() => after(180_500, enabled));
	extension.onDiscover(() => after(discoverTime, discovered));
	extension.onEnable(onEnable);

	let failed = expect(adapter.connect()).rejects.toThrow('Kibisis was not found');
	await vi.advanceTimersByTimeAsync(4000);
	await failed;
	expect(onEnable).not.toHaveBeenCalled();
	expect(adapter.isConnected()).toBe(false);

	discoverTime = 100;
	failed = expect(adapter.connect()).rejects.toThrow('Kibisis did not answer in time');
	await vi.advanceTimersByTimeAsync(181_000);
	await failed;
	expect(onEnable).toHaveBeenCalledTimes(1);
	expect(adapter.isConnected()).toBe(false);
});
