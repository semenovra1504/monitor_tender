import { CHANGE } from './constants.ts';
import type { AtiRow, AtiTenderItem, Filters, Place, Tender, TenderField, Truck } from './types.ts';

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || null : null;
}

function date(value: unknown): string | null {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function place(row: AtiRow, side: 'from' | 'to'): Place {
  return {
    cityId: positive(row[side + '_city_id']),
    regionId: positive(row[side + '_region_id']),
    countryId: positive(row[side + '_country_id']),
  };
}

export function parseTender({ tender }: AtiTenderItem): Tender {
  const { id, status } = tender;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof status !== 'number') {
    throw new Error('В карточке ATI.SU нет корректного номера или статуса');
  }
  return {
    id,
    status,
    stage: typeof tender.active_status === 'number' ? tender.active_status : null,
    changedAt: date(tender.change_date),
    closedAt: date(tender.close_date),
    removedAt: date(tender.deletion_date),
    subject: text(tender.tender_subject),
    cargo: text(tender.cargo_type_name),
    currencyId: positive(tender.currency_id),
    contractValue: positive(tender.contract_value),
    contractVolume: positive(tender.contract_volume),
    volumeUnit: positive(tender.contract_volume_unit_id),
    intensityMin: positive(tender.intensity_min),
    intensityMax: positive(tender.intensity_max),
    intensityUnit: positive(tender.intensity_unit_id),
    intensityPeriod: positive(tender.intensity_period_id),
    phases: (tender.phases as AtiRow[]).map(phase => ({
      type: typeof phase.phase_type === 'number' ? phase.phase_type : -1,
      name: text(phase.phase_name),
      start: date(phase.start_date),
      end: date(phase.end_date),
    })),
    trips: (tender.trips as AtiRow[]).map(trip => ({
      routes: (trip.routes as AtiRow[]).map(route => ({
        from: place(route, 'from'),
        to: place(route, 'to'),
        distance: positive(route.distance),
        truckCount: positive(route.number_of_trucks),
        startingBid: positive(route.starting_bet_for_truck),
      })),
      trucks: (trip.trucks as AtiRow[]).map(truck => {
        const mask = String(truck.car_types ?? '');
        return {
          capacity: positive(truck.loading_capacity),
          bodyMask: /^\d+$/.test(mask) ? mask : null,
        };
      }),
    })),
  };
}

export function isCargo(tender: Tender): boolean {
  const description = [tender.subject, tender.cargo].join(' ');
  const passenger = /(?:^|[^а-яё])(?:пассажир[а-яё]*|такси)(?:[^а-яё]|$)|авиабилет|ж[\/д]+[ -]билет/iu.test(description)
    || /перевозк[а-яё]*\s+(?:школьников|детей|работников|сотрудников|персонала|вахтовиков|людей)/iu.test(description)
    || /(?:заказ|аренд[а-яё]*)\s+автобус/iu.test(description);
  const cargo = tender.cargo && !/^(?:—|-|прочее|другое|не указан[оа]?)$/iu.test(tender.cargo);
  return !passenger && Boolean(cargo || /груз|товар|материал|контейнер|тмц/iu.test(description)) &&
    tender.trips.some(trip => trip.routes.length > 0);
}

export function matches(tender: Tender, filters: Filters): boolean {
  if (!isCargo(tender)) return false;
  const { countryIds, regionIds, minTonnage, maxTonnage, bodyTypeIds } = filters;
  const matchingPlace = (point: Place) =>
    (!countryIds.length || countryIds.includes(point.countryId ?? 0)) &&
    (!regionIds.length || regionIds.includes(point.regionId ?? 0));
  const matchingTruck = (truck: Truck) => {
    if (minTonnage !== null && (truck.capacity === null || truck.capacity < minTonnage)) return false;
    if (maxTonnage !== null && (truck.capacity === null || truck.capacity > maxTonnage)) return false;
    if (!bodyTypeIds.length) return true;
    const mask = BigInt(truck.bodyMask ?? '0');
    return bodyTypeIds.some(id => (mask & BigInt(id)) === BigInt(id));
  };
  const filterTrucks = minTonnage !== null || maxTonnage !== null || bodyTypeIds.length > 0;
  return tender.trips.some(trip =>
    trip.routes.some(route => matchingPlace(route.from) || matchingPlace(route.to)) &&
    (!filterTrucks || trip.trucks.some(matchingTruck)),
  );
}

export function changes(before: Tender, after: Tender): string[] {
  const fields: TenderField[] = [
    [CHANGE.status, tender => [tender.status, tender.stage]],
    ['описание груза', tender => [tender.subject, tender.cargo]],
    ['этапы и сроки', tender => tender.phases],
    [CHANGE.cost, tender => [tender.contractValue, tender.currencyId]],
    ['объём контракта', tender => [tender.contractVolume, tender.volumeUnit]],
    ['интенсивность', tender => [tender.intensityMin, tender.intensityMax, tender.intensityUnit, tender.intensityPeriod]],
    ['транспорт', tender => tender.trips.map(trip => trip.trucks)],
    ['маршрут или расстояние', tender => tender.trips.map(trip => trip.routes.map(route => [route.from, route.to, route.distance]))],
    ['число машин', tender => tender.trips.map(trip => trip.routes.map(route => route.truckCount))],
    ['начальная ставка', tender => tender.trips.map(trip => trip.routes.map(route => route.startingBid))],
  ];
  return fields.filter(([, value]) => JSON.stringify(value(before)) !== JSON.stringify(value(after)))
    .map(([name]) => name);
}
