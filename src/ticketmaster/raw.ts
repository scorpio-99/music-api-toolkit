// The Discovery API's resources as the API is observed to send them. Internal: the transform
// reads them defensively, so every field is optional here, the ids and the page figures
// included: one off-contract record must not cost its whole page.

export interface TicketmasterRawImage {
	url?: string;
	ratio?: string;
	width?: number;
	height?: number;
	fallback?: boolean;
	attribution?: string;
}

export interface TicketmasterRawNamed {
	id?: string;
	name?: string;
}

export interface TicketmasterRawClassification {
	primary?: boolean;
	segment?: TicketmasterRawNamed;
	genre?: TicketmasterRawNamed;
	subGenre?: TicketmasterRawNamed;
	type?: TicketmasterRawNamed;
	subType?: TicketmasterRawNamed;
	family?: boolean;
}

export interface TicketmasterRawExternalLink {
	id?: string;
	url?: string;
}

export type TicketmasterRawExternalLinks = Record<string, TicketmasterRawExternalLink[] | undefined>;

export interface TicketmasterRawUpcomingEvents {
	_total?: number;
	[source: string]: number | undefined;
}

export interface TicketmasterRawVenue {
	id?: string;
	name?: string;
	type?: string;
	url?: string;
	locale?: string;
	postalCode?: string;
	timezone?: string;
	city?: { name?: string };
	state?: { name?: string; stateCode?: string };
	country?: { name?: string; countryCode?: string };
	address?: { line1?: string; line2?: string };
	/** Observed as strings; a number is read the same way. */
	location?: { longitude?: string | number; latitude?: string | number };
	images?: TicketmasterRawImage[];
	upcomingEvents?: TicketmasterRawUpcomingEvents;
}

export interface TicketmasterRawAttraction {
	id?: string;
	name?: string;
	type?: string;
	url?: string;
	locale?: string;
	images?: TicketmasterRawImage[];
	classifications?: TicketmasterRawClassification[];
	externalLinks?: TicketmasterRawExternalLinks;
	aliases?: string[];
	upcomingEvents?: TicketmasterRawUpcomingEvents;
}

export interface TicketmasterRawEventDates {
	start?: {
		localDate?: string;
		localTime?: string;
		dateTime?: string;
		dateTBD?: boolean;
		dateTBA?: boolean;
		timeTBA?: boolean;
		noSpecificTime?: boolean;
	};
	end?: { localDate?: string; localTime?: string; dateTime?: string };
	timezone?: string;
	status?: { code?: string };
	spanMultipleDays?: boolean;
}

export interface TicketmasterRawPromoter {
	id?: string;
	name?: string;
	description?: string;
}

export interface TicketmasterRawEvent {
	id?: string;
	name?: string;
	type?: string;
	url?: string;
	locale?: string;
	description?: string;
	info?: string;
	pleaseNote?: string;
	images?: TicketmasterRawImage[];
	dates?: TicketmasterRawEventDates;
	sales?: {
		public?: { startDateTime?: string; endDateTime?: string; startTBD?: boolean; startTBA?: boolean };
		presales?: { name?: string; startDateTime?: string; endDateTime?: string }[];
	};
	classifications?: TicketmasterRawClassification[];
	priceRanges?: { type?: string; currency?: string; min?: number; max?: number }[];
	seatmap?: { staticUrl?: string };
	ticketLimit?: { info?: string };
	ageRestrictions?: { legalAgeEnforced?: boolean };
	doorsTimes?: { localDate?: string; localTime?: string; dateTime?: string };
	ticketing?: { safeTix?: { enabled?: boolean }; allInclusivePricing?: { enabled?: boolean } };
	promoter?: TicketmasterRawPromoter;
	promoters?: TicketmasterRawPromoter[];
	_embedded?: { venues?: TicketmasterRawVenue[]; attractions?: TicketmasterRawAttraction[] };
}

export interface TicketmasterRawPage {
	size?: number;
	totalElements?: number;
	totalPages?: number;
	number?: number;
}

export interface TicketmasterRawCollection<K extends string, T> {
	_embedded?: { [P in K]?: T[] };
	_links?: { self?: { href?: string }; next?: { href?: string } };
	page?: TicketmasterRawPage;
}

/** An error body: the gateway's `fault` (observed: on a 429 `errorcode` names the budget that
 *  ran out) or the Discovery API's own `errors` list (assumed shape). */
export interface TicketmasterRawFault {
	fault?: { faultstring?: string; detail?: { errorcode?: string } };
	errors?: { code?: string }[];
}
