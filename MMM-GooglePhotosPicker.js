/* MMM-GooglePhotosPicker
 *
 * Full-screen background slideshow of photos picked from Google Photos and cached on the
 * mirror. Add photos from the setup page: http://<mirror-address>:8080/MMM-GooglePhotosPicker/
 *
 * Put it in the "fullscreen_below" region so everything else draws on top of it.
 */
Module.register("MMM-GooglePhotosPicker", {
	defaults: {
		// How long each photo stays up: "15s", "30s", "1m", "2m", "3m", "5m", "10m", "15m",
		// "30m", "1h", "2h", "4h" or "daily" (changes at midnight). A number means seconds.
		interval: "2m",
		transition: "fade", // "fade", "slide", "zoom" or "none"
		transitionDuration: 1500, // ms
		fit: "cover", // "cover" fills the screen (crops edges), "contain" shows the whole photo,
		// "auto" decides per photo: cover, unless that would crop more than maxCrop
		maxCrop: 0.2, // with fit "auto": the largest share of a photo (0 – 1) that may be cropped
		shuffle: true,
		order: "newest", // when shuffle is false: "newest", "oldest" or "added"

		showDateTaken: true,
		dateFormat: { year: "numeric", month: "long", day: "numeric" }, // Intl.DateTimeFormat options
		showCamera: false,
		showFileName: false,
		captionPosition: "top-center", // top-left, top-center, top-right, bottom-left, bottom-center, bottom-right

		showProgressBar: true, // thin bar along the bottom that fills over each photo's interval

		dimming: 0.25, // 0 – 1, darkens photos so text on top stays readable
		dataPath: "~/.mmm-googlephotospicker", // where tokens and downloaded photos are kept
		downloadWidth: 3840, // photos are downloaded to fit inside this box
		downloadHeight: 2160
	},

	getStyles () {
		return [this.file("MMM-GooglePhotosPicker.css")];
	},

	start () {
		this.photos = [];
		this.queue = [];
		this.current = null;
		this.activeLayer = 0;
		this.timer = null;
		this.intervalMs = this.parseInterval(this.config.interval);
		this.sendSocketNotification("GPP_INIT", {
			dataPath: this.config.dataPath,
			downloadWidth: this.config.downloadWidth,
			downloadHeight: this.config.downloadHeight
		});
	},

	getDom () {
		if (this.root) return this.root;

		const root = document.createElement("div");
		root.className = `gpp gpp--${this.config.transition} gpp--${this.config.fit}`;
		root.style.setProperty("--gpp-transition", `${Math.max(0, this.config.transitionDuration)}ms`);
		root.style.setProperty("--gpp-dim", String(Math.min(1, Math.max(0, this.config.dimming))));

		this.layers = [0, 1].map(() => {
			const img = document.createElement("img");
			img.className = "gpp__layer";
			img.alt = "";
			img.decoding = "async";
			root.appendChild(img);
			return img;
		});

		const dim = document.createElement("div");
		dim.className = "gpp__dim";
		root.appendChild(dim);

		this.caption = document.createElement("div");
		this.caption.className = `gpp__caption gpp__caption--${this.config.captionPosition}`;
		root.appendChild(this.caption);

		// The progress bar lives on <body> so it sits above every other region.
		if (this.config.showProgressBar) {
			this.progress = document.createElement("div");
			this.progress.className = "gpp-progress";
			this.progressFill = document.createElement("div");
			this.progressFill.className = "gpp-progress__fill";
			this.progress.appendChild(this.progressFill);
			document.body.appendChild(this.progress);
		}

		this.root = root;
		return root;
	},

	socketNotificationReceived (notification, payload) {
		if (notification !== "GPP_PHOTOS") return;

		const firstLoad = this.photos.length === 0;
		this.photos = Array.isArray(payload) ? payload : [];
		const ids = new Set(this.photos.map((p) => p.id));
		this.queue = this.queue.filter((p) => ids.has(p.id));

		if (this.photos.length === 0) {
			this.current = null;
			this.showEmpty();
			return;
		}

		// Current photo was deleted, or nothing showing yet: move on now.
		if (!this.current || !ids.has(this.current.id)) {
			this.advance(firstLoad ? this.restoreSaved() : null);
		}
	},

	/* ---------------- slideshow ---------------- */

	nextFromQueue () {
		if (this.queue.length === 0) {
			this.queue = this.buildOrder();
			// Don't repeat the photo that's on screen when a new round starts.
			if (this.queue.length > 1 && this.current && this.queue[0].id === this.current.id) {
				this.queue.push(this.queue.shift());
			}
		}
		return this.queue.shift();
	},

	buildOrder () {
		const list = [...this.photos];
		if (this.config.shuffle) {
			for (let i = list.length - 1; i > 0; i--) {
				const j = Math.floor(Math.random() * (i + 1));
				[list[i], list[j]] = [list[j], list[i]];
			}
			return list;
		}
		const time = (p) => Date.parse(this.config.order === "added" ? p.addedAt : p.takenAt || p.addedAt) || 0;
		return list.sort((a, b) => (this.config.order === "oldest" ? time(a) - time(b) : time(b) - time(a)));
	},

	async advance (resume = null) {
		clearTimeout(this.timer);
		const photo = resume?.photo || this.nextFromQueue();
		if (!photo) return;

		const layer = this.layers[1 - this.activeLayer];
		try {
			layer.src = photo.url;
			await layer.decode(); // wait until it's ready so the transition never shows a half-loaded image
		} catch {
			// Broken file: skip it.
			this.queue = this.queue.filter((p) => p.id !== photo.id);
			this.timer = setTimeout(() => this.advance(), 1000);
			return;
		}

		if (this.config.fit === "auto") {
			// Crop only photos close to the screen's shape; show the rest whole.
			const screenRatio = (layer.clientWidth || window.innerWidth) / (layer.clientHeight || window.innerHeight);
			const photoRatio = layer.naturalWidth / layer.naturalHeight;
			const crop = 1 - Math.min(photoRatio / screenRatio, screenRatio / photoRatio);
			const maxCrop = Math.min(1, Math.max(0, Number(this.config.maxCrop) || 0));
			layer.style.objectFit = crop > maxCrop ? "contain" : "cover";
		}

		const previous = this.layers[this.activeLayer];
		if (this.config.transition === "slide") {
			// Park the incoming photo off-screen to the right before it slides in.
			layer.style.transition = "none";
			layer.style.transform = "translateX(100%)";
			void layer.offsetWidth;
			layer.style.transition = "";
			layer.style.transform = "";
		}
		layer.classList.add("gpp__layer--active");
		previous.classList.remove("gpp__layer--active");
		this.activeLayer = 1 - this.activeLayer;
		this.current = photo;
		this.renderCaption(photo);

		const shownAt = resume?.shownAt ?? Date.now();
		const duration = this.durationFor(shownAt);
		const remaining = Math.max(1000, shownAt + duration - Date.now());
		this.saveState(photo, shownAt);
		this.startProgress(duration, duration - remaining);
		this.timer = setTimeout(() => this.advance(), remaining);
	},

	durationFor (shownAt) {
		if (this.intervalMs !== "daily") return this.intervalMs;
		const midnight = new Date(shownAt);
		midnight.setHours(24, 0, 0, 0);
		return midnight.getTime() - shownAt;
	},

	parseInterval (value) {
		if (typeof value === "number" && value > 0) return value * 1000;
		const text = String(value || "").trim().toLowerCase();
		if (text === "daily" || text === "1d" || text === "24h") return "daily";
		const match = /^(\d+(?:\.\d+)?)\s*(s|m|h)$/.exec(text);
		if (!match) {
			Log.warn(`[${this.name}] Unknown interval "${value}", using 2m`);
			return 120000;
		}
		const unit = { s: 1000, m: 60000, h: 3600000 }[match[2]];
		return Math.max(5000, Number(match[1]) * unit);
	},

	/* ---------------- caption ---------------- */

	renderCaption (photo) {
		const parts = [];
		if (this.config.showDateTaken && photo.takenAt) {
			const date = new Date(photo.takenAt);
			if (!Number.isNaN(date.getTime())) {
				parts.push(date.toLocaleDateString(config.locale || config.language || "en-US", this.config.dateFormat));
			}
		}
		if (this.config.showCamera && photo.camera) parts.push(photo.camera);
		if (this.config.showFileName && photo.fileName) parts.push(photo.fileName);
		this.caption.textContent = parts.join("  ·  ");
		this.caption.style.display = parts.length ? "" : "none";
	},

	showEmpty () {
		clearTimeout(this.timer);
		this.layers?.forEach((l) => l.classList.remove("gpp__layer--active"));
		if (this.caption) {
			this.caption.style.display = "";
			this.caption.textContent = `No photos yet. Add some at http://${location.host}/${this.name}/`;
		}
		this.stopProgress();
	},

	/* ---------------- progress bar ---------------- */

	startProgress (duration, elapsed) {
		if (!this.progressFill) return;
		const fill = this.progressFill;
		fill.style.transition = "none";
		fill.style.transform = `scaleX(${Math.min(1, elapsed / duration)})`;
		// Force a reflow so the reset takes effect before the new transition starts.
		void fill.offsetWidth;
		fill.style.transition = `transform ${Math.max(0, duration - elapsed)}ms linear`;
		fill.style.transform = "scaleX(1)";
	},

	stopProgress () {
		if (!this.progressFill) return;
		this.progressFill.style.transition = "none";
		this.progressFill.style.transform = "scaleX(0)";
	},

	/* ---------------- resume after a reload ---------------- */

	// With long intervals (hours, daily) a restart shouldn't skip to a new photo early.

	saveState (photo, shownAt) {
		try {
			localStorage.setItem(`${this.name}:${this.identifier}`, JSON.stringify({ id: photo.id, shownAt }));
		} catch {
			// storage unavailable
		}
	},

	restoreSaved () {
		try {
			const saved = JSON.parse(localStorage.getItem(`${this.name}:${this.identifier}`) || "null");
			const photo = saved && this.photos.find((p) => p.id === saved.id);
			if (photo && Date.now() < saved.shownAt + this.durationFor(saved.shownAt) - 1000) {
				return { photo, shownAt: saved.shownAt };
			}
		} catch {
			// ignore
		}
		return null;
	},

	suspend () {
		clearTimeout(this.timer);
		this.stopProgress();
	},

	resume () {
		if (this.photos.length) this.advance();
	}
});
