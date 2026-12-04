export const ATI_ORIGIN = 'https://ati.su';
export const MAX_ORIGIN = 'https://platform-api2.max.ru';
export const JSON_HEADERS = { 'Content-Type': 'application/json' };
export const HTTP_TIMEOUT_MS = 12_000;
export const DATABASE_PATH = 'data/monitor.sqlite';

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const ATI_REQUEST_INTERVAL_MS = MINUTE_MS;
export const DELIVERY_RETRY_MS = MINUTE_MS;

export const TENDER_STATUS = {
  ANNOUNCED: 1,
  ACTIVE: 2,
  COMPLETED: 3,
  CANCELLED: 4,
} as const;

export const ACTIVE_STATUSES: readonly number[] = [TENDER_STATUS.ANNOUNCED, TENDER_STATUS.ACTIVE];
export const ARCHIVE_STATUSES: readonly number[] = [TENDER_STATUS.COMPLETED, TENDER_STATUS.CANCELLED];

export const CHANGE = { status: 'статус', cost: 'стоимость контракта' } as const;

export const PLACE_FIELDS = {
  cities: { api: 'city', point: 'cityId' },
  regions: { api: 'region', point: 'regionId' },
  countries: { api: 'country', point: 'countryId' },
} as const;

export const STATE_KEYS = {
  baseline: 'baseline_at',
  nextAtiRequest: 'next_ati_request',
  deliveryTarget: 'delivery_target',
  placeNames: 'place_names',
} as const;
