import { GeoCoordinates, PWS, WeatherData, WateringData } from "../../types";
import { getTZ, httpJSONRequest, keyToUse, localTime } from "../weather";
import { WeatherProvider } from "./WeatherProvider";
import { CodedError, ErrorCode } from "../../errors";
import { startOfDay, subDays } from "date-fns";
import { standardizeWindSpeed } from "../adjustmentMethods/EToAdjustmentMethod";
import { localDateKey, shiftLocalDate } from "./providerUtils";

/** Xweather reports interpolated surface wind at the standard 10 m height. */
const WIND_MEASUREMENT_HEIGHT_FEET = 10 * 3.281;
/** Days of history returned for watering calculations (each day costs one Xweather access). */
const HISTORY_DAYS = 7;
/** Days of daily forecast requested (one access per request on the forecasts endpoint). */
const FORECAST_DAYS = 7;
const API_BASE = "https://data.api.xweather.com";

export interface XweatherCredentials {
	clientId: string;
	clientSecret: string;
}

/**
 * Parses the controller's weather key. ViriDrop stores an Xweather key as
 * "CLIENT_ID:CLIENT_SECRET" (a comma is accepted too).
 */
export function parseXweatherKey(key: string): XweatherCredentials {
	const match = /^\s*([A-Za-z0-9_-]{8,64})\s*[:,]\s*([A-Za-z0-9_-]{8,128})\s*$/.exec(key || "");
	if (!match) {
		throw new CodedError(ErrorCode.NoAPIKeyProvided);
	}
	return { clientId: match[1], clientSecret: match[2] };
}

/** Maps an Xweather icon file name (e.g. "pcloudyn.png") to the OpenWeatherMap icon code the app displays. */
export function xweatherIconToOWM(icon: string | undefined): string {
	const name = (icon || "").toLowerCase().replace(/\.png$/, "");
	const night = /n$/.test(name) && !/^(sun|rain|snow|fdrizzle|drizzle|freezingrain)$/.test(name);
	const suffix = night ? "n" : "d";
	if (/tstorm|thunder/.test(name)) return "11" + suffix;
	if (/snow|flurries|sleet|blizzard|freezingrain|fdrizzle|rainandsnow|ice/.test(name)) return "13" + suffix;
	if (/showers/.test(name)) return "09" + suffix;
	if (/rain|drizzle/.test(name)) return "10" + suffix;
	if (/fog|haze|smoke|dust|wind/.test(name)) return "50" + suffix;
	if (/^cloudy/.test(name)) return "04" + suffix;
	if (/mcloudy/.test(name)) return "03" + suffix;
	if (/pcloudy|fair/.test(name)) return "02" + suffix;
	return "01" + suffix;
}

/**
 * Checks an owner's Xweather key with one small, uncached request (current conditions at a fixed
 * point). Used by the app's "Verify" button through /verifyKey, so the check runs from this
 * server, the same way the controller's weather requests do.
 */
export async function verifyXweatherKey(key: string): Promise<{ ok: boolean; reason?: string }> {
	let credentials: XweatherCredentials;
	try {
		credentials = parseXweatherKey(key);
	} catch {
		return { ok: false, reason: "format" };
	}
	const url = `${API_BASE}/conditions/30.27,-97.74?plimit=1` +
		`&client_id=${encodeURIComponent(credentials.clientId)}` +
		`&client_secret=${encodeURIComponent(credentials.clientSecret)}`;
	let body: any;
	try {
		body = await httpJSONRequest(url);
	} catch {
		return { ok: false, reason: "rejected" };
	}
	if (body && body.success !== false && body.response) return { ok: true };
	const code = body?.error?.code;
	if (code === "invalid_client" || code === "unauthorized_client" || code === "unauthorized") {
		return { ok: false, reason: "rejected" };
	}
	return { ok: false, reason: code || "unavailable" };
}

function firstResponse(body: any): any {
	if (!body || body.success === false) {
		const code = body?.error?.code;
		if (code === "invalid_client" || code === "unauthorized_client" || code === "unauthorized") {
			throw new CodedError(ErrorCode.PwsAuthenticationError);
		}
		throw new CodedError(ErrorCode.WeatherApiError);
	}
	const response = Array.isArray(body.response) ? body.response[0] : body.response;
	if (!response) {
		throw new CodedError(ErrorCode.MissingWeatherField);
	}
	return response;
}

export default class XweatherWeatherProvider extends WeatherProvider {

	/**
	 * Optional server-wide credentials ("CLIENT_ID:CLIENT_SECRET"). ViriDrop normally leaves this
	 * unset so that every controller uses its owner's own Xweather account.
	 */
	private API_KEY: string;

	public constructor() {
		super();
		this.API_KEY = process.env.XWEATHER_API_KEY;
	}

	private credentials(pws: PWS | undefined): XweatherCredentials {
		return parseXweatherKey(keyToUse(this.API_KEY, pws));
	}

	private url(path: string, coordinates: GeoCoordinates, params: string, credentials: XweatherCredentials): string {
		return `${API_BASE}/${path}/${coordinates[0]},${coordinates[1]}?${params}` +
			`&client_id=${encodeURIComponent(credentials.clientId)}` +
			`&client_secret=${encodeURIComponent(credentials.clientSecret)}`;
	}

	private async request(url: string): Promise<any> {
		let body;
		try {
			body = await httpJSONRequest(url);
		} catch (err) {
			console.error("Error retrieving weather information from Xweather:", err);
			throw new CodedError(ErrorCode.WeatherApiError);
		}
		return firstResponse(body);
	}

	protected async getWateringDataInternal(coordinates: GeoCoordinates, pws: PWS | undefined): Promise<WateringData[]> {
		const credentials = this.credentials(pws);
		const tz = getTZ(coordinates);
		const today = startOfDay(localTime(coordinates));
		const yesterdayKey = localDateKey(subDays(today, 1), tz);
		const firstKey = shiftLocalDate(yesterdayKey, -(HISTORY_DAYS - 1), tz);

		// "to" is inclusive and a summary for today would mix observations with forecast hours,
		// so stop at yesterday. plimit is required: without it Xweather returns only the first day.
		const response = await this.request(this.url("conditions/summary", coordinates,
			`from=${firstKey}&to=${yesterdayKey}&plimit=${HISTORY_DAYS}`, credentials));
		const periods: any[] = Array.isArray(response.periods) ? response.periods : [];

		// Index the daily summaries by local calendar date and keep only complete past days.
		const byDate = new Map<string, any>();
		for (const period of periods) {
			const time = Number.isFinite(period?.timestamp) ? period.timestamp * 1000 : Date.parse(period?.dateTimeISO);
			if (!Number.isFinite(time)) continue;
			byDate.set(localDateKey(time, tz), { ...period, time });
		}

		const data: WateringData[] = [];
		for (let offset = 0; offset < HISTORY_DAYS; offset++) {
			const key = shiftLocalDate(yesterdayKey, -offset, tz);
			const day = byDate.get(key);
			if (!day) break; // history must be contiguous, ending yesterday

			const temp = day.temp?.avgF, minTemp = day.temp?.minF, maxTemp = day.temp?.maxF;
			const humidity = day.humidity?.avg, minHumidity = day.humidity?.min, maxHumidity = day.humidity?.max;
			const precip = day.precip?.totalIN;
			const wind = day.windSpeed?.avgMPH;
			// totalWM2 is the sum of the hourly mean irradiances, i.e. Wh/m2 for the day.
			const solarWh = Number.isFinite(day.solrad?.totalWM2) ? day.solrad.totalWM2
				: (Number.isFinite(day.solrad?.avgWM2) ? day.solrad.avgWM2 * 24 : undefined);
			const hours = day.range?.count;
			if ([temp, minTemp, maxTemp, humidity, minHumidity, maxHumidity, precip].some(v => !Number.isFinite(v)) ||
				(Number.isFinite(hours) && hours < 23)) {
				break; // incomplete day (23 h is a valid DST day)
			}

			data.push({
				weatherProvider: "XW",
				temp,
				humidity,
				precip,
				periodStartTime: Math.round(day.time / 1000),
				minTemp,
				maxTemp,
				minHumidity,
				maxHumidity,
				solarRadiation: solarWh !== undefined ? solarWh / 1000 : undefined, // daily kWh/m2
				windSpeed: Number.isFinite(wind) ? standardizeWindSpeed(wind, WIND_MEASUREMENT_HEIGHT_FEET) : undefined,
			});
		}

		if (!data.length) {
			throw new CodedError(ErrorCode.InsufficientWeatherData);
		}
		return data; // newest first
	}

	protected async getWeatherDataInternal(coordinates: GeoCoordinates, pws: PWS | undefined): Promise<WeatherData> {
		const credentials = this.credentials(pws);

		const [current, forecast] = await Promise.all([
			this.request(this.url("conditions", coordinates, "plimit=1", credentials)),
			this.request(this.url("forecasts", coordinates, `filter=day&limit=${FORECAST_DAYS}`, credentials)),
		]);

		const now = Array.isArray(current.periods) ? current.periods[0] : undefined;
		const days: any[] = Array.isArray(forecast.periods) ? forecast.periods : [];
		if (!now || !days.length) {
			throw new CodedError(ErrorCode.MissingWeatherField);
		}

		const place = current.place || forecast.place || {};
		const weather: WeatherData = {
			weatherProvider: "Xweather",
			temp: now.tempF,
			humidity: now.humidity,
			wind: now.windSpeedMPH,
			raining: Number.isFinite(now.precipRateIN) ? now.precipRateIN > 0 : (Number.isFinite(now.precipIN) ? now.precipIN > 0 : undefined),
			description: now.weather || "",
			icon: xweatherIconToOWM(now.icon),
			region: place.state ? String(place.state).toUpperCase() : (place.country ? String(place.country).toUpperCase() : ""),
			city: place.name ? String(place.name).replace(/\b\w/g, c => c.toUpperCase()) : "",
			minTemp: days[0].minTempF,
			maxTemp: days[0].maxTempF,
			precip: days[0].precipIN,
			forecast: days.map(day => ({
				temp_min: day.minTempF,
				temp_max: day.maxTempF,
				precip: day.precipIN,
				date: day.timestamp,
				icon: xweatherIconToOWM(day.icon),
				description: day.weather || "",
			})),
			attribution: {
				name: "Xweather",
				url: "https://www.xweather.com/",
			},
		};

		return weather;
	}

	public shouldCacheWateringScale(): boolean {
		return true;
	}
}
