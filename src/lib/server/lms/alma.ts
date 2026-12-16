import type {
	ItemObservationLookup,
	CheckoutContext,
	LmsFee,
	LmsPickup,
	LmsRequest,
	LibraryManagementSystem,
	LmsActionResult,
	LmsReturnDirective,
	MediaItem
} from '../../lms/lms';
import * as v from 'valibot';
import { logger } from '#lib/server/logger.js';
import { getLocale } from '#lib/paraglide/runtime.js';
import { buildProviderCoverUrl, type CoverImageProvider } from './cover-image-provider';
import { m } from '#lib/paraglide/messages.js';
import type {
	CompleteTransitAt,
	ReturnCondition,
	ReturnDirective,
	ReturnRule
} from '#lib/server/config.js';

const DEFAULT_API_URL = 'https://api-eu.hosted.exlibrisgroup.com/almaws/v1/';

export type AlmaMessageResolver = (params?: Record<string, unknown>) => string;

export const ALMA_ERROR_TRANSLATORS: Record<string, AlmaMessageResolver> = {
	'401163': () => m.alma_error_fine_limit_exceeded(),
    'xxxxxx': () => m.fallback_alma_error_message()
};

type CheckoutProfile = {
	id: string;
	library: string;
	circulation_desk: string;
	type?: string;
	return_directives?: ReturnDirective[];
};

/** The library and circulation desk a terminal is bound to, from its checkout profile. */
type CheckoutDesk = { library: string; circDesk: string };

type KnownItemIdentity = {
	mmsId: string;
	holdingId: string;
	itemId: string;
	isbns?: string[];
};

interface AlmaLmsOptions {
	apiKey: string;
	apiUrl?: string;
	pinLogin?: boolean;
	checkoutProfiles?: CheckoutProfile[];
	coverImageProvider?: CoverImageProvider;
    translateAPIResponses?: boolean;
}

const UserBlockSchema = v.object({
	block_status: v.pipe(v.string(), v.toUpperCase(), v.picklist(['ACTIVE', 'INACTIVE']))
});

const UserBlocksSchema = v.union([
	v.object({ user_block: v.array(v.unknown()) }),
	// If Alma omits an empty block list, still require a recognizable user response.
	v.object({ full_name: v.string(), user_block: v.nullish(v.null()) })
]);

const ValueLinkSchema = v.object({
	value: v.number(),
	link: v.string()
});

export const UserSchema = v.object({
	full_name: v.string(),
	fees: v.optional(ValueLinkSchema),
	loans: v.optional(ValueLinkSchema)
});

type AlmaUserData = v.InferOutput<typeof UserSchema> & {
	pin_number?: unknown;
};

export const ItemSchema = v.object({
	bib_data: v.object({
		title: v.string(),
		mms_id: v.string(),
		author: v.optional(v.string()),
		complete_edition: v.optional(v.string()),
		isbn: v.optional(v.string()),
		place_of_publication: v.optional(v.string()),
		date_of_publication: v.optional(v.string()),
		publisher_const: v.optional(v.string())
	}),
	holding_data: v.object({
		holding_id: v.string(),
		// An item on loan to a Semesterapparat or similar keeps its permanent
		// library and location in item_data while actually living here. Routing on
		// item_data alone would send such a book home to a shelf it has left.
		in_temp_location: v.optional(v.boolean()),
		temp_library: v.optional(
			v.object({
				value: v.optional(v.string()),
				desc: v.optional(v.string())
			})
		),
		temp_location: v.optional(
			v.object({
				value: v.optional(v.string()),
				desc: v.optional(v.string())
			})
		)
	}),
	item_data: v.object({
		pid: v.string(),
		barcode: v.optional(v.unknown()),
		due_date: v.optional(v.unknown()),
		library: v.object({
			value: v.string(),
			desc: v.string()
		}),
		location: v.object({
			value: v.string(),
			desc: v.string()
		}),
		base_status: v.object({
			value: v.string(),
			desc: v.string()
		}),
		process_type: v.optional(
			v.object({
				value: v.optional(v.string()),
				desc: v.optional(v.string())
			})
		),
		alternative_call_number: v.optional(v.string())
	})
});

/** Alma v1 item retrieval with expand=due_date. Status codes only constrain eligibility. */
function ordinaryLoanEvidence(
	item: v.InferOutput<typeof ItemSchema>['item_data'],
	barcode: string
): NonNullable<MediaItem['loanEvidence']> {
	if (item.barcode !== barcode) return 'unknown';
	const due = item.due_date;
	const process = item.process_type?.value;
	const noProcess = item.process_type === undefined || process === '';
	// Alma can omit due_date even on an expanded lookup for a returned item.
	if (due === '' || due === undefined)
		return noProcess && item.base_status.value === '1' ? 'not-on-loan' : 'unknown';
	if (item.base_status.value !== '0' || (!noProcess && process !== 'LOAN')) return 'unknown';
	if (
		typeof due !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(due) ||
		!Number.isFinite(Date.parse(due)) ||
		Number(due.slice(11, 13)) > 23 ||
		Number(due.slice(14, 16)) > 59 ||
		Number(due.slice(17, 19)) > 59
	)
		return 'unknown';
	const year = Number(due.slice(0, 4));
	const month = Number(due.slice(5, 7));
	const day = Number(due.slice(8, 10));
	return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() ? 'on-loan' : 'unknown';
}

const ValueDescLinkSchema = v.object({
	value: v.string(),
	desc: v.optional(v.string()),
	link: v.optional(v.string())
});

const LibrarySchema = v.object({
	value: v.string(),
	desc: v.optional(v.string())
});

const LocationCodeSchema = v.object({
	value: v.string(),
	name: v.optional(v.string())
});

/**
 * The item requests endpoint, read only for what the return carts need.
 *
 * Not every record means a patron wants the book: Alma raises its own internal
 * requests from the same endpoint, and a return that transits for reshelving
 * produces a `WORK_ORDER`. Counting those puts ordinary books on the reserved
 * cart.
 */
const ItemRequestsSchema = v.object({
	total_record_count: v.optional(v.number()),
	user_request: v.optional(
		v.array(
			v.object({
				request_type: v.optional(v.string()),
				request_sub_type: v.optional(
					v.object({
						value: v.optional(v.string()),
						desc: v.optional(v.string())
					})
				),
				request_status: v.optional(v.string()),
				pickup_location_library: v.optional(v.string())
			})
		)
	)
});

/**
 * Alma request types raised by the system rather than by a person, excluded
 * from every return cart decision.
 *
 * A deny-list on purpose: an unknown internal type strands a book on the
 * reserved cart where staff correct it, where an allow-list missing a patron
 * type would reshelve a book somebody is waiting for, and nobody would find out.
 */
const INTERNAL_REQUEST_TYPES = new Set(['WORK_ORDER', 'MOVE']);

const ItemLoanSchema = v.object({
	circ_desk: ValueDescLinkSchema,
	library: LibrarySchema,
	item_barcode: v.string(),
	mms_id: v.string(),
	holding_id: v.string(),
	item_id: v.string(),
	title: v.string(),
	author: v.string(),
	publication_year: v.string(),
	location_code: LocationCodeSchema,
	loan_date: v.optional(v.string()),
	due_date: v.optional(v.string()),
	alternative_call_number: v.optional(v.string()),
	call_number: v.optional(v.string())
});

export const ItemLoanResponseSchema = v.object({
	item_loan: v.optional(v.array(ItemLoanSchema)),
	total_record_count: v.number()
});

const RequestSubTypeSchema = v.object({
	value: v.optional(v.string()),
	desc: v.optional(v.string())
});

const UserRequestSchema = v.object({
	request_id: v.string(),
	title: v.optional(v.string()),
	request_type: v.optional(v.string()),
	request_sub_type: v.optional(RequestSubTypeSchema),
	pickup_location: v.optional(v.string()),
	request_status: v.optional(v.string()),
	place_in_queue: v.optional(v.union([v.number(), v.string()])),
	request_date: v.optional(v.string()),
	expiry_date: v.optional(v.string()),
	manual_description: v.optional(v.string()),
	item_id: v.optional(v.string()),
	author: v.optional(v.string()),
	chapter_title: v.optional(v.string()),
	journal_title: v.optional(v.string()),
	volume: v.optional(v.string()),
	issue: v.optional(v.string()),
	pages: v.optional(v.string()),
	publication_year: v.optional(v.union([v.string(), v.number()])),
	shelf_mark: v.optional(v.string()),
	call_number: v.optional(v.string())
});

const UserRequestsResponseSchema = v.object({
	user_request: v.optional(v.array(UserRequestSchema)),
	total_record_count: v.optional(v.number())
});

const AlmaFeeSchema = v.object({
	type: v.union([v.string(), ValueDescLinkSchema]),
	balance: v.union([v.number(), v.string()]),
	title: v.optional(v.string()),
	author: v.optional(v.string()),
	publication_year: v.optional(v.union([v.string(), v.number()])),
	comment: v.optional(v.string()),
	creation_time: v.optional(v.string()),
	status: v.optional(v.union([v.string(), ValueDescLinkSchema]))
});

const FeesResponseSchema = v.object({
	total_record_count: v.optional(v.number()),
	total_sum: v.optional(v.union([v.number(), v.string()])),
	currency: v.optional(v.union([v.string(), ValueDescLinkSchema])),
	fee: v.optional(v.array(AlmaFeeSchema))
});

function extractValueDesc(input: unknown): { value?: string; desc?: string } {
	if (typeof input === 'string') {
		return { value: input, desc: input };
	}

	if (input && typeof input === 'object') {
		const maybeObj = input as { value?: unknown; desc?: unknown };
		return {
			value: typeof maybeObj.value === 'string' ? maybeObj.value : undefined,
			desc: typeof maybeObj.desc === 'string' ? maybeObj.desc : undefined
		};
	}

	return {};
}

function parseBalance(input: unknown): number {
	if (typeof input === 'number') {
		return Number.isFinite(input) ? input : 0;
	}

	if (typeof input === 'string') {
		const normalized = input.replace(',', '.').replace(/[^0-9.-]/g, '');
		const parsed = Number.parseFloat(normalized);
		return Number.isNaN(parsed) ? 0 : parsed;
	}

	return 0;
}

function extractIsbns(value: string | undefined): string[] {
	if (!value) return [];

	const seen = new Set<string>();
	const isbns: string[] = [];
	const matches = value.match(/[0-9Xx](?:[0-9Xx]|[\s-](?=[0-9Xx])){8,}[0-9Xx]/g) ?? [];

	for (const match of matches) {
		const normalized = match.replace(/[\s-]/g, '').toUpperCase();
		if (!/^(?:\d{9}[\dX]|\d{13})$/.test(normalized) || seen.has(normalized)) continue;
		seen.add(normalized);
		isbns.push(normalized);
	}

	return isbns;
}

/** Rule fields that can only be answered by the item requests endpoint. */
const REQUEST_RULE_FIELDS = new Set<ReturnRule['field']>([
	'has_request',
	'pickup_location_library'
]);

/**
 * What the item requests endpoint tells the return carts. Both fields stay
 * unset when the call fails, so a network problem never reads as a definite
 * "nobody wants this book".
 */
interface RequestFacts {
	hasRequest?: boolean;
	pickupLocationLibrary?: string;
}

/** Directives are stored and looked up under one canonical desk key. */
function returnDirectiveKey(library: string, circDesk: string): string {
	return `${library.trim()}:${circDesk.trim()}`.toLowerCase();
}

export class AlmaLMS implements LibraryManagementSystem {
	private apiUrl: string;
	private currentUserId?: string;
	private apiKey: string;
	private coverImageProvider?: CoverImageProvider;

	private params: URLSearchParams;
	private itemCache = new Map<string, KnownItemIdentity>();
	private checkoutProfiles = new Map<string, CheckoutProfile>();
	private returnDirectives = new Map<string, Array<ReturnDirective>>();
    private translateAPIResponses: boolean = true;

    private translateAlmaErrorMessage(code: string, placeholders?: Record<string, number | string>): string {
        const normalizedCode = code.trim();
        if (normalizedCode in ALMA_ERROR_TRANSLATORS) {
            return ALMA_ERROR_TRANSLATORS[normalizedCode]();
        }
        return m.fallback_alma_error_message();
    }

	private matchesRule(rule: ReturnRule, item: MediaItem): boolean {
		const value = item[rule.field];
		// A field Alma did not return and a field it returned as null are the same
		// thing to a rule: the item carries no value to match against.
		const absent = value === undefined || value === null;

		if (rule.exists !== undefined) {
			return rule.exists ? !absent : absent;
		}
		if (rule.in !== undefined) {
			return !absent && rule.in.includes(String(value));
		}
		if (rule.not_in !== undefined) {
			return absent || !rule.not_in.includes(String(value));
		}
		if (rule.equals !== undefined) {
			return value === rule.equals;
		}
		return false;
	}

	/**
	 * `any` and `all` are ANDed when a condition declares both, so a directive can
	 * match a broad category and then narrow it. `always` short-circuits.
	 */
	private matches(condition: ReturnCondition | undefined, item: MediaItem): boolean {
		if (!condition) {
			return false;
		}
		if (condition.always === true) {
			return true;
		}
		if (!condition.any && !condition.all) {
			return false;
		}
		if (condition.any && !condition.any.some((child) => this.matchesRule(child, item))) {
			return false;
		}
		if (condition.all && !condition.all.every((child) => this.matchesRule(child, item))) {
			return false;
		}
		return true;
	}
	public pinLogin?: boolean;

	/**
	 * Return carts belong to the desk, not to the item: which carts physically
	 * stand at a terminal is a property of that terminal, so directives are looked
	 * up by the checkout profile's library and circulation desk. Without a desk
	 * there is no directive to give.
	 */
	private resolveReturnDirectives(desk?: CheckoutDesk): ReturnDirective[] | undefined {
		if (!desk) return undefined;

		const key = returnDirectiveKey(desk.library, desk.circDesk);
		const directives = this.returnDirectives.get(key);
		if (!directives) {
			logger.warn(
				{ library: desk.library, circDesk: desk.circDesk },
				'No return directives configured for this checkout desk'
			);
			return undefined;
		}
		return directives;
	}

	private buildReturnDirective(
		item: MediaItem,
		desk?: CheckoutDesk
	): LmsReturnDirective | undefined {
		const directives = this.resolveReturnDirectives(desk);
		if (!directives) return undefined;

		const locale = getLocale();
		// Configuration order is the precedence: the first matching directive wins.
		for (const directive of directives) {
			if (!this.matches(directive.when, item)) continue;

			// Configuration validation guarantees at least one locale per directive,
			// so the fallback only picks a different language, never nothing.
			const label = directive.label[locale] ?? Object.values(directive.label)[0];
			if (!label) {
				logger.error({ binId: directive.binId }, 'Return directive has no usable label');
				continue;
			}

			logger.debug({ binId: directive.binId, barcode: item.barcode }, 'Matched return directive');
			return {
				binId: directive.binId,
				label,
				message: directive.message[locale] ?? Object.values(directive.message)[0],
				color: directive.color,
				image: directive.image
			};
		}

		logger.debug({ barcode: item.barcode }, 'No return directive matched item');
		return undefined;
	}

	/**
	 * Whether any cart at this desk routes on request data. The requests endpoint
	 * is a second Alma call on a path where the user is standing at the kiosk, so
	 * a deployment whose rules never mention it must not pay for it.
	 */
	private directivesNeedRequestData(desk?: CheckoutDesk): boolean {
		const directives = this.resolveReturnDirectives(desk);
		if (!directives) return false;

		const usesRequestField = (rules?: ReturnRule[]) =>
			rules?.some((rule) => REQUEST_RULE_FIELDS.has(rule.field)) ?? false;

		return directives.some(
			(directive) => usesRequestField(directive.when?.any) || usesRequestField(directive.when?.all)
		);
	}

	/**
	 * Whether the library management system holds a request for this item, and
	 * where it is to be collected -- a locally owned item requested at another
	 * branch still has to travel.
	 *
	 * A better signal for the reserved cart than `process_type`, which Alma
	 * reports as `TRANSIT` for at least three unrelated situations. A request
	 * exists only because a patron asked for the item.
	 *
	 * Fields are left unset when the call fails, so a network problem never reads
	 * as "nobody wants this book".
	 */
	private async fetchRequestFacts(
		ids: { mmsId: string; holdingId: string; itemId: string },
		redactDetails = false
	): Promise<RequestFacts> {
		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}bibs/${encodeURIComponent(ids.mmsId)}` +
					`/holdings/${encodeURIComponent(ids.holdingId)}` +
					`/items/${encodeURIComponent(ids.itemId)}/requests?` +
					this.params.toString()
			);
		} catch (error) {
			logger.warn(
				redactDetails ? {} : { err: error },
				'Network error fetching item requests; routing without them'
			);
			return {};
		}

		if (!res.ok) {
			logger.warn({ status: res.status }, 'Failed to fetch item requests; routing without them');
			return {};
		}

		let parsedBody: unknown;
		try {
			parsedBody = await res.json();
		} catch (error) {
			logger.warn(
				redactDetails ? {} : { err: error },
				'Failed to parse item requests; routing without them'
			);
			return {};
		}

		if (!redactDetails) logger.trace({ requests: parsedBody }, 'Raw item requests response');
		const parsed = v.safeParse(ItemRequestsSchema, parsedBody);
		if (!parsed.success) {
			logger.warn(
				redactDetails ? {} : { issues: parsed.issues },
				'Unexpected item requests shape; routing without them'
			);
			return {};
		}

		const requests = parsed.output.user_request ?? [];
		const patronRequests = requests.filter(
			(request) => !INTERNAL_REQUEST_TYPES.has(request.request_type ?? '')
		);

		// A count with no records to inspect: the types cannot be checked, so it is
		// treated as a patron's. Leaving a wanted book on the reserved cart costs
		// staff a second look; reshelving it costs the patron the book.
		const opaqueCount = requests.length === 0 ? (parsed.output.total_record_count ?? 0) : 0;

		// Alma returns requests in queue order and does not act on the second until
		// the first is filled. Patron requests only -- an internal work order's
		// pickup location is a reshelving destination, not a collection point.
		const pickupLocationLibrary = patronRequests.find(
			(request) => request.pickup_location_library
		)?.pickup_location_library;

		// Logged so an unclassified request type shows up here, not silently on a cart.
		logger.debug(
			{
				count: patronRequests.length,
				ignoredInternal: requests.length - patronRequests.length,
				opaqueCount,
				types: requests.map(
					(request) => `${request.request_type}/${request.request_sub_type?.value ?? '-'}`
				),
				statuses: requests.map((request) => request.request_status),
				pickupLocationLibrary
			},
			'Item requests fetched'
		);
		return { hasRequest: patronRequests.length + opaqueCount > 0, pickupLocationLibrary };
	}
	private findDirectiveConfig(binId: string, desk?: CheckoutDesk): ReturnDirective | undefined {
		return this.resolveReturnDirectives(desk)?.find((directive) => directive.binId === binId);
	}

	/**
	 * Scans the item in a second time at the desk that owns the hold shelf. A
	 * self-service station has none of its own, so without this the item waits in
	 * transit for a staff member to repeat the scan by hand.
	 *
	 * Failures are logged and swallowed: the return has already succeeded and the
	 * item is off the user's card, so failing it now over a follow-up call would
	 * be worse than an item left in transit.
	 */
	private async completeTransit(
		ids: { mmsId: string; holdingId: string; itemId: string },
		destination: CompleteTransitAt,
		barcode: string
	): Promise<void> {
		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}bibs/${encodeURIComponent(ids.mmsId)}` +
					`/holdings/${encodeURIComponent(ids.holdingId)}` +
					`/items/${encodeURIComponent(ids.itemId)}?` +
					`op=scan&library=${encodeURIComponent(destination.library)}` +
					`&circ_desk=${encodeURIComponent(destination.circulation_desk)}&` +
					this.params.toString(),
				{ method: 'POST' }
			);
		} catch (error) {
			logger.warn(
				{ err: error, barcode, destination },
				'Network error completing transit; item stays in transit'
			);
			return;
		}

		if (!res.ok) {
			logger.warn(
				{ barcode, status: res.status, destination },
				'Follow-up scan-in was rejected; item stays in transit'
			);
			return;
		}

		logger.info({ barcode, destination }, 'Completed transit with a follow-up scan-in');
	}

	/**
	 * Alma reports TRANSIT for several unrelated reasons and only one is a fault:
	 * an item that belongs on this library's shelves being routed away because the
	 * desk is missing that shelving location, or has reshelving switched off for
	 * it. Neither is visible at startup, so it is reported when it shows up.
	 *
	 * The other reasons are excluded below rather than reported, so the warning
	 * stays a list of locations worth fixing.
	 */
	private warnOnUnexpectedTransit(item: MediaItem, desk: CheckoutDesk, binId: string): void {
		if (item.process_type !== 'TRANSIT') return;
		// The shelving library rather than the owning one: a book living here on a
		// Semesterapparat belongs to this desk even though another library owns it,
		// and those are exactly the items a missing shelving location strands.
		if (!item.shelving_library_code || item.shelving_library_code !== desk.library) return;
		// A hold collected at another library transits too, and rightly -- it is
		// travelling to the reader who asked for it. Absent means no patron request
		// reported one, which leaves the reshelving case and a hold collected right
		// here, which should have gone to the hold shelf instead.
		if (item.pickup_location_library && item.pickup_location_library !== desk.library) return;

		logger.warn(
			{
				barcode: item.barcode,
				binId,
				library: desk.library,
				circDesk: desk.circDesk,
				locationCode: item.shelving_location_code
			},
			'Item owned by this library went into transit on return; check the desk has this location attached with Reshelve enabled'
		);
	}
	private getCachedItem(barcode: string) {
		const cached = this.itemCache.get(barcode);
		if (cached) {
			this.itemCache.delete(barcode);
			this.itemCache.set(barcode, cached);
		}
		return cached;
	}

	private setCachedItem(barcode: string, identity: KnownItemIdentity): void {
		if (this.itemCache.has(barcode)) this.itemCache.delete(barcode);
		this.itemCache.set(barcode, identity);
		if (this.itemCache.size > 50) {
			const oldestKey = this.itemCache.keys().next().value;
			if (oldestKey !== undefined) this.itemCache.delete(oldestKey);
		}
	}

	private buildCoverUrl(seed: string, isbns: string[] = []): string | undefined {
		if (this.coverImageProvider) return buildProviderCoverUrl(this.coverImageProvider, isbns);
		return `https://picsum.dev/120/180?seed=${encodeURIComponent(seed)}`;
	}

	private resolveCheckoutDetails(context?: CheckoutContext): CheckoutDesk | LmsActionResult {
		const libraryFromContext = context?.library?.trim();
		const circDeskFromContext = context?.circDesk?.trim();

		if (libraryFromContext && circDeskFromContext) {
			return { library: libraryFromContext, circDesk: circDeskFromContext };
		}

		const profileId = context?.checkoutProfileId?.trim();
		if (profileId) {
			const profile = this.checkoutProfiles.get(profileId);
			if (!profile) {
				return { ok: false, reason: `Checkout profile "${profileId}" not found in config` };
			}
			return { library: profile.library, circDesk: profile.circulation_desk };
		}

		if (this.checkoutProfiles.size === 1) {
			const onlyProfile = Array.from(this.checkoutProfiles.values())[0];
			return { library: onlyProfile.library, circDesk: onlyProfile.circulation_desk };
		}

		if (this.checkoutProfiles.size === 0) {
			return {
				ok: false,
				reasonKey: 'error_no_checkout_profile'
			};
		}

		return {
			ok: false,
			reasonKey: 'error_multiple_checkout_profiles'
		};
	}

	private async parseErrorResponse(res: Response): Promise<{ reason: string; errors?: string[]; errorCodes?: string[] }> {
		const fallbackReason = `Request failed with status ${res.status}`;
		let bodyText: string | null;

		try {
			bodyText = await res.text();
			logger.debug({ bodyText }, 'Alma error response body');
		} catch (error) {
			logger.warn({ err: error }, 'Failed to read Alma error response body');
			return { reason: fallbackReason };
		}

		const errors = new Set<string>();
        const errorCodes = new Set<string>();
        const addErrorCode = (value?: unknown) => {
			if (typeof value === 'string') {
				const trimmedValue = value.trim();
				if (trimmedValue) errorCodes.add(trimmedValue);
			}
        };
		const addError = (value?: unknown) => {
			if (typeof value === 'string') {
				const trimmedValue = value.trim();
				if (trimmedValue) errors.add(trimmedValue);
			}
		};

		if (bodyText) {
			const trimmed = bodyText.trim();

			const contentType = res.headers.get('content-type') ?? '';
			const looksLikeJson =
				contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');

			if (looksLikeJson) {
				try {
					const parsed = JSON.parse(trimmed);
                    logger.debug({ parsedJson: parsed }, "Parsed Errors");
                    const errorList = parsed?.errorList?.error;
					const errorsArray = Array.isArray(errorList) ? errorList : errorList ? [errorList] : [];
					for (const err of errorsArray) {
						addError(err?.errorMessage);
                        addErrorCode(err?.errorCode);
					}
					addError(parsed?.errorMessage);
					addErrorCode(parsed?.errorCode);
				} catch (error) {
					logger.warn({ err: error, bodyText: trimmed }, 'Failed to parse Alma error JSON');
				}
			} else {
				const errorMessageMatches = [...trimmed.matchAll(/<errorMessage>([^<]+)<\/errorMessage>/gi)];
				const errorCodeMatches = [...trimmed.matchAll(/<errorCode>([^<]+)<\/errorCode>/gi)];
				for (const match of errorMessageMatches) {
					addError(match[1]);
				}
				for (const match of errorCodeMatches) {
					addErrorCode(match[1]);
                }
			}

			if (errors.size === 0) {
				addError(trimmed);
			}
		}

		const errorList = Array.from(errors);
        const errorCodeList = Array.from(errorCodes);
		return {
            errorCodes: errorCodeList.length ? errorCodeList : undefined,
			reason: errorList.length ? errorList.join('; ') : fallbackReason,
			errors: errorList.length ? errorList : undefined
		};
	}

	/**
	 * Resolves a desk for directive lookup only: an unusable context here means
	 * "no shelf instruction" rather than an error.
	 *
	 * Defers to `resolveCheckoutDetails` even without a context, so a
	 * single-profile deployment resolves the same desk as the borrow and return
	 * paths. Otherwise a terminal shows a directive on return but none in Buchinfo.
	 */
	private resolveDeskForDirective(context?: CheckoutContext): CheckoutDesk | undefined {
		const checkout = this.resolveCheckoutDetails(context);
		return 'library' in checkout ? checkout : undefined;
	}

	private mapLoanToMediaItem(
		loan: v.InferOutput<typeof ItemLoanSchema>,
		desk?: CheckoutDesk
	): MediaItem {
		const cachedIdentity = this.getCachedItem(loan.item_barcode);
		const isbns = cachedIdentity?.isbns;
		this.setCachedItem(loan.item_barcode, {
			mmsId: loan.mms_id,
			holdingId: loan.holding_id,
			itemId: loan.item_id,
			isbns
		});

		const mediaItem: MediaItem = {
			barcode: loan.item_barcode,
			title: loan.title,
			author: loan.author,
			year: loan.publication_year,
			edition: '',
			place: '',
			date: loan.publication_year,
			publisher: '',
			library: loan.library.desc ?? loan.library.value,
			location: loan.location_code.name ?? loan.location_code.value,
			shelfmark: loan.alternative_call_number ?? loan.call_number ?? '',
			loanDate: loan.loan_date,
			dueDate: loan.due_date,
			returnLibrary: loan.library.desc ?? loan.library.value,
			status: 'On loan',
			cover: this.buildCoverUrl(loan.title, isbns)
		};
		mediaItem.returnDirective = this.buildReturnDirective(mediaItem, desk);
		return mediaItem;
	}

	private inferRequestYear(request: v.InferOutput<typeof UserRequestSchema>): string | undefined {
		if (typeof request.publication_year === 'number') {
			return String(request.publication_year);
		}

		if (typeof request.publication_year === 'string' && request.publication_year.trim()) {
			return request.publication_year.trim();
		}

		const fromManualDescription = request.manual_description?.trim();
		if (fromManualDescription && /^\d{4}$/.test(fromManualDescription)) {
			return fromManualDescription;
		}

		return undefined;
	}

	private mapItemToMediaItem(
		itemData: v.InferOutput<typeof ItemSchema>,
		barcode: string,
		desk?: CheckoutDesk,
		requests: RequestFacts = {}
	): MediaItem {
		const isbns = extractIsbns(itemData.bib_data.isbn);
		const mediaItem: MediaItem = {
			barcode,
			title: itemData.bib_data.title,
			author: itemData.bib_data.author,
			edition: itemData.bib_data.complete_edition,
			place: itemData.bib_data.place_of_publication,
			date: itemData.bib_data.date_of_publication,
			publisher: itemData.bib_data.publisher_const,
			process_type: itemData.item_data.process_type?.value,
			library: itemData.item_data.library.desc,
			library_code: itemData.item_data.library.value,
			location: itemData.item_data.location.desc,
			location_code: itemData.item_data.location.value,
			shelving_library_code:
				itemData.holding_data.temp_library?.value || itemData.item_data.library.value,
			shelving_location_code:
				itemData.holding_data.temp_location?.value || itemData.item_data.location.value,
			shelfmark: itemData.item_data.alternative_call_number,
			status:
				itemData.item_data.base_status.desc + ': ' + (itemData.item_data.process_type?.desc ?? '-'),
			has_request: requests.hasRequest,
			pickup_location_library: requests.pickupLocationLibrary,
			cover: this.buildCoverUrl(itemData.bib_data.isbn ?? itemData.bib_data.title, isbns)
		};
		mediaItem.returnDirective = this.buildReturnDirective(mediaItem, desk);
		return mediaItem;
	}

	private buildFullRequestTitle(request: v.InferOutput<typeof UserRequestSchema>): string {
		const titleParts = [request.title].filter((part): part is string => Boolean(part?.trim()));

		const detailParts = [
			request.chapter_title,
			request.journal_title,
			request.volume,
			request.issue,
			request.pages
		].filter((part): part is string => Boolean(part?.trim()));

		if (detailParts.length > 0) {
			titleParts.push(detailParts.join(' | '));
		}

		if (request.author?.trim()) {
			titleParts.push(request.author.trim());
		}

		return titleParts.join(' - ') || request.request_id;
	}

	private mapRequestToLmsRequest(request: v.InferOutput<typeof UserRequestSchema>): LmsRequest {
		const placeInQueue =
			typeof request.place_in_queue === 'number'
				? request.place_in_queue
				: Number.parseInt(request.place_in_queue ?? '', 10);

		return {
			requestId: request.request_id,
			title: request.title ?? request.request_id,
			fullTitle: this.buildFullRequestTitle(request),
			author: request.author?.trim() || undefined,
			year: this.inferRequestYear(request),
			requestType: request.request_type,
			requestSubType: request.request_sub_type?.desc ?? request.request_sub_type?.value,
			pickupLocation: request.pickup_location ?? request.request_type,
			requestStatus: request.request_status,
			placeInQueue: Number.isNaN(placeInQueue) ? undefined : placeInQueue,
			requestDate: request.request_date,
			expiryDate: request.expiry_date,
			manualDescription: request.manual_description,
			itemId: request.item_id,
			shelfmark: request.shelf_mark ?? request.call_number
		};
	}

	private async fetchUserRequests(): Promise<v.InferOutput<typeof UserRequestSchema>[]> {
		if (!this.currentUserId) {
			return [];
		}

		const params = new URLSearchParams(this.params.toString());
		params.set('limit', '100');

		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(this.currentUserId)}/requests?${params.toString()}`
			);
		} catch {
			throw new Error('Network error while fetching user requests');
		}

		if (!res.ok) {
			throw new Error(`Error fetching user requests: ${res.statusText}`);
		}

		const requestsData = await res.json();
		const parsedRequestsData = v.safeParse(UserRequestsResponseSchema, requestsData);

		if (!parsedRequestsData.success) {
			logger.error({ issues: parsedRequestsData.issues }, 'Parsed requests data error');
			throw new Error('Invalid requests data format');
		}

		return parsedRequestsData.output.user_request ?? [];
	}

	constructor({
		apiKey,
		pinLogin,
		apiUrl = DEFAULT_API_URL,
		checkoutProfiles = [],
        translateAPIResponses = true,
		coverImageProvider
	}: AlmaLmsOptions) {
		if (!apiKey) {
			throw new Error('Alma API key is required');
		}

		this.apiUrl = apiUrl;
		this.apiKey = apiKey;
		this.returnDirectives = new Map();
		for (const profile of checkoutProfiles) {
			const key = returnDirectiveKey(profile.library, profile.circulation_desk);
			const returnDirectives = profile.return_directives;
			// A desk without directives is a configuration gap, not a fatal error: it
			// yields no shelf instruction while returns keep working.
			if (returnDirectives === undefined) {
				logger.warn(
					{ library: profile.library, circDesk: profile.circulation_desk },
					'No return directives configured for checkout profile'
				);
				continue;
			}
			logger.trace({ key, returnDirectives }, 'Mapped return directives to checkout desk');
			this.returnDirectives.set(key, returnDirectives);
		}
		this.pinLogin = pinLogin;
		this.coverImageProvider = coverImageProvider;
		this.checkoutProfiles = new Map(
			checkoutProfiles
				.filter((profile) => (profile.type ?? 'alma').toLowerCase() === 'alma')
				.map((profile) => [
					profile.id.trim(),
					{
						...profile,
						id: profile.id.trim(),
						library: profile.library.trim(),
						circulation_desk: profile.circulation_desk.trim()
					}
				])
		);

        this.translateAPIResponses = translateAPIResponses;

		this.params = new URLSearchParams({
			apikey: this.apiKey,
			lang: 'de',
			format: 'json'
		});

		//this.currentUserId= "25519017"; // Mock user ID for testing
	}

	// Check all critical Alma API endpoints for availability
	public async getHealth(): Promise<{ result: boolean; reason?: string; reasonKey?: string }> {
		const endpoints = [
			{ name: 'users', url: `${this.apiUrl}users/operation/test` },
			{ name: 'bibs', url: `${this.apiUrl}bibs/test` }
		];
		try {
			const responses = await Promise.all(
				endpoints.map((e) =>
					fetch(e.url + '?' + this.params.toString()).catch(
						(err) => ({ error: err, name: e.name }) as const
					)
				)
			);

			for (let i = 0; i < responses.length; i++) {
				const res = responses[i];
				const endpointName = endpoints[i].name;
				if ('error' in res) {
					return { result: false, reason: `${endpointName} endpoint error` };
				}
				if (res.status !== 200) {
					return { result: false, reason: `${endpointName} endpoint returned ${res.status}` };
				}
			}
			return { result: true };
		} catch {
			return { result: false, reasonKey: 'error_health_check_failed' };
		}
	}

	// get the Alma account of a user
	async getAccount(): Promise<{ name: string; fees: number; loans: number }> {
		if (this.currentUserId) {
			let res: Response;
			const expandedParams = new URLSearchParams(this.params.toString());
			expandedParams.append('expand', 'loans,fees');
			try {
				res = await fetch(
					`${this.apiUrl}users/${encodeURIComponent(this.currentUserId)}?` +
						expandedParams.toString()
				);
			} catch {
				throw new Error('Network error while fetching user account');
			}

			if (!res.ok) {
				throw new Error('Error fetching user account: ' + res.statusText);
			}

			const userData = await res.json();
			const parsedUserData = v.safeParse(UserSchema, userData);

			if (!parsedUserData.success) {
				throw new Error('Invalid user data format');
			}

			return {
				name: parsedUserData.output.full_name,
				fees: parsedUserData.output.fees ? parsedUserData.output.fees.value : 0,
				loans: parsedUserData.output.loans ? parsedUserData.output.loans.value : 0
			};
		}

		throw new Error('No user is currently logged in');
	}

	async getLoans(): Promise<MediaItem[]> {
		if (!this.currentUserId) {
			return [];
		}
		logger.debug({ user: this.currentUserId }, 'AlmaLMS.getLoans called');
		const borrowedItems: MediaItem[] = [];
		let res: Response;
		const expandedParams = new URLSearchParams(this.params.toString());
		expandedParams.append('limit', '100');
		expandedParams.append('offset', '0');
		try {
			res = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(this.currentUserId)}/loans?` +
					expandedParams.toString()
			);
		} catch {
			throw new Error('Network error while fetching user loans');
		}

		if (!res.ok) {
			throw new Error('Error fetching user loans: ' + res.statusText);
		}

		const loansData = await res.json();
		logger.trace({ loansData }, 'Raw loans response');
		const parsedLoansData = v.safeParse(ItemLoanResponseSchema, loansData);
		if (!parsedLoansData.success) {
			logger.error({ issues: parsedLoansData.issues }, 'Parsed loans data error');
			throw new Error('Invalid loans data format');
		}
		for (const loan of parsedLoansData.output.item_loan ?? []) {
			borrowedItems.push(this.mapLoanToMediaItem(loan));
		}
		return borrowedItems;
	}

	async getRequests(): Promise<LmsRequest[]> {
		if (!this.currentUserId) {
			return [];
		}

		const requests = await this.fetchUserRequests();

		return requests
			.filter((request) => request.request_status !== 'ON_HOLD_SHELF')
			.map((request) => this.mapRequestToLmsRequest(request))
			.sort((a, b) => (a.requestDate ?? '').localeCompare(b.requestDate ?? ''));
	}

	async getPickups(): Promise<LmsPickup[]> {
		if (!this.currentUserId) {
			return [];
		}

		const requests = await this.fetchUserRequests();

		return requests
			.filter((request) => request.request_status === 'ON_HOLD_SHELF')
			.map((request) => this.mapRequestToLmsRequest(request))
			.sort((a, b) => (a.expiryDate ?? '').localeCompare(b.expiryDate ?? ''));
	}

	async getFees(): Promise<LmsFee[]> {
		if (!this.currentUserId) {
			return [];
		}

		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(this.currentUserId)}/fees?${this.params.toString()}`
			);
		} catch {
			throw new Error('Network error while fetching user fees');
		}

		if (!res.ok) {
			throw new Error(`Error fetching user fees: ${res.statusText}`);
		}

		const feesData: unknown = await res.json();
		const parsedFeesData = v.safeParse(FeesResponseSchema, feesData);

		let feeEntries: unknown[] = [];
		let currency: string | undefined;

		if (parsedFeesData.success) {
			currency = extractValueDesc(parsedFeesData.output.currency).value;
			feeEntries = parsedFeesData.output.fee ?? [];
		} else {
			logger.warn(
				{ issues: parsedFeesData.issues, feesData },
				'Parsed fees data warning; using fallback mapper'
			);
			if (feesData && typeof feesData === 'object') {
				const raw = feesData as { fee?: unknown; currency?: unknown };
				currency = extractValueDesc(raw.currency).value;
				feeEntries = Array.isArray(raw.fee) ? raw.fee : [];
			}
		}

		return feeEntries
			.map((entry): LmsFee => {
				const fee = entry as {
					type?: unknown;
					balance?: unknown;
					status?: unknown;
					title?: unknown;
					author?: unknown;
					publication_year?: unknown;
					comment?: unknown;
					creation_time?: unknown;
				};

				const type = extractValueDesc(fee.type).desc ?? extractValueDesc(fee.type).value ?? 'Fee';
				const status = extractValueDesc(fee.status).desc ?? extractValueDesc(fee.status).value;
				const title = typeof fee.title === 'string' ? fee.title : undefined;
				const author = typeof fee.author === 'string' ? fee.author : undefined;
				const year =
					typeof fee.publication_year === 'number'
						? String(fee.publication_year)
						: typeof fee.publication_year === 'string'
							? fee.publication_year
							: undefined;
				const comment = typeof fee.comment === 'string' ? fee.comment : undefined;
				const creationTime = typeof fee.creation_time === 'string' ? fee.creation_time : undefined;

				return {
					type,
					balance: parseBalance(fee.balance),
					currency,
					status,
					title,
					author,
					year,
					comment,
					creationTime
				};
			})
			.sort((a, b) => (a.creationTime ?? '').localeCompare(b.creationTime ?? ''));
	}

	private async fetchUserData(user: string): Promise<AlmaUserData | null> {
		const params = new URLSearchParams(this.params.toString());
		params.set('user_id_type', 'all_unique');

		let response: Response;
		try {
			response = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(user)}?${params.toString()}`
			);
		} catch {
			this.currentUserId = undefined;
			throw new Error('Network error while verifying user');
		}

		if (!response.ok) return null;

		try {
			const userData = await response.json();
			const parsedUserData = v.safeParse(UserSchema, userData);

			if (!parsedUserData.success) return null;

			return userData as AlmaUserData;
		} catch {
			return null;
		}
	}

	private async verifyPinNumber(user: string, loginSecret: string): Promise<boolean> {
		const userData = await this.fetchUserData(user);
		return typeof userData?.pin_number === 'string' && userData.pin_number === loginSecret;
	}

	private async authenticateUser(user: string, loginSecret: string): Promise<boolean> {
		const authParams = new URLSearchParams(this.params.toString());
		authParams.set('op', 'auth');
		authParams.set('password', loginSecret);
		authParams.set('user_id_type', 'all_unique');
		let response: Response;
		try {
			response = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(user)}?${authParams.toString()}`,
				{
					method: 'POST'
				}
			);
		} catch {
			this.currentUserId = undefined;
			throw new Error('Network error while authenticating user');
		}

		if (!response.ok) {
			logger.debug({ response }, 'Raw login response');
			this.currentUserId = undefined;
			return false;
		}

		this.currentUserId = user;
		return true;
	}

	async resumeUserSession(user: string): Promise<boolean> {
		const trimmedUser = user?.trim();

		if (!trimmedUser) {
			this.currentUserId = undefined;
			return false;
		}

		this.currentUserId = trimmedUser;
		return true;
	}

	async checkIfUserBlocked(user: string): Promise<boolean> {
		const params = new URLSearchParams(this.params);
		params.set('view', 'full');
		params.set('user_id_type', 'all_unique');
		const response = await fetch(`${this.apiUrl}users/${encodeURIComponent(user)}?${params}`);
		if (!response.ok) throw new Error('Unable to fetch Alma user blocks');

		const parsed = v.safeParse(UserBlocksSchema, await response.json());
		if (!parsed.success) throw new Error('Invalid Alma user blocks response');

		let hasUnreadableBlock = false;
		for (const block of parsed.output.user_block ?? []) {
			const parsedBlock = v.safeParse(UserBlockSchema, block);
			if (!parsedBlock.success) hasUnreadableBlock = true;
			else if (parsedBlock.output.block_status === 'ACTIVE') return true;
		}
		if (hasUnreadableBlock) throw new Error('Invalid Alma user block status');
		return false;
	}

	async loginUser(user: string, loginSecret?: string): Promise<boolean> {
		const trimmedUser = user?.trim();
		const trimmedLoginSecret = loginSecret?.trim();

		if (!trimmedUser) {
			this.currentUserId = undefined;
			return false;
		}

		if (this.pinLogin) {
			if (!trimmedLoginSecret) {
				this.currentUserId = undefined;
				return false;
			}

			const pinVerified = await this.verifyPinNumber(trimmedUser, trimmedLoginSecret);
			if (pinVerified) {
				this.currentUserId = trimmedUser;
				return true;
			}

			return this.authenticateUser(trimmedUser, trimmedLoginSecret);
		}

		// If the same user is already active and no login secret check is requested, skip revalidation.
		if (this.currentUserId === trimmedUser && !trimmedLoginSecret) {
			return true;
		}

		// TODO: Alma API key auth does not support password verification; keep the parameter for future SSO
		const userData = await this.fetchUserData(trimmedUser);

		if (!userData) {
			this.currentUserId = undefined;
			return false;
		}

		this.currentUserId = trimmedUser;
		return true;
	}

	async logoutUser(): Promise<boolean> {
		this.currentUserId = undefined;
		return true;
	}

	async getItem(
		barcode: string,
		context?: CheckoutContext,
		observation?: ItemObservationLookup
	): Promise<MediaItem | null> {
		if (observation?.includeLoanEvidence && observation.allowMetadataFallback) {
			try {
				return await this.getItem(barcode, context, { includeLoanEvidence: true });
			} catch {
				// Loan evidence is optional for Return. An ordinary item lookup can still allow scan-in.
				return this.getItem(barcode, context, { includeLoanEvidence: false });
			}
		}
		// Always fetch fresh data (do not return cached value here)
		const expansion = observation?.includeLoanEvidence ? '&expand=due_date' : '';
		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}items?item_barcode=${encodeURIComponent(barcode)}&${this.params}${expansion}`
			);
		} catch {
			throw new Error('Network error while fetching item');
		}
		//console.log('AlmaLMS.item() called with barcode:', barcode);

		if (!res.ok) {
			logger.error(
				observation ? { status: res.status } : { barcode, status: res.status },
				'Failed to fetch item from Alma'
			);
			throw new Error('Error fetching item: ' + res.statusText);
		}

		const itemData = await res.json();
		if (!observation) logger.trace({ itemData }, 'Raw item response');
		const parsedItemData = v.safeParse(ItemSchema, itemData);
		if (!parsedItemData.success) {
			throw new Error('Invalid item data format');
		}
		const ids = {
			mmsId: parsedItemData.output.bib_data.mms_id,
			holdingId: parsedItemData.output.holding_data.holding_id,
			itemId: parsedItemData.output.item_data.pid
		};
		// Buchinfo has to name the same cart the return will, so it needs the same
		// inputs -- including the requests call when a rule routes on one.
		const desk = this.resolveDeskForDirective(context);
		const requests = this.directivesNeedRequestData(desk)
			? await this.fetchRequestFacts(ids, Boolean(observation))
			: {};
		const result = this.mapItemToMediaItem(parsedItemData.output, barcode, desk, requests);
		if (observation?.includeLoanEvidence)
			result.loanEvidence = ordinaryLoanEvidence(parsedItemData.output.item_data, barcode);
		this.setCachedItem(barcode, {
			mmsId: parsedItemData.output.bib_data.mms_id,
			holdingId: parsedItemData.output.holding_data.holding_id,
			itemId: parsedItemData.output.item_data.pid,
			isbns: extractIsbns(parsedItemData.output.bib_data.isbn)
		});
		return result;
	}

	async borrowItem(barcode: string, context?: CheckoutContext): Promise<LmsActionResult> {
		logger.debug({ barcode }, 'AlmaLMS.borrowItem called');

		if (!this.currentUserId) {
			return { ok: false, reasonKey: 'error_no_user_logged_in' };
		}

		const checkout = this.resolveCheckoutDetails(context);
		if (!('library' in checkout)) {
			return checkout;
		}

		const loanPayload = {
			library: { value: checkout.library },
			circ_desk: { value: checkout.circDesk }
			//request_id: undefined // optional; include a value when a specific request ID is available
		};
		let res: Response;
		try {
			logger.debug({ user: this.currentUserId, barcode }, 'Sending borrow request');
			res = await fetch(
				`${this.apiUrl}users/${encodeURIComponent(this.currentUserId)}/loans?item_barcode=${encodeURIComponent(barcode)}&` +
					this.params.toString(),
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(loanPayload)
				}
			);
			logger.info(
				{ status: res.status, barcode, user: this.currentUserId },
				'Borrow request response'
			);
		} catch (error) {
			logger.error({ err: error }, 'Network error while borrowing item');
			return { ok: false, reasonKey: 'error_network_borrow' };
		}

		if (!res.ok) {
			const parsedError = await this.parseErrorResponse(res);
			logger.error(
				{ barcode, status: res.status, reason: parsedError.reason },
				'Failed to borrow item from Alma'
			);

            if (this.translateAPIResponses && parsedError.errorCodes !== undefined) {
                const translatedReason = this.translateAlmaErrorMessage(parsedError.errorCodes[0]);
                logger.debug(
                    { errorCodes:
                        parsedError.errorCodes !== undefined ?
                        parsedError.errorCodes[0] :
                        parsedError.errorCodes
                    },
                    "ERROR CODES"
                );
                return { 
                    ok: false,
                    reason: translatedReason,
                    errors: parsedError.errors,
                    status: res.status
                };
            } else {
                logger.error(
                    { errorCodes:
                        parsedError.errorCodes !== undefined ?
                        parsedError.errorCodes[0] :
                        parsedError.errorCodes
                    },
                    "Error not translated, add a translator to ALMA_ERROR_TRANSLATORS in alma.ts."
                );
                return {
                    ok: false,
                    reason: parsedError.reason,
                    errors: parsedError.errors,
                    status: res.status
                };
            }
		}

		let parsedBody: unknown;
		try {
			const rawText = await res.text();
			parsedBody = JSON.parse(rawText);
		} catch (error) {
			logger.error({ err: error }, 'Failed to parse Alma borrow response');
			return { ok: false, reasonKey: 'error_unexpected_alma_response' };
		}

		logger.trace({ itemData: parsedBody }, 'Raw borrow item response');
		const parsedLoanData = v.safeParse(ItemLoanSchema, parsedBody);
		if (!parsedLoanData.success) {
			logger.error({ issues: parsedLoanData.issues }, 'Parsed loan data error');
			return { ok: false, reasonKey: 'error_invalid_loan_data' };
		}

		const mediaItem = this.mapLoanToMediaItem(parsedLoanData.output);
		return { ok: true, item: mediaItem, messageKey: 'successfully_borrowed_message' };
	}

	async returnItem(barcode: string, context?: CheckoutContext): Promise<LmsActionResult> {
		const checkout = this.resolveCheckoutDetails(context);
		if (!('library' in checkout)) {
			return checkout;
		}

		let ids = this.getCachedItem(barcode);
		if (!ids) {
			try {
				await this.getItem(barcode); // refresh caches
			} catch (error) {
				logger.warn({ err: error, barcode }, 'Failed to refresh cached item before return');
			}
			ids = this.getCachedItem(barcode);
		}
		if (!ids) {
			return { ok: false, reasonKey: 'error_item_not_found_for_barcode' };
		}
		const { mmsId, holdingId, itemId } = ids;

		let res: Response;
		try {
			res = await fetch(
				`${this.apiUrl}bibs/${encodeURIComponent(mmsId)}` +
					`/holdings/${encodeURIComponent(holdingId)}` +
					`/items/${encodeURIComponent(itemId)}?` +
					`op=scan&library=${encodeURIComponent(checkout.library)}&circ_desk=${encodeURIComponent(checkout.circDesk)}&` +
					this.params.toString(),
				{ method: 'POST' }
			);
		} catch (error) {
			logger.error({ err: error }, 'Network error while returning item');
			return { ok: false, reasonKey: 'error_network_return' };
		}

		if (!res.ok) {
			const parsedError = await this.parseErrorResponse(res);
			logger.error(
				{ barcode, status: res.status, reason: parsedError.reason },
				'Failed to return item from Alma'
			);
			return {
				ok: false,
				reason: parsedError.reason,
				errors: parsedError.errors,
				status: res.status
			};
		}

		let parsedBody: unknown;
		try {
			const rawText = await res.text();
			parsedBody = JSON.parse(rawText);
		} catch (error) {
			logger.error({ err: error }, 'Failed to parse Alma return response');
			return { ok: false, reasonKey: 'error_unexpected_alma_response' };
		}

		logger.trace({ itemData: parsedBody }, 'Raw return item response');
		const parsedItemData = v.safeParse(ItemSchema, parsedBody);

		if (!parsedItemData.success) {
			logger.error({ issues: parsedItemData.issues }, 'Parsed return item data error');
			return { ok: false, reasonKey: 'error_invalid_return_data' };
		}

		const returnIds = {
			mmsId: parsedItemData.output.bib_data.mms_id,
			holdingId: parsedItemData.output.holding_data.holding_id,
			itemId: parsedItemData.output.item_data.pid
		};
		// After the scan-in, because that is when the request state the cart routes
		// on is the state the item is actually in.
		const requests = this.directivesNeedRequestData(checkout)
			? await this.fetchRequestFacts(returnIds)
			: {};
		const mediaItem = this.mapItemToMediaItem(parsedItemData.output, barcode, checkout, requests);
		this.setCachedItem(barcode, {
			mmsId: parsedItemData.output.bib_data.mms_id,
			holdingId: parsedItemData.output.holding_data.holding_id,
			itemId: parsedItemData.output.item_data.pid,
			isbns: extractIsbns(parsedItemData.output.bib_data.isbn)
		});

		// The cart is only known once Alma has answered, so resolving a transit the
		// cart does not want is necessarily a second call rather than a parameter
		// on the first one.
		const matchedBinId = mediaItem.returnDirective?.binId;
		if (matchedBinId) {
			const destination = this.findDirectiveConfig(matchedBinId, checkout)?.complete_transit_at;
			if (destination) {
				await this.completeTransit(returnIds, destination, barcode);
			} else {
				this.warnOnUnexpectedTransit(mediaItem, checkout, matchedBinId);
			}
		}

		return {
			ok: true,
			item: mediaItem,
			messageKey: 'successfully_returned_message',
			directive: mediaItem.returnDirective
		};
	}

	// TODO this one is unimplemented in the mock LMS
	/*async getFees(userId?: string): Promise<number> {
		const id = userId ?? this.currentUserId;
		if (!id) return 0;
		try {
			await fetch(`${this.baseTarget}/almaws/v1/users/${encodeURIComponent(id)}/fees`);
		} catch {
			// Swallow errors and fall back to mock response
		}
		return 0; // Mock response until real Fees mapping is implemented
	}*/
}
