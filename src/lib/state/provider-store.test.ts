import type { Algodv2 } from 'algosdk';
import { expect, it, vi } from 'vitest';
import { createProviderStore } from './provider-store.svelte.js';

it('initializes the genesis hash and chain ID without a global Buffer', async () => {
	const store = createProviderStore();
	const genesisHash = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
	const algod = {
		genesis: () => ({ do: async () => ({ network: 'test', id: 'v1' }) }),
		getTransactionParams: () => ({ do: async () => ({ genesisHash }) })
	} as unknown as Algodv2;

	try {
		vi.stubGlobal('process', undefined);
		vi.stubGlobal('Buffer', undefined);
		Reflect.deleteProperty(globalThis, 'Buffer');
		await store.initialize(algod);
	} finally {
		vi.unstubAllGlobals();
	}

	expect(store.genesisHash).toBe('//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=');
	expect(store.chainId).toBe('algorand:__79_Pv6+fj39vX08_Lx8O_u7ezr6uno');
});
