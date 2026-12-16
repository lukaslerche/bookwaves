import greyCart from '#lib/assets/return-carts/buchwagen-grau.webp';
import redCart from '#lib/assets/return-carts/buchwagen-rot.webp';
import yellowCart from '#lib/assets/return-carts/buchwagen-gelb.webp';
import type {
	LmsFee,
	LmsPickup,
	LmsRequest,
	LibraryManagementSystem,
	LmsActionResult,
	LmsReturnDirective,
	MediaItem
} from '../../lms/lms';
import { buildProviderCoverUrl, type CoverImageProvider } from './cover-image-provider';

type MockLmsOptions = {
	coverImageProvider?: CoverImageProvider;
};

type MockMediaItem = MediaItem & {
	isbns?: string[];
};

// Mock database of media items
const mockMediaItems: [string, MockMediaItem][] = [
	[
		'RFID001',
		{
			barcode: 'RFID001',
			title: 'The Great Gatsby',
			author: 'F. Scott Fitzgerald',
			edition: '1st',
			place: 'New York',
			publisher: 'Scribner',
			date: '1925',
			cover: 'https://picsum.dev/120/180?seed=RFID001',
			status: 'available',
			library: 'Central Library',
			location: 'Fiction Stacks',
			shelfmark: 'FIC FIT',
			isbns: ['9780743273565', '0743273567']
		}
	],
	[
		'RFID002',
		{
			barcode: 'RFID002',
			title: '1984',
			author: 'George Orwell',
			edition: '1st',
			place: 'London',
			publisher: 'Secker & Warburg',
			date: '1949',
			cover: 'https://picsum.dev/120/180?seed=RFID002',
			status: 'borrowed',
			library: 'East Branch',
			location: 'Fiction',
			shelfmark: 'FIC ORW',
			isbns: ['9780451524935', '0451524934']
		}
	],
	[
		'RFID003',
		{
			barcode: 'RFID003',
			title: 'Das gelbe Rechenbuch',
			author: 'Peter Furlan',
			edition: '2. Auflage',
			place: 'Berlin',
			publisher: 'Schulverlag',
			date: '2013',
			cover: 'https://picsum.dev/120/180?seed=RFID003',
			status: 'borrowed',
			library: 'Central Library',
			location: 'Kinder',
			shelfmark: 'J 510 FUR',
			isbns: ['9783923923076']
		}
	],
	[
		'RFID004',
		{
			barcode: 'RFID004',
			title: 'To Kill a Mockingbird',
			author: 'Harper Lee',
			edition: '1st',
			place: 'Philadelphia',
			publisher: 'J.B. Lippincott & Co.',
			date: '1960',
			cover: 'https://picsum.dev/120/180?seed=RFID004',
			status: 'available',
			library: 'Central Library',
			location: 'Fiction Stacks',
			shelfmark: 'FIC LEE',
			isbns: ['9780061120084', '0061120081']
		}
	],
	[
		'RFID005',
		{
			barcode: 'RFID005',
			title: 'Pride and Prejudice',
			author: 'Jane Austen',
			edition: 'Penguin Classics',
			place: 'London',
			publisher: 'Penguin',
			date: '1813',
			cover: 'https://picsum.dev/120/180?seed=RFID005',
			status: 'reserved',
			library: 'West Branch',
			location: 'Classics',
			shelfmark: 'CLA AUS',
			isbns: ['9780141439518', '0141439513']
		}
	],
	[
		'RFID006',
		{
			barcode: 'RFID006',
			title: 'The Catcher in the Rye',
			author: 'J.D. Salinger',
			edition: '1st',
			place: 'Boston',
			publisher: 'Little, Brown and Company',
			date: '1951',
			cover: 'https://picsum.dev/120/180?seed=RFID006',
			status: 'available',
			library: 'Central Library',
			location: 'Fiction',
			shelfmark: 'FIC SAL'
		}
	],
	[
		'RFID007',
		{
			barcode: 'RFID007',
			title: "Harry Potter and the Philosopher's Stone",
			author: 'J.K. Rowling',
			edition: '1st',
			place: 'London',
			publisher: 'Bloomsbury',
			date: '1997',
			cover: 'https://picsum.dev/120/180?seed=RFID007',
			status: 'borrowed',
			library: 'Children’s Library',
			location: 'Fantasy',
			shelfmark: 'J FIC ROW',
			isbns: ['9780747591078', '0747591079']
		}
	],
	[
		'RFID008',
		{
			barcode: 'RFID008',
			title: 'The Hobbit',
			author: 'J.R.R. Tolkien',
			edition: 'Revised',
			place: 'London',
			publisher: 'Allen & Unwin',
			date: '1937',
			cover: 'https://picsum.dev/120/180?seed=RFID008',
			status: 'available',
			library: 'East Branch',
			location: 'Fantasy',
			shelfmark: 'FIC TOL',
			isbns: ['9780261102217', '0261102214']
		}
	],
	[
		'RFID009',
		{
			barcode: 'RFID009',
			title: 'Brave New World',
			author: 'Aldous Huxley',
			edition: 'Modern Classics',
			place: 'London',
			publisher: 'Chatto & Windus',
			date: '1932',
			cover: 'https://picsum.dev/120/180?seed=RFID009',
			status: 'available',
			library: 'Central Library',
			location: 'Fiction',
			shelfmark: 'FIC HUX',
			isbns: ['9780099518471', '0099518473']
		}
	],
	[
		'RFID010',
		{
			barcode: 'RFID010',
			title: 'The Lord of the Rings',
			author: 'J.R.R. Tolkien',
			edition: '1st',
			place: 'London',
			publisher: 'Allen & Unwin',
			date: '1954',
			cover: 'https://picsum.dev/120/180?seed=RFID010',
			status: 'borrowed',
			library: 'Central Library',
			location: 'Fantasy',
			shelfmark: 'FIC TOL',
			isbns: ['9780261103252', '0261103253']
		}
	]
];

const mockRequests: LmsRequest[] = [
	{
		requestId: 'REQ-1037',
		title: 'Hold shelf request',
		fullTitle: 'Hold shelf request',
		author: 'Ursula K. Le Guin',
		year: '1969',
		shelfmark: 'SF LEG 1969',
		requestType: 'HOLD',
		requestSubType: 'Physical Item',
		pickupLocation: 'Main Branch',
		requestStatus: 'IN_PROCESS',
		placeInQueue: 2,
		requestDate: '2026-03-22T09:00:00.000Z',
		manualDescription: '2025'
	},
	{
		requestId: 'REQ-1031',
		title: 'Interlibrary loan',
		fullTitle: 'Interlibrary loan',
		author: 'N.K. Jemisin',
		year: '2015',
		shelfmark: 'SF JEM 2015',
		requestType: 'PATRON_PHYSICAL',
		requestSubType: 'Fernleihe',
		pickupLocation: 'West Annex',
		requestStatus: 'IN_PROCESS',
		placeInQueue: 1,
		requestDate: '2026-03-20T10:00:00.000Z'
	},
	{
		requestId: 'REQ-1024',
		title: 'Special collection scan',
		fullTitle: 'Special collection scan',
		author: 'Aby Warburg',
		year: '1928',
		requestType: 'DIGITIZATION',
		requestSubType: 'Digitization',
		pickupLocation: 'DIGITIZATION',
		requestStatus: 'ON_HOLD_SHELF',
		requestDate: '2026-03-18T11:00:00.000Z',
		expiryDate: '2026-04-04T18:00:00.000Z',
		shelfmark: 'SC 904.2 ART'
	}
];

const mockFees: LmsFee[] = [
	{
		type: 'Overdue',
		balance: 2.75,
		currency: 'USD',
		status: 'Unpaid',
		title: 'The Left Hand of Darkness',
		author: 'Ursula K. Le Guin',
		year: '1969',
		creationTime: '2026-03-01T10:00:00.000Z'
	},
	{
		type: 'Replacement',
		balance: 18,
		currency: 'USD',
		status: 'Pending',
		title: 'Replacement cost',
		comment: 'Lost media replacement pending at circulation desk',
		creationTime: '2026-02-25T09:30:00.000Z'
	},
	{
		type: 'Processing',
		balance: 1.25,
		currency: 'USD',
		status: 'Paid',
		title: 'Processing fee',
		creationTime: '2026-02-10T13:15:00.000Z'
	}
];

function cloneMockMediaItem(item: MockMediaItem): MockMediaItem {
	return {
		...item,
		isbns: item.isbns ? [...item.isbns] : undefined
	};
}

function projectMediaItem(
	item: MockMediaItem,
	coverImageProvider: CoverImageProvider | undefined,
	extra: Partial<MediaItem> = {}
): MediaItem {
	const { isbns, ...mediaItem } = item;
	const cover = coverImageProvider
		? buildProviderCoverUrl(coverImageProvider, isbns)
		: mediaItem.cover;

	return {
		...mediaItem,
		...extra,
		cover
	};
}

function getMockReturnDirective(item: MediaItem): LmsReturnDirective {
	const location = item.location?.toLowerCase() ?? '';
	const author = item.author?.toLowerCase() ?? '';

	if (location.includes('children') || author.includes('rowling')) {
		return {
			binId: 'grey',
			label: 'Grey cart',
			color: 'grey',
			image: greyCart,
			message: 'Place this item on the grey cart'
		};
	}

	if (location.includes('fiction') || location.includes('fantasy')) {
		return {
			binId: 'red',
			label: 'Red cart',
			color: 'red',
			image: redCart,
			message: 'Place this item on the red cart'
		};
	}

	return {
		binId: 'yellow',
		label: 'Yellow cart',
		color: 'yellow',
		image: yellowCart,
		message: 'Place this item on the yellow cart'
	};
}

// The mock catalog, like Alma's, is shared by clients with separate user sessions.
const mediaDatabase: Map<string, MockMediaItem> = new Map(
	mockMediaItems.map(([barcode, item]) => [barcode, cloneMockMediaItem(item)])
);

export function createMockLMS({
	coverImageProvider
}: MockLmsOptions = {}): LibraryManagementSystem {
	let currentUser: string | null = null;

	return {
        async performUserChecks(user: string, blockBlocked: boolean, blockInactive: boolean, feeBlockThreshold: number): Promise<string> {
            return "";
        },
		async loginUser(user: string /*, loginSecret?: string*/): Promise<boolean> {
			// Accept any username, login secret is optional in mock mode.
			if (user) {
				currentUser = user;
				return true;
			}
			return false;
		},
		async resumeUserSession(user: string): Promise<boolean> {
			if (user) {
				currentUser = user;
				return true;
			}
			return false;
		},
		async getAccount(): Promise<{ name: string; fees: number; loans: number }> {
			const borrowed = Array.from(mediaDatabase.values())
				.filter((item) => item.status === 'borrowed')
				.map((item) => `${item.title} | ${item.date}`);

			return {
				name: currentUser || 'Mock User',
				fees: 42.69,
				loans: borrowed.length
			};
		},
		async getLoans(): Promise<MediaItem[]> {
			if (!currentUser) {
				return [];
			}

			const borrowedItems = Array.from(mediaDatabase.values())
				.filter((item) => item.status === 'borrowed')
				.map((item, index) =>
					projectMediaItem(item, coverImageProvider, {
						year: item.date,
						loanDate: `2026-03-${String(index + 1).padStart(2, '0')}T09:00:00.000Z`,
						dueDate: `2026-04-${String(index + 1).padStart(2, '0')}T17:00:00.000Z`,
						returnLibrary: item.library
					})
				);
			return borrowedItems;
		},
		async getRequests(): Promise<LmsRequest[]> {
			if (!currentUser) {
				return [];
			}

			return mockRequests
				.filter((request) => request.requestStatus !== 'ON_HOLD_SHELF')
				.toSorted((a, b) => (a.requestDate ?? '').localeCompare(b.requestDate ?? ''));
		},
		async getPickups(): Promise<LmsPickup[]> {
			if (!currentUser) {
				return [];
			}

			return mockRequests
				.filter((request) => request.requestStatus === 'ON_HOLD_SHELF')
				.toSorted((a, b) => (a.expiryDate ?? '').localeCompare(b.expiryDate ?? ''));
		},
		async getFees(): Promise<LmsFee[]> {
			if (!currentUser) {
				return [];
			}

			return mockFees.toSorted((a, b) =>
				(a.creationTime ?? '').localeCompare(b.creationTime ?? '')
			);
		},
		async logoutUser(): Promise<boolean> {
			currentUser = null;
			return true;
		},
		async getItem(barcode: string): Promise<MediaItem | null> {
			await new Promise((resolve) => setTimeout(resolve, 100)); // Simulate network delay
			const item = mediaDatabase.get(barcode);
			if (!item) return null;
			const mediaItem = projectMediaItem(item, coverImageProvider, {
				process_type: item.status === 'borrowed' ? 'LOAN' : undefined
			});
			return { ...mediaItem, returnDirective: getMockReturnDirective(mediaItem) };
		},
		async borrowItem(barcode: string): Promise<LmsActionResult> {
			await new Promise((resolve) => setTimeout(resolve, 200)); // Simulate network delay
			const item = mediaDatabase.get(barcode);

			if (!item) {
				return { ok: false, reasonKey: 'error_item_not_found' };
			}

			if (item.status !== 'available') {
				return {
					ok: false,
					reasonKey: 'error_item_not_available',
					errors: [item.status ?? 'unknown status']
				};
			}

			item.status = 'borrowed';
			const mediaItem = projectMediaItem(item, coverImageProvider);

			return {
				ok: true,
				item: { ...mediaItem, returnDirective: getMockReturnDirective(mediaItem) },
				messageKey: 'successfully_borrowed_message'
			};
		},
		async returnItem(barcode: string): Promise<LmsActionResult> {
			await new Promise((resolve) => setTimeout(resolve, 200)); // Simulate network delay
			const item = mediaDatabase.get(barcode);

			if (!item) {
				return { ok: false, reasonKey: 'error_item_not_found' };
			}

			if (item.status !== 'borrowed') {
				return {
					ok: false,
					reasonKey: 'error_item_not_borrowed',
					errors: [item.status ?? 'unknown status']
				};
			}

			item.status = 'available';
			const mediaItem = projectMediaItem(item, coverImageProvider);
			const directive = getMockReturnDirective(mediaItem);

			return {
				ok: true,
				item: { ...mediaItem, returnDirective: directive },
				messageKey: 'successfully_returned_message',
				directive
			};
		},

		async getHealth(): Promise<{ result: boolean; reason?: string }> {
			return { result: true };
			//return { result: false, reason: 'Mock LMS unhealthy for testing' };
		}
	};
}

export const mockLMS: LibraryManagementSystem = createMockLMS();
