/** Turns a clock reading, written as if it were UTC, into the real moment in some place. */
export type Zone = (wall: number) => number;
const DAY = 86_400_000;

// The names Windows and Outlook use, from the Unicode CLDR windowsZones table. " Standard Time" is added below.
const NAMES = `Dateline=Etc/GMT+12|Aleutian=America/Adak|Hawaiian=Pacific/Honolulu|Marquesas=Pacific/Marquesas|Alaskan=America/Anchorage|Pacific (Mexico)=America/Tijuana|Pacific=America/Los_Angeles
US Mountain=America/Phoenix|Mountain (Mexico)=America/Mazatlan|Mountain=America/Denver|Yukon=America/Whitehorse|Central America=America/Guatemala|Central=America/Chicago|Easter Island=Pacific/Easter|Central (Mexico)=America/Mexico_City|Canada Central=America/Regina
SA Pacific=America/Bogota|Eastern (Mexico)=America/Cancun|Eastern=America/New_York|Haiti=America/Port-au-Prince|Cuba=America/Havana|US Eastern=America/Indianapolis|Turks And Caicos=America/Grand_Turk|Paraguay=America/Asuncion|Atlantic=America/Halifax|Venezuela=America/Caracas
Central Brazilian=America/Cuiaba|SA Western=America/La_Paz|Pacific SA=America/Santiago|Newfoundland=America/St_Johns|Tocantins=America/Araguaina|E. South America=America/Sao_Paulo|SA Eastern=America/Cayenne|Argentina=America/Buenos_Aires|Greenland=America/Godthab
Montevideo=America/Montevideo|Magallanes=America/Punta_Arenas|Saint Pierre=America/Miquelon|Bahia=America/Bahia|Mid-Atlantic=Etc/GMT+2|Azores=Atlantic/Azores|Cape Verde=Atlantic/Cape_Verde|GMT=Europe/London|Greenwich=Atlantic/Reykjavik|Sao Tome=Africa/Sao_Tome|Morocco=Africa/Casablanca
W. Europe=Europe/Berlin|Central Europe=Europe/Budapest|Romance=Europe/Paris|Central European=Europe/Warsaw|W. Central Africa=Africa/Lagos|Jordan=Asia/Amman|GTB=Europe/Bucharest|Middle East=Asia/Beirut|Egypt=Africa/Cairo|E. Europe=Europe/Chisinau|Syria=Asia/Damascus|West Bank=Asia/Hebron
South Africa=Africa/Johannesburg|FLE=Europe/Kiev|Israel=Asia/Jerusalem|South Sudan=Africa/Juba|Kaliningrad=Europe/Kaliningrad|Sudan=Africa/Khartoum|Libya=Africa/Tripoli|Namibia=Africa/Windhoek|Arabic=Asia/Baghdad|Turkey=Europe/Istanbul|Arab=Asia/Riyadh|Belarus=Europe/Minsk
Russian=Europe/Moscow|E. Africa=Africa/Nairobi|Volgograd=Europe/Volgograd|Iran=Asia/Tehran|Arabian=Asia/Dubai|Astrakhan=Europe/Astrakhan|Azerbaijan=Asia/Baku|Mauritius=Indian/Mauritius|Saratov=Europe/Saratov|Georgian=Asia/Tbilisi|Caucasus=Asia/Yerevan|Afghanistan=Asia/Kabul
West Asia=Asia/Tashkent|Ekaterinburg=Asia/Yekaterinburg|Pakistan=Asia/Karachi|Qyzylorda=Asia/Qyzylorda|India=Asia/Calcutta|Sri Lanka=Asia/Colombo|Nepal=Asia/Katmandu|Central Asia=Asia/Bishkek|Bangladesh=Asia/Dhaka|Omsk=Asia/Omsk|Myanmar=Asia/Rangoon|SE Asia=Asia/Bangkok
Altai=Asia/Barnaul|W. Mongolia=Asia/Hovd|North Asia=Asia/Krasnoyarsk|N. Central Asia=Asia/Novosibirsk|Tomsk=Asia/Tomsk|China=Asia/Shanghai|North Asia East=Asia/Irkutsk|Singapore=Asia/Singapore|W. Australia=Australia/Perth|Taipei=Asia/Taipei|Ulaanbaatar=Asia/Ulaanbaatar
Aus Central W.=Australia/Eucla|Transbaikal=Asia/Chita|Tokyo=Asia/Tokyo|North Korea=Asia/Pyongyang|Korea=Asia/Seoul|Yakutsk=Asia/Yakutsk|Cen. Australia=Australia/Adelaide|AUS Central=Australia/Darwin|E. Australia=Australia/Brisbane|AUS Eastern=Australia/Sydney|West Pacific=Pacific/Port_Moresby
Tasmania=Australia/Hobart|Vladivostok=Asia/Vladivostok|Lord Howe=Australia/Lord_Howe|Bougainville=Pacific/Bougainville|Magadan=Asia/Magadan|Norfolk=Pacific/Norfolk|Sakhalin=Asia/Sakhalin|Central Pacific=Pacific/Guadalcanal|New Zealand=Pacific/Auckland|Fiji=Pacific/Fiji|Kamchatka=Asia/Kamchatka
Chatham Islands=Pacific/Chatham|Tonga=Pacific/Tongatapu|Samoa=Pacific/Apia|Line Islands=Pacific/Kiritimati`.split(/[|\n]/).map((x): [string, string] => {
  const [name, zone] = x.split('=') as [string, string], country = / \(Mexico\)$/.exec(name)?.[0] ?? '';
  return [`${name.slice(0, name.length - country.length)} Standard Time${country}`, zone];
});
const WINDOWS: Record<string, string> = Object.fromEntries(NAMES.map(([name, zone]) => [name.toLowerCase(), zone]));
Object.assign(WINDOWS, { 'russia time zone 3': 'Europe/Samara', 'russia time zone 10': 'Asia/Srednekolymsk', 'russia time zone 11': 'Asia/Kamchatka', 'tzone://microsoft/utc': 'UTC', 'coordinated universal time': 'UTC' });

const formats = new Map<string, Intl.DateTimeFormat | null>();
function format(zone: string): Intl.DateTimeFormat | null {
  let f = formats.get(zone);
  if (f === undefined) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', era: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); } catch { f = null; }
    formats.set(zone, f);
  }
  return f;
}
/** What the clocks in a place show at a moment, written as if it were UTC. */
export function wallIn(zone: string, at: number): number {
  const p: Record<string, string> = {}; for (const x of format(zone)!.formatToParts(at)) p[x.type] = x.value;
  return Date.UTC(p.era === 'BC' ? 1 - Number(p.year) : Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
}

/** The standard name for a zone, given that name, a Windows name, or one with a vendor's prefix. */
export function zoneName(id: string): string | null {
  const s = id.trim().replace(/^"|"$/g, ''), key = s.toLowerCase();
  if (WINDOWS[key]) return WINDOWS[key];
  const utc = /^utc([+-])(\d{1,2})$/.exec(key); if (utc) return `Etc/GMT${utc[1] === '+' ? '-' : '+'}${Number(utc[2])}`;
  if (/^[+-]\d/.test(s)) return null;
  if (format(s)) return s;
  const tail = /[A-Za-z_]+\/(?:[A-Za-z_-]+\/)?[A-Za-z_+-]+\d*$/.exec(s)?.[0];
  return tail && format(tail) ? tail : null;
}
/** Outlook sometimes writes only the text from its menu: "(UTC+10:00) Canberra, Melbourne, Sydney". */
export function zoneFromCities(id: string): string | null {
  const text = id.replace(/^\s*\([^)]*\)\s*/, '');
  const us = /^(Eastern|Central|Mountain|Pacific) Time\b/i.exec(text); if (us) return WINDOWS[`${us[1]!.toLowerCase()} standard time`]!;
  const all = Intl.supportedValuesOf('timeZone');
  for (const city of text.split(/[,;]/)) { const end = `/${city.trim().replace(/ /g, '_')}`.toLowerCase(), z = end.length > 3 && all.find(x => x.toLowerCase().endsWith(end)); if (z) return z; }
  return null;
}

export const LOCAL: Zone = wall => { const d = new Date(wall); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTime(); };
export const UTC: Zone = wall => wall;
/** The name of the zone this computer is in. */
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
/** What a clock shows at a moment, written as if it were UTC. Without a zone, the clock on this computer. */
export function wallOf(zone: string | null, at: number): number {
  if (zone === 'UTC') return at;
  if (zone) return wallIn(zone, at) + at - Math.floor(at / 1000) * 1000;
  const d = new Date(at); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}
const zones = new Map<string, Zone>();
/** A time skipped by daylight saving moves forward; one that happens twice means the first. */
export function zone(name: string): Zone {
  if (name === 'UTC') return UTC;
  let z = zones.get(name); if (z) return z;
  const offset = (at: number) => wallIn(name, at) - Math.floor(at / 1000) * 1000;
  // Looking an offset up is slow, and a series asks about the same days again and again.
  const kept = new Map<number, number>(), on = (day: number) => { let o = kept.get(day); if (o === undefined) { if (kept.size > 4000) kept.clear(); kept.set(day, o = offset(day * DAY)); } return o; };
  zones.set(name, z = wall => {
    const day = Math.floor(wall / DAY), same = on(day - 1);
    if (same === on(day + 2)) return wall - same; // the clocks don't change around then
    const before = offset(wall - DAY), after = offset(wall + DAY);
    for (const o of [before, after]) if (offset(wall - o) === o) return wall - o;
    return wall - before;
  });
  return z;
}

/** The first of these zones whose clocks show the same as this one, every week for two years. */
function alike(z: Zone, names: Iterable<string>): string | null {
  const from = Date.UTC(new Date().getUTCFullYear(), 0, 3, 12), weeks = Array.from({ length: 104 }, (_, i) => from + i * 7 * DAY);
  for (const n of names) if (weeks.every(w => zone(n)(w) === z(w))) return n;
  return null;
}
/** What a zone is called, also when a file only describes its rules. null if no place has a clock like it. */
export const nameFor = (z: Zone) => z === LOCAL ? localZone() : z === UTC ? 'UTC' : [...zones].find(([, x]) => x === z)?.[0] ?? alike(z, [localZone(), 'UTC', ...NAMES.map(n => n[1])]);
const windows = new Map<string, string | null>();
/** What Windows calls a zone, or one with the same clock. */
export function windowsName(name: string): string | null {
  if (/^(Etc\/)?(UTC|GMT)$/.test(name)) return 'UTC';
  let w = windows.get(name);
  if (w === undefined) { const same = NAMES.find(n => n[1] === name)?.[1] ?? alike(zone(name), NAMES.map(n => n[1])); windows.set(name, w = NAMES.find(n => n[1] === same)?.[0] ?? null); }
  return w;
}
