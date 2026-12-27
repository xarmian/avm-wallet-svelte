import { expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from './base64.js';

it('round-trips every byte and decodes URL-safe base64 without a global Buffer', () => {
	const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);

	try {
		vi.stubGlobal('process', undefined);
		vi.stubGlobal('Buffer', undefined);
		Reflect.deleteProperty(globalThis, 'Buffer');
		const standard = encodeBase64(bytes);
		const urlSafe = standard.replaceAll('+', '-').replaceAll('/', '_');
		expect(decodeBase64(standard)).toEqual(bytes);
		expect(decodeBase64(urlSafe)).toEqual(bytes);
	} finally {
		vi.unstubAllGlobals();
	}
});
