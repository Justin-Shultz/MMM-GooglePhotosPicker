/* MMM-GooglePhotosPicker node helper
 *
 * Google's Photos Library API stopped letting apps read existing albums in March 2025.
 * This module uses the Photos Picker API instead:
 *   1. You open the setup page (http://<mirror>:8080/MMM-GooglePhotosPicker/) on any device.
 *   2. "Add photos" opens Google's own photo picker; you choose photos and tap Done.
 *   3. The mirror downloads them and keeps them locally, so the slideshow never depends
 *      on Google being reachable (or the sign-in still being valid) after that.
 * Picks are additive: run it again any time to add more.
 *
 * Everything is stored outside the MagicMirror folder (default ~/.mmm-googlephotospicker),
 * because MagicMirror serves its whole modules folder as public static files.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const NodeHelper = require("node_helper");
const Log = require("logger");

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const PICKER_API = "https://photospicker.googleapis.com/v1";
const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/photospicker.mediaitems.readonly"];

const MIME_EXTENSIONS = {
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/png": ".png",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/avif": ".avif"
	// HEIC and RAW are skipped: Electron/Chromium can't display them. Google converts most
	// HEIC photos to JPEG when a size is requested, so those usually come through as JPEG.
};

module.exports = NodeHelper.create({
	start () {
		this.dataDir = path.join(os.homedir(), ".mmm-googlephotospicker");
		this.downloadWidth = 3840;
		this.downloadHeight = 2160;
		this.pendingSignIns = new Map();
		this.importStatus = { state: "idle", total: 0, downloaded: 0, skipped: 0, message: null, pickerUri: null };
		this.importAbort = null;
		this.initialized = false;
		this.initialize(this.dataDir);
		this.registerRoutes();
	},

	initialize (dataDir) {
		this.dataDir = dataDir;
		this.photosDir = path.join(dataDir, "photos");
		this.thumbsDir = path.join(dataDir, "thumbs");
		fs.mkdirSync(this.photosDir, { recursive: true });
		fs.mkdirSync(this.thumbsDir, { recursive: true });

		this.google = this.readJson("google.json", { clientId: "", clientSecret: "", redirectUri: "" });
		this.photos = this.readJson("photos.json", []);

		// Drop index entries whose file was deleted by hand.
		const before = this.photos.length;
		this.photos = this.photos.filter((p) => fs.existsSync(path.join(this.photosDir, p.file)));
		if (this.photos.length !== before) this.writeJson("photos.json", this.photos);
		this.initialized = true;
	},

	/* ---------------- socket messages from the display ---------------- */

	socketNotificationReceived (notification, payload) {
		if (notification !== "GPP_INIT") return;

		const config = payload || {};
		if (config.dataPath) {
			const resolved = path.resolve(config.dataPath.replace(/^~(?=$|[\\/])/, os.homedir()));
			if (resolved !== this.dataDir) this.initialize(resolved);
		}
		if (config.downloadWidth) this.downloadWidth = Number(config.downloadWidth);
		if (config.downloadHeight) this.downloadHeight = Number(config.downloadHeight);
		this.sendPhotos();
	},

	sendPhotos () {
		this.sendSocketNotification("GPP_PHOTOS", this.photos.map((p) => this.publicPhoto(p)));
	},

	publicPhoto (p) {
		return {
			id: p.id,
			url: `/${this.name}/media/photos/${encodeURIComponent(p.file)}`,
			thumbUrl: p.thumb ? `/${this.name}/media/thumbs/${encodeURIComponent(p.thumb)}` : null,
			takenAt: p.takenAt || null,
			width: p.width || null,
			height: p.height || null,
			camera: p.camera || null,
			fileName: p.fileName || null,
			addedAt: p.addedAt
		};
	},

	/* ---------------- HTTP routes for the setup page ---------------- */

	registerRoutes () {
		const app = this.expressApp;
		const base = `/${this.name}`;
		const json = express.json();

		// Cached photos (outside the public modules folder).
		app.use(`${base}/media/photos`, (req, res, next) => express.static(this.photosDir, { maxAge: "365d", immutable: true })(req, res, next));
		app.use(`${base}/media/thumbs`, (req, res, next) => express.static(this.thumbsDir, { maxAge: "365d", immutable: true })(req, res, next));

		const handle = (fn) => async (req, res) => {
			try {
				const result = await fn(req, res);
				if (!res.headersSent) res.json(result ?? { ok: true });
			} catch (error) {
				const status = error.status || 500;
				if (status >= 500) Log.error(`[${this.name}] ${error.stack || error.message}`);
				res.status(status).json({ error: error.message });
			}
		};

		app.get(`${base}/api/status`, handle(() => this.status()));
		app.put(`${base}/api/client`, json, handle((req) => this.saveClient(req.body || {})));
		app.get(`${base}/api/auth/url`, handle((req) => ({ url: this.buildAuthUrl(req) })));
		app.get(`${base}/api/auth/callback`, (req, res) => this.authCallback(req, res));
		app.post(`${base}/api/auth/exchange`, json, handle((req) => this.exchangePastedUrl(req.body?.url)));
		app.post(`${base}/api/auth/disconnect`, handle(() => this.disconnect()));

		app.get(`${base}/api/photos`, handle(() => this.photos.map((p) => this.publicPhoto(p))));
		app.delete(`${base}/api/photos/:id`, handle((req) => this.removePhoto(req.params.id)));
		app.delete(`${base}/api/photos`, handle(() => this.clearPhotos()));

		app.post(`${base}/api/import`, handle(() => this.startImport()));
		app.get(`${base}/api/import`, handle(() => this.importStatus));
		app.delete(`${base}/api/import`, handle(() => this.cancelImport()));
	},

	status () {
		const g = this.google;
		return {
			clientConfigured: Boolean(g.clientId && g.clientSecret),
			clientId: g.clientId || "",
			redirectUri: g.redirectUri || "",
			connected: Boolean(g.refreshToken),
			email: g.email || null,
			lastError: g.lastError || null,
			photoCount: this.photos.length,
			dataDir: this.dataDir
		};
	},

	saveClient ({ clientId, clientSecret, redirectUri }) {
		if (!clientId || !clientId.trim()) throw httpError(400, "Client ID is required.");
		const changed = clientId.trim() !== this.google.clientId;
		this.google.clientId = clientId.trim();
		if (clientSecret && clientSecret.trim()) this.google.clientSecret = clientSecret.trim();
		if (redirectUri && redirectUri.trim()) this.google.redirectUri = redirectUri.trim();
		if (changed) this.clearTokens();
		this.writeJson("google.json", this.google);
		return this.status();
	},

	/* ---------------- Google sign-in (OAuth 2.0 + PKCE) ---------------- */

	buildAuthUrl (req) {
		const g = this.google;
		if (!g.clientId || !g.clientSecret) throw httpError(400, "Save your Google client ID and secret first.");
		if (!g.redirectUri) {
			// Google only allows plain http redirects to localhost, so default to that.
			g.redirectUri = `http://localhost:${req.socket.localPort || 8080}/${this.name}/api/auth/callback`;
			this.writeJson("google.json", g);
		}

		const cutoff = Date.now() - 30 * 60 * 1000;
		for (const [key, value] of this.pendingSignIns) if (value.created < cutoff) this.pendingSignIns.delete(key);

		const state = base64Url(crypto.randomBytes(24));
		const verifier = base64Url(crypto.randomBytes(48));
		const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
		this.pendingSignIns.set(state, { verifier, created: Date.now() });

		const params = new URLSearchParams({
			client_id: g.clientId,
			redirect_uri: g.redirectUri,
			response_type: "code",
			scope: SCOPES.join(" "),
			access_type: "offline",
			prompt: "consent", // makes Google return a refresh token every time
			include_granted_scopes: "true",
			state,
			code_challenge: challenge,
			code_challenge_method: "S256"
		});
		return `${AUTH_ENDPOINT}?${params}`;
	},

	async authCallback (req, res) {
		let ok = false;
		let message;
		try {
			if (req.query.error) throw httpError(400, `Google returned an error: ${req.query.error}`);
			await this.exchangeCode(req.query.code, req.query.state);
			ok = true;
			message = "Google Photos is connected. You can close this tab.";
		} catch (error) {
			message = error.message;
		}
		res.type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Google Photos</title>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:32rem;padding:1rem"><h2>${ok ? "Connected" : "Couldn't connect"}</h2><p>${escapeHtml(message)}</p>
<p><a style="color:#8ab4f8" href="/${this.name}/">Back to setup</a></p></div></body>`);
	},

	/** For signing in from another device: paste the localhost address Google redirected to. */
	async exchangePastedUrl (url) {
		let parsed;
		try {
			parsed = new URL(String(url || "").trim());
		} catch {
			throw httpError(400, "That isn't a full web address. Copy everything in the address bar.");
		}
		const error = parsed.searchParams.get("error");
		if (error) throw httpError(400, `Google returned an error: ${error}`);
		await this.exchangeCode(parsed.searchParams.get("code"), parsed.searchParams.get("state"));
		return this.status();
	},

	async exchangeCode (code, state) {
		if (!code || !state) throw httpError(400, "The address is missing the code from Google. Copy everything in the address bar.");
		const pending = this.pendingSignIns.get(state);
		if (!pending) throw httpError(400, "This sign-in link expired or was already used. Click Connect again.");
		this.pendingSignIns.delete(state);

		const g = this.google;
		const token = await this.tokenRequest({
			code,
			client_id: g.clientId,
			client_secret: g.clientSecret,
			redirect_uri: g.redirectUri,
			grant_type: "authorization_code",
			code_verifier: pending.verifier
		});

		this.applyToken(token);
		if (token.refresh_token) g.refreshToken = token.refresh_token;
		if (!g.refreshToken) {
			throw httpError(400, "Google didn't return a refresh token. Remove the app under your Google account's third-party access, then connect again.");
		}
		g.email = emailFromIdToken(token.id_token) || g.email || null;
		g.lastError = null;
		this.writeJson("google.json", g);
	},

	async disconnect () {
		const token = this.google.refreshToken || this.google.accessToken;
		if (token) {
			try {
				await fetch(REVOKE_ENDPOINT, { method: "POST", body: new URLSearchParams({ token }) });
			} catch (error) {
				Log.warn(`[${this.name}] Revoking the token failed; clearing it locally anyway: ${error.message}`);
			}
		}
		this.clearTokens();
		this.google.email = null;
		this.google.lastError = null;
		this.writeJson("google.json", this.google);
		return this.status();
	},

	async getAccessToken (forceRefresh = false) {
		const g = this.google;
		if (!g.refreshToken) throw httpError(409, "Google Photos isn't connected. Click Connect first.");
		if (!forceRefresh && g.accessToken && g.accessTokenExpires > Date.now() + 120000) return g.accessToken;

		try {
			const token = await this.tokenRequest({
				client_id: g.clientId,
				client_secret: g.clientSecret,
				refresh_token: g.refreshToken,
				grant_type: "refresh_token"
			});
			this.applyToken(token);
			g.lastError = null;
			this.writeJson("google.json", g);
			return g.accessToken;
		} catch (error) {
			if (error.code === "invalid_grant") {
				// Revoked, password changed, or a "Testing" OAuth app's 7-day token limit.
				this.clearTokens();
				g.lastError = "The Google sign-in expired or was revoked. Click Connect again. (Photos already added keep showing.)";
				this.writeJson("google.json", g);
				throw httpError(409, g.lastError);
			}
			throw error;
		}
	},

	async tokenRequest (form) {
		const response = await fetch(TOKEN_ENDPOINT, { method: "POST", body: new URLSearchParams(form), signal: AbortSignal.timeout(30000) });
		const body = await response.json().catch(() => ({}));
		if (!response.ok) {
			const error = httpError(response.status === 400 ? 400 : 502, `Google sign-in failed: ${body.error_description || body.error || response.statusText}`);
			error.code = body.error;
			throw error;
		}
		return body;
	},

	applyToken (token) {
		this.google.accessToken = token.access_token;
		this.google.accessTokenExpires = Date.now() + (token.expires_in || 3600) * 1000;
	},

	clearTokens () {
		delete this.google.refreshToken;
		delete this.google.accessToken;
		delete this.google.accessTokenExpires;
	},

	/** Authorized request to Google; retries once with a fresh token on 401. */
	async googleFetch (url, options = {}) {
		let token = await this.getAccessToken();
		const send = (t) => fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${t}` } });
		let response = await send(token);
		if (response.status === 401) {
			token = await this.getAccessToken(true);
			response = await send(token);
		}
		return response;
	},

	async googleJson (url, options = {}) {
		const response = await this.googleFetch(url, options);
		const text = await response.text();
		let body = {};
		try {
			body = text ? JSON.parse(text) : {};
		} catch {
			// not JSON
		}
		if (!response.ok) {
			let message = body.error?.message || text || response.statusText;
			if (response.status === 403) message += " (Is the Photos Picker API enabled in your Google Cloud project?)";
			throw httpError(502, `Google: ${message}`);
		}
		return body;
	},

	/* ---------------- photo import with the Picker API ---------------- */

	async startImport () {
		if (["waiting", "downloading"].includes(this.importStatus.state)) {
			throw httpError(409, "An import is already running. Cancel it first.");
		}

		const session = await this.googleJson(`${PICKER_API}/sessions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}"
		});

		const pollMs = durationMs(session.pollingConfig?.pollInterval, 5000);
		const timeoutMs = durationMs(session.pollingConfig?.timeoutIn, 30 * 60 * 1000);
		const controller = new AbortController();
		this.importAbort = controller;
		this.importStatus = {
			state: "waiting",
			// "/autoclose" closes Google's picker tab once you tap Done.
			pickerUri: `${session.pickerUri.replace(/\/$/, "")}/autoclose`,
			total: 0,
			downloaded: 0,
			skipped: 0,
			message: "Choose photos in the Google Photos window, then tap Done."
		};

		this.runImport(session.id, pollMs, timeoutMs, controller.signal);
		return this.importStatus;
	},

	cancelImport () {
		this.importAbort?.abort();
		return this.importStatus;
	},

	async runImport (sessionId, pollMs, timeoutMs, signal) {
		try {
			const deadline = Date.now() + timeoutMs;
			let picked = false;
			while (Date.now() < deadline) {
				await delay(pollMs, signal);
				const session = await this.googleJson(`${PICKER_API}/sessions/${sessionId}`, { signal });
				if (session.mediaItemsSet) {
					picked = true;
					break;
				}
			}
			if (!picked) {
				this.setImportState("failed", "Timed out waiting for photos to be picked. Start again.");
				return;
			}

			const items = await this.listPicked(sessionId, signal);
			await this.downloadAll(items, signal);
		} catch (error) {
			if (signal.aborted) {
				this.setImportState("cancelled", "Import cancelled.");
			} else {
				Log.error(`[${this.name}] Import failed: ${error.message}`);
				this.setImportState("failed", error.message);
			}
		} finally {
			this.googleFetch(`${PICKER_API}/sessions/${sessionId}`, { method: "DELETE" }).catch(() => {});
			this.importAbort = null;
			this.sendPhotos();
		}
	},

	async listPicked (sessionId, signal) {
		const items = [];
		let pageToken = null;
		do {
			const params = new URLSearchParams({ sessionId, pageSize: "100" });
			if (pageToken) params.set("pageToken", pageToken);
			const body = await this.googleJson(`${PICKER_API}/mediaItems?${params}`, { signal });
			for (const item of body.mediaItems || []) {
				if (item.type === "PHOTO" && item.mediaFile?.baseUrl) items.push(item);
			}
			pageToken = body.nextPageToken || null;
		} while (pageToken);
		return items;
	},

	async downloadAll (items, signal) {
		let downloaded = 0;
		let skipped = 0;
		const update = () => {
			this.importStatus = {
				state: "downloading",
				pickerUri: null,
				total: items.length,
				downloaded,
				skipped,
				message: `Downloading ${downloaded + skipped} of ${items.length}…`
			};
		};
		update();

		const known = new Set(this.photos.map((p) => p.id));
		for (const item of items) {
			if (signal.aborted) throw new Error("aborted");
			if (known.has(item.id)) {
				skipped++;
				update();
				continue;
			}

			try {
				const photo = await this.downloadOne(item, signal);
				if (photo) {
					this.photos.push(photo);
					known.add(item.id);
					this.writeJson("photos.json", this.photos);
					downloaded++;
				} else {
					skipped++;
				}
			} catch (error) {
				if (signal.aborted) throw error;
				Log.warn(`[${this.name}] Couldn't download ${item.id}: ${error.message}`);
				skipped++;
			}
			update();
		}

		this.importStatus = {
			state: "completed",
			pickerUri: null,
			total: items.length,
			downloaded,
			skipped,
			message: `Added ${downloaded} photo${downloaded === 1 ? "" : "s"}${skipped ? `, skipped ${skipped} (already added or unsupported)` : ""}.`
		};
	},

	async downloadOne (item, signal) {
		const file = item.mediaFile;
		// baseUrl needs size parameters and the bearer token; it's valid for about an hour.
		const response = await this.googleFetch(`${file.baseUrl}=w${this.downloadWidth}-h${this.downloadHeight}`, { signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);

		const mime = (response.headers.get("content-type") || file.mimeType || "").split(";")[0].trim().toLowerCase();
		const ext = MIME_EXTENSIONS[mime];
		if (!ext) return null;

		const baseName = safeName(item.id);
		const fileName = baseName + ext;
		await fsp.writeFile(path.join(this.photosDir, fileName), Buffer.from(await response.arrayBuffer()));

		// Small thumbnail for the setup page grid.
		let thumb = null;
		try {
			const thumbResponse = await this.googleFetch(`${file.baseUrl}=w400-h400-c`, { signal });
			if (thumbResponse.ok) {
				thumb = `${baseName}.jpg`;
				await fsp.writeFile(path.join(this.thumbsDir, thumb), Buffer.from(await thumbResponse.arrayBuffer()));
			}
		} catch (error) {
			if (signal.aborted) throw error;
		}

		const meta = file.mediaFileMetadata || {};
		const make = meta.cameraMake;
		const model = meta.cameraModel;
		return {
			id: item.id,
			file: fileName,
			thumb,
			takenAt: item.createTime || null,
			width: meta.width || null,
			height: meta.height || null,
			camera: model ? (make && !model.toLowerCase().startsWith(make.toLowerCase()) ? `${make} ${model}` : model) : make || null,
			fileName: file.filename || null,
			addedAt: new Date().toISOString()
		};
	},

	setImportState (state, message) {
		this.importStatus = { ...this.importStatus, state, pickerUri: null, message };
	},

	/* ---------------- managing cached photos ---------------- */

	async removePhoto (id) {
		const photo = this.photos.find((p) => p.id === id);
		if (!photo) throw httpError(404, "Photo not found.");
		this.photos = this.photos.filter((p) => p !== photo);
		this.writeJson("photos.json", this.photos);
		await this.deleteFiles(photo);
		this.sendPhotos();
		return { removed: 1 };
	},

	async clearPhotos () {
		const removed = this.photos;
		this.photos = [];
		this.writeJson("photos.json", this.photos);
		for (const photo of removed) await this.deleteFiles(photo);
		this.sendPhotos();
		return { removed: removed.length };
	},

	async deleteFiles (photo) {
		await fsp.rm(path.join(this.photosDir, photo.file), { force: true });
		if (photo.thumb) await fsp.rm(path.join(this.thumbsDir, photo.thumb), { force: true });
	},

	/* ---------------- storage ---------------- */

	readJson (name, fallback) {
		try {
			return JSON.parse(fs.readFileSync(path.join(this.dataDir, name), "utf8"));
		} catch {
			return fallback;
		}
	},

	writeJson (name, value) {
		const file = path.join(this.dataDir, name);
		const temp = `${file}.tmp`;
		fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
		fs.renameSync(temp, file);
	}
});

/* ---------------- helpers ---------------- */

function httpError (status, message) {
	const error = new Error(message);
	error.status = status;
	return error;
}

function base64Url (buffer) {
	return buffer.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function emailFromIdToken (idToken) {
	// Straight from Google's token endpoint over TLS, so the payload is trusted.
	const part = (idToken || "").split(".")[1];
	if (!part) return null;
	try {
		return JSON.parse(Buffer.from(part, "base64url").toString("utf8")).email || null;
	} catch {
		return null;
	}
}

/** Google durations look like "5s" or "1799.5s". */
function durationMs (value, fallback) {
	const match = /^([\d.]+)s$/.exec(value || "");
	return match ? Math.max(1000, Number(match[1]) * 1000) : fallback;
}

function delay (ms, signal) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		}, { once: true });
	});
}

function safeName (id) {
	return String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
}

function escapeHtml (text) {
	return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
}
