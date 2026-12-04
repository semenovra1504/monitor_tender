import { ACTIVE_STATUSES, ARCHIVE_STATUSES, ATI_ORIGIN, HTTP_TIMEOUT_MS, JSON_HEADERS, PLACE_FIELDS } from './constants.ts';
import { parseTender } from './tender.ts';
import type { AtiPlaceLookup, AtiSearchResponse, GetTenderPage, PlaceKind, Tender, TenderPage } from './types.ts';

export class AtiClient {
  private readonly wait: () => Promise<void>;
  private readonly signal: AbortSignal;

  constructor(wait: () => Promise<void>, signal: AbortSignal) {
    this.wait = wait;
    this.signal = signal;
  }

  private async request(path: string, body: object): Promise<unknown> {
    await this.wait();
    const response = await fetch(new URL(path, ATI_ORIGIN), {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'X-Client-Name': 'tenders-search-ssr' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
    });
    if (!response.ok) throw new Error('ATI.SU вернула HTTP ' + response.status);
    return response.json();
  }

  active(): Promise<Tender[]> {
    return collectActive(skip => this.search(skip, ACTIVE_STATUSES));
  }

  archive(): Promise<TenderPage> {
    return this.search(0, ARCHIVE_STATUSES);
  }

  private async search(skip: number, statuses: readonly number[]): Promise<TenderPage> {
    const result = await this.request('/gw/tenders/public/v1/tenders/search', {
      take: 200,
      skip,
      order_by: 0,
      tender_statuses: statuses.map(String),
    }) as AtiSearchResponse;
    if (!Number.isSafeInteger(result.count) || result.count < 0 ||
        !Array.isArray(result.tenders) || result.is_boards_service_unavailable) {
      throw new Error('ATI.SU вернула неполную выдачу');
    }
    return { count: result.count, tenders: result.tenders.map(parseTender) };
  }

  async places(kind: PlaceKind, ids: number[]): Promise<Record<number, string>> {
    const result = await this.request('/gw/gis-dict/public/v1/geo/' + kind + '/by-ids', { ids }) as AtiPlaceLookup;
    const field = PLACE_FIELDS[kind].api;
    const names: Record<number, string> = {};
    for (const row of result[kind]) {
      const id = row?.[field + '_id'];
      const name = row?.clarified_name ?? row?.[field + '_name'] ?? row?.name;
      if (typeof id === 'number' && typeof name === 'string') names[id] = name;
    }
    return names;
  }
}

export async function collectActive(getPage: GetTenderPage): Promise<Tender[]> {
  const tenders = new Map<number, Tender>();
  let total: number | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await getPage(tenders.size);
    total ??= result.count;
    if (result.count !== total || (!result.tenders.length && tenders.size !== total)) {
      throw new Error('Выдача ATI.SU изменилась во время чтения');
    }
    for (const tender of result.tenders) {
      if (!ACTIVE_STATUSES.includes(tender.status)) throw new Error('Неожиданный статус в активной выдаче');
      if (tenders.has(tender.id)) throw new Error('ATI.SU вернула тендер дважды: №' + tender.id);
      tenders.set(tender.id, tender);
    }
    if (tenders.size === total) return [...tenders.values()];
    if (tenders.size > total) throw new Error('В выдаче ATI.SU больше записей, чем в count');
  }
  throw new Error('Активная выдача ATI.SU не уместилась в 10 страниц');
}
