import { expect } from "chai";
import MockDate from "mockdate";
import XweatherProvider, { parseXweatherKey, xweatherIconToOWM } from "./Xweather";
import { GeoCoordinates, WeatherData, WateringData } from "../../types";
import { CodedError, ErrorCode } from "../../errors";
import { localTime, getTZ } from "../weather";
import { startOfDay, subDays } from "date-fns";
import { localDateKey } from "./providerUtils";

const coordinates: GeoCoordinates = [42, -75];
const KEY = { apiKey: "clientid123:secretABC_456" };

class TestXweather extends XweatherProvider {
	readWatering(): Promise<WateringData[]> { return this.getWateringDataInternal(coordinates, KEY); }
	readWeather(): Promise<WeatherData> { return this.getWeatherDataInternal(coordinates, KEY); }
}

function jsonResponse(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function summaryDay(daysAgo: number, overrides: any = {}) {
	const midnight = subDays(startOfDay(localTime(coordinates)), daysAgo);
	return {
		timestamp: Math.round(midnight.getTime() / 1000),
		temp: { avgF: 70 + daysAgo, minF: 60, maxF: 80 },
		humidity: { avg: 50, min: 30, max: 90 },
		precip: { totalIN: 0.1 * daysAgo },
		windSpeed: { avgMPH: 10 },
		solrad: { avgWM2: 250 },
		...overrides,
	};
}

describe("Xweather provider", () => {
	let originalFetch: typeof globalThis.fetch;
	beforeEach(() => { originalFetch = globalThis.fetch; MockDate.set("2026-08-07T16:00:00Z"); });
	afterEach(() => { globalThis.fetch = originalFetch; MockDate.reset(); delete process.env.XWEATHER_API_KEY; });

	it("parses CLIENT_ID:CLIENT_SECRET keys and rejects malformed ones", () => {
		expect(parseXweatherKey("abcdefgh:12345678")).to.deep.equal({ clientId: "abcdefgh", clientSecret: "12345678" });
		expect(parseXweatherKey(" abcdefgh , 12345678 ")).to.deep.equal({ clientId: "abcdefgh", clientSecret: "12345678" });
		for (const bad of ["", "abcdefgh", "abc:def", "abcdefgh:1234 5678", "abcdefgh:12345678&x=1"]) {
			expect(() => parseXweatherKey(bad)).to.throw(CodedError);
		}
	});

	it("maps Xweather icons to OpenWeatherMap codes", () => {
		expect(xweatherIconToOWM("sunny.png")).to.equal("01d");
		expect(xweatherIconToOWM("clearn.png")).to.equal("01n");
		expect(xweatherIconToOWM("pcloudy.png")).to.equal("02d");
		expect(xweatherIconToOWM("cloudy.png")).to.equal("04d");
		expect(xweatherIconToOWM("showers.png")).to.equal("09d");
		expect(xweatherIconToOWM("rain.png")).to.equal("10d");
		expect(xweatherIconToOWM("tstorm.png")).to.equal("11d");
		expect(xweatherIconToOWM("snow.png")).to.equal("13d");
		expect(xweatherIconToOWM("fog.png")).to.equal("50d");
	});

	it("returns seven contiguous days of history ending yesterday, newest first", async () => {
		let url = "";
		globalThis.fetch = (async (u: string | URL) => {
			url = String(u);
			// Xweather may include today's partial day; it must be ignored.
			return jsonResponse({ success: true, error: null, response: [{ periods: [0, 7, 6, 5, 4, 3, 2, 1].map(d => summaryDay(d)) }] });
		}) as typeof globalThis.fetch;

		const data = await new TestXweather().readWatering();
		expect(url).to.match(/^https:\/\/data\.api\.xweather\.com\/conditions\/summary\/42,-75\?/);
		expect(url).to.contain("client_id=clientid123").and.to.contain("client_secret=secretABC_456");
		expect(data).to.have.length(7);
		const tz = getTZ(coordinates);
		expect(localDateKey(data[0].periodStartTime * 1000, tz)).to.equal(localDateKey(subDays(localTime(coordinates), 1), tz));
		expect(data[0].temp).to.equal(71);
		expect(data[0].weatherProvider).to.equal("XW");
		expect(data[0].precip).to.be.closeTo(0.1, 1e-9);
		expect(data[0].solarRadiation).to.be.closeTo(6, 1e-9); // 250 W/m2 * 24 h = 6 kWh/m2
		expect(data[0].windSpeed).to.be.lessThan(10); // standardized from 10 m to 2 m
	});

	it("stops history at the first missing or incomplete day", async () => {
		globalThis.fetch = (async () => jsonResponse({ success: true, response: [{ periods: [
			summaryDay(1), summaryDay(2), summaryDay(3, { humidity: { avg: null, min: 1, max: 2 } }), summaryDay(4),
		] }] })) as typeof globalThis.fetch;
		const data = await new TestXweather().readWatering();
		expect(data).to.have.length(2);
	});

	it("reports insufficient data when yesterday is missing", async () => {
		globalThis.fetch = (async () => jsonResponse({ success: true, response: [{ periods: [summaryDay(2)] }] })) as typeof globalThis.fetch;
		try { await new TestXweather().readWatering(); expect.fail("should throw"); }
		catch (err) { expect((err as CodedError).errCode).to.equal(ErrorCode.InsufficientWeatherData); }
	});

	it("reports bad credentials as an authentication error", async () => {
		globalThis.fetch = (async () => jsonResponse({ success: false, error: { code: "invalid_client", description: "bad" }, response: [] })) as typeof globalThis.fetch;
		try { await new TestXweather().readWeather(); expect.fail("should throw"); }
		catch (err) { expect((err as CodedError).errCode).to.equal(ErrorCode.PwsAuthenticationError); }
	});

	it("requires a key when the server has none", async () => {
		class NoKey extends XweatherProvider { read() { return this.getWeatherDataInternal(coordinates, undefined); } }
		try { await new NoKey().read(); expect.fail("should throw"); }
		catch (err) { expect((err as CodedError).errCode).to.equal(ErrorCode.NoAPIKeyProvided); }
	});

	it("builds current conditions and a daily forecast with attribution", async () => {
		const urls: string[] = [];
		globalThis.fetch = (async (u: string | URL) => {
			const url = String(u); urls.push(url);
			if (url.includes("/conditions/")) {
				return jsonResponse({ success: true, response: [{ place: { name: "binghamton", state: "ny", country: "us" },
					periods: [{ tempF: 72.4, humidity: 55, windSpeedMPH: 6, precipRateIN: 0.02, weather: "Light Rain", icon: "rain.png" }] }] });
			}
			return jsonResponse({ success: true, response: [{ periods: [
				{ timestamp: 1786104000, minTempF: 58, maxTempF: 79, precipIN: 0.25, weather: "Showers", icon: "showers.png" },
				{ timestamp: 1786190400, minTempF: 57, maxTempF: 81, precipIN: 0, weather: "Sunny", icon: "sunny.png" },
			] }] });
		}) as typeof globalThis.fetch;

		const weather = await new TestXweather().readWeather();
		expect(urls.some(u => u.includes("/forecasts/42,-75?filter=day&limit=7"))).to.equal(true);
		expect(weather.weatherProvider).to.equal("Xweather");
		expect(weather.city).to.equal("Binghamton");
		expect(weather.region).to.equal("NY");
		expect(weather.raining).to.equal(true);
		expect(weather.icon).to.equal("10d");
		expect(weather.minTemp).to.equal(58);
		expect(weather.forecast).to.have.length(2);
		expect(weather.forecast[1].icon).to.equal("01d");
		expect(weather.attribution?.name).to.equal("Xweather");
	});
});
