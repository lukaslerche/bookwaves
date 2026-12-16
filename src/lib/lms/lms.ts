import * as v from 'valibot';

// This is an interface for a Library Management System (LMS)

export const LmsReturnDirectiveSchema = v.object({
	binId: v.string(),
	label: v.string(),
	color: v.optional(v.string()),
	image: v.optional(v.string()),
	message: v.optional(v.string())
});

export const MediaItemSchema = v.object({
	barcode: v.string(),
	title: v.optional(v.string()),
	author: v.optional(v.string()),
	year: v.optional(v.string()),
	edition: v.optional(v.string()),
	place: v.optional(v.string()),
	date: v.optional(v.string()),
	publisher: v.optional(v.string()),
	cover: v.optional(v.string()),
	status: v.optional(v.string()),
	process_type: v.optional(v.string()),
	/** Machine-readable ordinary-loan evidence; separate from display status. */
	loanEvidence: v.optional(v.picklist(['on-loan', 'not-on-loan', 'unknown'])),
	library: v.optional(v.string()),
	library_code: v.optional(v.string()),
	location: v.optional(v.string()),
	location_code: v.optional(v.string()),
	/**
	 * Where the item belongs right now, which is its temporary library and
	 * location while it is on one and its permanent ones otherwise. A book lent
	 * to a Semesterapparat keeps its permanent codes above while living
	 * somewhere else entirely, so these are what routing should ask.
	 */
	shelving_library_code: v.optional(v.string()),
	shelving_location_code: v.optional(v.string()),
	shelfmark: v.optional(v.string()),
	loanDate: v.optional(v.string()),
	dueDate: v.optional(v.string()),
	returnLibrary: v.optional(v.string()),
	/** Whether the library management system holds an active request for this item. */
	has_request: v.optional(v.boolean()),
	/**
	 * The library code a request for this item is to be collected at. Separates a
	 * hold collected here from one that still has to travel to another branch.
	 */
	pickup_location_library: v.optional(v.string()),
	returnDirective: v.optional(LmsReturnDirectiveSchema)
});

//export type MediaItem = typeof MediaItemSchema;
export type MediaItem = v.InferOutput<typeof MediaItemSchema>;

export type LmsReturnDirective = v.InferOutput<typeof LmsReturnDirectiveSchema>;

export type LmsActionSuccess = {
	ok: true;
	item?: MediaItem;
	message?: string;
	messageKey?: string;
	directive?: LmsReturnDirective;
};

export type LmsActionFailure = {
	ok: false;
	reason?: string;
	reasonKey?: string;
	errors?: string[];
	status?: number;
};

export type LmsActionResult = LmsActionSuccess | LmsActionFailure;

export interface LmsRequest {
	requestId: string;
	title: string;
	fullTitle?: string;
	author?: string;
	year?: string;
	requestType?: string;
	requestSubType?: string;
	pickupLocation?: string;
	requestStatus?: string;
	placeInQueue?: number;
	requestDate?: string;
	expiryDate?: string;
	manualDescription?: string;
	itemId?: string;
	shelfmark?: string;
}

export type LmsPickup = LmsRequest;

export interface LmsFee {
	type: string;
	balance: number;
	currency?: string;
	status?: string;
	title?: string;
	author?: string;
	year?: string;
	comment?: string;
	creationTime?: string;
}

export interface CheckoutContext {
	checkoutProfileId?: string;
	library?: string;
	circDesk?: string;
}
/*export interface MediaItem {
	id: string;
	title: string;
	author?: string;
	year?: number;
	cover?: string;
	status: 'available' | 'borrowed' | 'reserved';
	dueDate?: Date;
	borrower?: string;
}*/

/** Metadata for read-only Book Info and pre-scan Return observations; keep item details out of diagnostics. */
export type ItemObservationLookup = {
	includeLoanEvidence: boolean;
	allowMetadataFallback?: boolean;
};

export interface LibraryManagementSystem {
    performUserChecks(user: string, blockBlocked: boolean, blockInactive: boolean, feeBlockThreshold: number): Promise<string>;
	loginUser(user: string, loginSecret?: string): Promise<boolean>;
	resumeUserSession(user: string): Promise<boolean>;
	getAccount(): Promise<{ name: string; fees: number; loans: number }>;
	getLoans(): Promise<MediaItem[]>;
	getRequests(): Promise<LmsRequest[]>;
	getPickups(): Promise<LmsPickup[]>;
	getFees(): Promise<LmsFee[]>;
	logoutUser(): Promise<boolean>;

	/**
	 * Standardized result for LMS actions that can succeed or fail.
	 */
	borrowItem(barcode: string, context?: CheckoutContext): Promise<LmsActionResult>;
	returnItem(barcode: string, context?: CheckoutContext): Promise<LmsActionResult>;
	/**
	 * Get media item details by RFID tag ID
	 * @param barcode The RFID tag identifier
	 * @returns MediaItem or null if not found
	 */
	getItem(
		barcode: string,
		context?: CheckoutContext,
		observation?: ItemObservationLookup
	): Promise<MediaItem | null>;
	/**
	 * Get the fees for a user
	 * @param userId The user identifier
	 * @returns The fee amount
	 */
	//getFees(userId?: string): Promise<number>;
	getHealth(): Promise<{ result: boolean; reason?: string; reasonKey?: string }>;
}
