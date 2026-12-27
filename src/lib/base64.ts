import algosdk from 'algosdk';

export function encodeBase64(bytes: Uint8Array): string {
	return algosdk.bytesToBase64(bytes);
}

export function decodeBase64(text: string): Uint8Array {
	// Buffer accepted URL-safe base64, but the SDK uses atob in browsers, which rejects it.
	return algosdk.base64ToBytes(text.replaceAll('-', '+').replaceAll('_', '/'));
}
