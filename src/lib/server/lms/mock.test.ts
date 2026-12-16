import { expect, it, vi } from 'vitest';
import { createMockLMS } from './mock';

vi.mock('#lib/server/logger.js', () => ({ logger: { debug: vi.fn() } }));

it.each([
	{ barcode: 'RFID007', color: 'grey', label: 'Grey cart', artwork: 'buchwagen-grau' },
	{ barcode: 'RFID002', color: 'red', label: 'Red cart', artwork: 'buchwagen-rot' },
	{ barcode: 'RFID003', color: 'yellow', label: 'Yellow cart', artwork: 'buchwagen-gelb' }
])('directs a mock return to the $color cart with matching artwork', async (cart) => {
	const result = await createMockLMS().returnItem(cart.barcode);

	expect(result).toMatchObject({
		ok: true,
		directive: {
			color: cart.color,
			label: cart.label,
			message: `Place this item on the ${cart.color} cart`,
			image: expect.stringContaining(`${cart.artwork}.webp`)
		}
	});
});
