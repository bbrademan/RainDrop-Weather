import express from "express";
import { verifyXweatherKey } from "./weatherProviders/Xweather";

/**
 * GET /verifyKey?provider=XW&key=CLIENT_ID:CLIENT_SECRET  ->  {"ok":true} or {"ok":false,"reason":"..."}
 * Answers only whether the key works; nothing from the provider is passed back.
 */
export const verifyKey = async function( req: express.Request, res: express.Response ) {
	const provider = typeof req.query.provider === "string" ? req.query.provider : "";
	const key = typeof req.query.key === "string" ? req.query.key : "";
	res.set( "Cache-Control", "no-store" );
	if ( provider !== "XW" ) {
		res.status( 400 ).json( { ok: false, reason: "unsupported provider" } );
		return;
	}
	res.json( await verifyXweatherKey( key ) );
};
