import type { PLACE_FIELDS } from './constants.ts';

export type DeliveryMode = 'console' | 'max';

export interface Config {
  mode: DeliveryMode;
  pollSeconds: number;
  filters: Filters;
}

export interface Filters {
  countryIds: number[];
  regionIds: number[];
  minTonnage: number | null;
  maxTonnage: number | null;
  bodyTypeIds: string[];
}

export interface Place {
  cityId: number | null;
  regionId: number | null;
  countryId: number | null;
}

interface Route {
  from: Place;
  to: Place;
  distance: number | null;
  truckCount: number | null;
  startingBid: number | null;
}

export interface Truck {
  capacity: number | null;
  bodyMask: string | null;
}

interface Phase {
  type: number;
  name: string | null;
  start: string | null;
  end: string | null;
}

interface Trip {
  routes: Route[];
  trucks: Truck[];
}

export interface Tender {
  id: number;
  status: number;
  stage: number | null;
  changedAt: string | null;
  closedAt: string | null;
  removedAt: string | null;
  subject: string | null;
  cargo: string | null;
  currencyId: number | null;
  contractValue: number | null;
  contractVolume: number | null;
  volumeUnit: number | null;
  intensityMin: number | null;
  intensityMax: number | null;
  intensityUnit: number | null;
  intensityPeriod: number | null;
  phases: Phase[];
  trips: Trip[];
}

export interface TenderEvent {
  id: string;
  kind: 'new' | 'changed' | 'removed';
  before: Tender | null;
  tender: Tender;
  reason: string | null;
}

export type TenderField = [name: string, value: (tender: Tender) => unknown];

export type PlaceKind = keyof typeof PLACE_FIELDS;
export type AtiRow = Record<string, unknown>;
export type AtiPlaceLookup = Record<PlaceKind, (AtiRow | null)[]>;

export interface AtiTenderItem {
  tender: AtiRow;
}

export interface AtiSearchResponse {
  count: number;
  tenders: AtiTenderItem[];
  is_boards_service_unavailable?: boolean;
}

export interface TenderPage {
  count: number;
  tenders: Tender[];
}

export type GetTenderPage = (skip: number) => Promise<TenderPage>;

export interface StoredTender {
  id: number;
  snapshot: string;
  missing: number;
  last_seen: number;
}

export interface PendingDelivery {
  event: TenderEvent;
  attemptedAt: number | null;
}

export type PlaceName = (place: Place) => string;
export type ResolvePlaceNames = (tenders: Tender[]) => Promise<PlaceName>;
export type Log = (message: string) => void;

export interface Notice {
  title: string;
  lines: string[];
  url?: string;
  marker: string;
}

export interface Messenger {
  readonly target: string;
  send(notice: Notice): Promise<string>;
  find(notice: Notice, attemptedAt: number): Promise<string | null>;
}

interface MaxMessageBody {
  text?: string;
  mid?: string;
}

export interface MaxSendResponse {
  message?: { body?: MaxMessageBody };
}

export interface MaxHistoryResponse {
  messages: { timestamp: number; body?: MaxMessageBody }[];
}

export interface MaxMemberResponse {
  is_admin?: boolean;
  is_owner?: boolean;
}
