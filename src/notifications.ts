import { readFileSync } from 'node:fs';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import dictionaries from './dictionaries.json' with { type: 'json' };
import type { AtiClient } from './ati.ts';
import {
  ATI_ORIGIN, CHANGE, DELIVERY_RETRY_MS, HTTP_TIMEOUT_MS, JSON_HEADERS, MAX_ORIGIN, PLACE_FIELDS, STATE_KEYS, TENDER_STATUS,
} from './constants.ts';
import type { Store } from './database.ts';
import { changes } from './tender.ts';
import type {
  DeliveryMode, Log, MaxHistoryResponse, MaxMemberResponse, MaxSendResponse, Messenger, Notice,
  PlaceKind, PlaceName, ResolvePlaceNames, Tender, TenderEvent,
} from './types.ts';

const bodyTypes: Record<string, string> = dictionaries.bodyTypes;
const currencies: Record<string, string> = dictionaries.currencies;
const locale = 'ru-RU';
const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
const moscow = new Intl.DateTimeFormat(locale, { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
const statuses: Record<number, string> = {
  0: 'неизвестен',
  [TENDER_STATUS.ANNOUNCED]: 'анонсирован',
  [TENDER_STATUS.ACTIVE]: 'активен',
  [TENDER_STATUS.COMPLETED]: 'завершён',
  [TENDER_STATUS.CANCELLED]: 'отменён',
};
const maxRoutes = 5;
const placeNameLimit = 56;
const maxHistoryLimit = 100;
const unknownPlace = 'пункт не указан';
const placeKinds = Object.keys(PLACE_FIELDS) as PlaceKind[];

export async function resolvePlaces(source: AtiClient, store: Store, tenders: Tender[]): Promise<PlaceName> {
  const names: Record<string, string> = {
    'countries:1': 'Россия',
    ...JSON.parse(store.getState(STATE_KEYS.placeNames) ?? '{}'),
  };
  const points = new Set(tenders.flatMap(tender => tender.trips.flatMap(trip => trip.routes)
    .slice(0, maxRoutes).flatMap(route => [route.from, route.to])));
  for (const kind of placeKinds) {
    const field = PLACE_FIELDS[kind].point;
    const ids = [...new Set([...points].map(point => point[field]).filter(id => id !== null))];
    const missing = ids.filter(id => !Object.hasOwn(names, kind + ':' + id));
    if (missing.length) {
      try {
        const loaded = await source.places(kind, missing);
        for (const id of missing) names[kind + ':' + id] = loaded[id] ?? '';
        store.setState(STATE_KEYS.placeNames, JSON.stringify(names));
      } catch (error) {
        console.warn('Справочник мест недоступен:', String(error));
        break;
      }
    }
    for (const point of points) if (names[kind + ':' + point[field]]) points.delete(point);
  }
  return point => placeKinds.map(kind => names[kind + ':' + point[PLACE_FIELDS[kind].point]]).find(Boolean)
    ?? (point.cityId ? 'город №' + point.cityId : point.regionId ? 'регион №' + point.regionId
      : point.countryId ? 'страна №' + point.countryId : unknownPlace);
}

function date(value: string | null | undefined): string {
  return value ? moscow.format(new Date(value)) + ' МСК' : 'не указан';
}

function money(value: number | null, tender: Tender): string {
  if (value === null) return 'сумма не указана';
  return amount.format(value) + ' ' + (currencies[String(tender.currencyId)] ?? '(валюта не указана)');
}

function body(mask: string | null): string {
  if (!mask || mask === '0') return 'кузов не указан';
  if (bodyTypes[mask]) return bodyTypes[mask];
  const bits = BigInt(mask);
  const names = Object.entries(bodyTypes).filter(([id]) => {
    const bit = BigInt(id);
    return bit !== 0n && (bit & (bit - 1n)) === 0n && (bits & bit) === bit;
  }).map(([, name]) => name);
  return names.join(', ') || 'кузов №' + mask;
}

function intensity(tender: Tender): string {
  const { intensityMin: min, intensityMax: max, intensityUnit, intensityPeriod } = tender;
  const unit = ['', 'рейсов', 'т', 'м³'][intensityUnit ?? 0];
  const period = ['', 'в день', 'в неделю', 'в месяц'][intensityPeriod ?? 0];
  if (!unit || !period || (min === null && max === null)) return 'не указана';
  const range = min === null ? 'до ' + max : max === null ? 'от ' + min : min === max ? min : min + '–' + max;
  return [range, unit, period].join(' ');
}

export function makeNotice(event: TenderEvent, placeName: PlaceName): Notice {
  const { tender, before, kind, reason } = event;
  const headings = { new: 'Новый тендер', changed: 'Тендер изменился', removed: 'Тендер закрыт или снят с выдачи' };
  const lines = reason ? [reason] : [];
  const notice = {
    title: headings[kind] + ' №' + tender.id,
    lines,
    url: new URL('/tenders/' + tender.id, ATI_ORIGIN).href,
    marker: 'ATI-' + event.id,
  };
  if (kind === 'removed') {
    if (tender.removedAt || tender.closedAt) lines.push('Дата ATI.SU: ' + date(tender.removedAt ?? tender.closedAt));
    return notice;
  }

  const deadline = (card: Tender) => date(card.phases.find(phase => phase.type === 0)?.end);
  if (kind === 'changed' && before) {
    const fields = changes(before, tender);
    if (fields.length) lines.push('Изменилось: ' + fields.join(', '));
    if (deadline(before) !== deadline(tender)) lines.push('Приём предложений: ' + deadline(before) + ' → ' + deadline(tender));
    if (fields.includes(CHANGE.cost)) lines.push('Контракт: ' + money(before.contractValue, before) + ' → ' + money(tender.contractValue, tender));
    if (fields.includes(CHANGE.status)) lines.push('Статус: ' + (statuses[before.status] ?? before.status) + ' → ' + (statuses[tender.status] ?? tender.status));
    return notice;
  }

  const routes = tender.trips.flatMap(trip => trip.routes.map(route => ({ route, trucks: trip.trucks })));
  const shipping = tender.phases.find(phase => phase.type === 1);
  lines.push('Груз: ' + (tender.cargo ?? tender.subject ?? 'не указан').slice(0, 170));
  for (const { route, trucks } of routes.slice(0, maxRoutes)) {
    const transport = trucks.map(truck => body(truck.bodyMask) + (truck.capacity ? ', ' + truck.capacity + ' т' : '')).join(' / ');
    const details = [
      route.distance ? route.distance + ' км' : 'расстояние не указано',
      route.truckCount ? 'машин: ' + route.truckCount : 'число машин не указано',
      transport.slice(0, 120) || 'транспорт не указан',
      route.startingBid ? 'старт ' + money(route.startingBid, tender) : '',
    ];
    const from = placeName(route.from).slice(0, placeNameLimit);
    const to = placeName(route.to).slice(0, placeNameLimit);
    lines.push([from + ' → ' + to, ...details.filter(Boolean)].join(' · '));
  }
  if (routes.length > maxRoutes) lines.push('Ещё маршрутов в карточке: ' + (routes.length - maxRoutes));
  lines.push('Интенсивность: ' + intensity(tender), 'Приём предложений до ' + deadline(tender));
  lines.push('Перевозки: ' + (shipping ? date(shipping.start) + ' → ' + date(shipping.end) : 'период не указан'));
  lines.push('Контракт: ' + money(tender.contractValue, tender));
  const price = tender.currencyId === 1 && tender.volumeUnit === 1 && tender.contractValue &&
    tender.contractVolume && Number.isInteger(tender.contractVolume)
    ? amount.format(tender.contractValue / tender.contractVolume) + ' ₽/рейс в среднем'
    : '₽/рейс рассчитать нельзя по опубликованным данным';
  lines.push('Цена: ' + price);
  return notice;
}

export function noticeHtml(notice: Notice): string {
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const footer = notice.url ? '<a href="' + notice.url + '">Открыть тендер</a>\n' + notice.marker : notice.marker;
  const lines = ['<b>' + escape(notice.title) + '</b>', ...notice.lines.map(escape)];
  while ([...lines, footer].join('\n').length > 3900) lines.pop();
  return [...lines, footer].join('\n');
}

class Rejected extends Error {}

export class MaxMessenger implements Messenger {
  readonly target: string;
  private readonly token: string;
  private readonly chatId: string;
  private readonly fetch: typeof fetch;

  constructor(token: string, chatId: string, request = fetch) {
    this.token = token;
    this.chatId = chatId;
    this.fetch = request;
    this.target = 'max:' + chatId;
  }

  private messagesPath(params: Record<string, string>): string {
    return '/messages?' + new URLSearchParams({ chat_id: this.chatId, ...params });
  }

  private call(path: string, body?: object): Promise<Response> {
    return this.fetch(new URL(path, MAX_ORIGIN), {
      method: body ? 'POST' : 'GET',
      headers: { ...JSON_HEADERS, Authorization: this.token },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  }

  async send(notice: Notice): Promise<string> {
    const response = await this.call(this.messagesPath({ disable_link_preview: 'true' }), {
      text: noticeHtml(notice), format: 'html',
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      throw new Rejected('MAX отклонил сообщение, HTTP ' + response.status);
    }
    if (!response.ok) throw new Error('MAX вернул HTTP ' + response.status);
    const result = await response.json() as MaxSendResponse;
    const id = result.message?.body?.mid;
    if (!id) throw new Error('MAX не вернул ID сообщения');
    return id;
  }

  async find(notice: Notice, attemptedAt: number): Promise<string | null> {
    const response = await this.call(this.messagesPath({ count: String(maxHistoryLimit) }));
    if (!response.ok) throw new Error('История MAX недоступна, HTTP ' + response.status);
    const { messages } = await response.json() as MaxHistoryResponse;
    const found = messages.find(item => item.body?.text?.includes(notice.marker));
    if (found) {
      if (!found.body?.mid) throw new Error('В истории MAX сообщение без ID');
      return found.body.mid;
    }
    const member = await this.call('/chats/' + this.chatId + '/members/me');
    const rights = await member.json() as MaxMemberResponse;
    if (!member.ok || (!rights.is_admin && !rights.is_owner)) throw new Error('Для сверки нужны права администратора MAX');
    if (messages.length >= maxHistoryLimit && !messages.some(item => item.timestamp < attemptedAt - 10_000)) {
      throw new Error('Последние ' + maxHistoryLimit + ' сообщений MAX не покрывают время отправки');
    }
    return null;
  }
}

export function messenger(mode: DeliveryMode): Messenger {
  if (mode === 'console') return {
    target: mode,
    async send(notice) {
      console.log([notice.title, ...notice.lines, ...(notice.url ? [notice.url] : []), notice.marker].join('\n'));
      return notice.marker;
    },
    async find() { return null; },
  };
  const token = process.env.MAX_BOT_TOKEN?.trim();
  const chatId = process.env.MAX_CHAT_ID?.trim();
  if (!token || !chatId || !/^-?\d+$/.test(chatId)) throw new Error('Укажите MAX_BOT_TOKEN и числовой MAX_CHAT_ID в .env');
  const certificate = process.env.MAX_CA_CERT_FILE;
  if (certificate) setDefaultCACertificates([...getCACertificates(), readFileSync(certificate, 'utf8')]);
  return new MaxMessenger(token, chatId);
}

export async function deliverPending(
  store: Store, client: Messenger, names: ResolvePlaceNames,
  log: Log, signal: AbortSignal, delayMs = 550,
): Promise<void> {
  const pending = store.due();
  if (!pending.length || signal.aborted) return;
  const newTenders = pending.filter(({ event }) => event.kind === 'new').map(({ event }) => event.tender);
  const placeName = newTenders.length ? await names(newTenders) : () => unknownPlace;
  for (const { event, attemptedAt } of pending) {
    if (signal.aborted) break;
    const notice = makeNotice(event, placeName);
    try {
      if (attemptedAt === null || !await client.find(notice, attemptedAt)) {
        store.startDelivery(event.id, Date.now());
        await client.send(notice);
      }
      store.delivered(event.id);
      log(notice.title + ' · подтверждено ' + notice.marker);
    } catch (error) {
      store.retry(event.id, Date.now() + DELIVERY_RETRY_MS, !(error instanceof Rejected));
      log(notice.marker + ' остаётся в очереди: ' + String(error));
      break;
    }
    await sleep(delayMs);
  }
}
