"use strict";
// ------------- Global Variables ---------------- //
let clickStarted = false;
const cacheName = "image-cache";
// ------------- End of Global Variables ---------------- //

// =====================================================
// YOUTUBE — CREDENTIALLESS IFRAMES
// =====================================================

(function() {

	const descriptor = Object.getOwnPropertyDescriptor(
		HTMLIFrameElement.prototype,
		"src"
	);
	const originalSetAttribute = Element.prototype.setAttribute;

	const prepareYouTube = (iframe, value) => {
		let url;
		try {
			url = new URL(String(value), document.baseURI);
		} catch (e) {
			return value;
		}

		if (!/(^|\.)youtube(-nocookie)?\.com$/i.test(url.hostname)) {
			return value;
		}

		// Credentialless
		if ("credentialless" in iframe) {
			iframe.credentialless = true;
		}

		// Permissions
		iframe.setAttribute(
			"allow",
			"accelerometer; autoplay; clipboard-write; encrypted-media; " +
			"fullscreen; gyroscope; picture-in-picture"
		);

		// YouTube autoplay
		url.searchParams.set("autoplay", "1");
		url.searchParams.set("mute", "0");
		return url.toString();
	}

	// Intercept iframe.src
	if (descriptor && descriptor.set && descriptor.get) {
		Object.defineProperty(HTMLIFrameElement.prototype, "src", {
			configurable: descriptor.configurable,
			enumerable: descriptor.enumerable,
			get: descriptor.get,
			set: function(value) {
				value = prepareYouTube(this, value);
				descriptor.set.call(this, value);
			}
		});
	}

	// Intercept setAttribute("src", ...)
	Element.prototype.setAttribute = function(name, value) {
		if (
			this instanceof HTMLIFrameElement &&
			String(name).toLowerCase() === "src"
		) {
			value = prepareYouTube(this, value);
		}
		return originalSetAttribute.call(this, name, value);
	};
})();

// =====================================================
// SERVICE WORKER + COI
// =====================================================

function cacheAudit() {
	return caches.open(cacheName)
		.then(cache => {
			return cache.keys().then(keys => {
				const keySet = new Set(keys.map(request => request.url));
				const metadata = keys.filter(request =>
					new URL(request.url).searchParams.get("sw-meta") === "1"
				);
				const images = keys.filter(request =>
					!new URL(request.url).searchParams.has("sw-meta")
				);

				console.group(`[SW] Cache ${cacheName} Contents:`);
				console.table({
					total: keys.length,
					metadata: metadata.length,
					images: images.length
				});

				const missingMetadata = [];

				images.forEach(image => {
					const metaUrl = new URL(image.url);
					metaUrl.searchParams.set("sw-meta", "1");

					if (!keySet.has(metaUrl.href)) {
						missingMetadata.push(image.url);
					}
				});

				if (missingMetadata.length > 0) {
					console.error(
						"[SW] ❌",
						missingMetadata.length,
						"images without metadata:",
						missingMetadata
					);
				} else {
					console.log(
						"[SW] ✅ All",
						images.length,
						"images have metadata"
					);
				}
				console.groupEnd();
			});
		})
		.catch(error => {
			console.error("[SW] Cache audit failed:", error);
		});
}

if ("serviceWorker" in navigator) {
	const reloadedBySelf = sessionStorage.getItem("coiReloadedBySelf");
	sessionStorage.removeItem("coiReloadedBySelf");

	navigator.serviceWorker.addEventListener("controllerchange", () => {
		console.log("[SW] Controller changed. crossOriginIsolated:", crossOriginIsolated);

		if (reloadedBySelf) {
			console.log("[SW] Reload already performed. No further reload.");
			return;
		}

		sessionStorage.setItem("coiReloadedBySelf", "controllerchange");
		console.log("[SW] Reloading page after controller change.");
		window.location.reload();
	});

	navigator.serviceWorker.register("/serviceWorker.js", {
		scope: "/"
	})
	.then(registration => {
		console.log("[SW] Service Worker Registered. crossOriginIsolated:", crossOriginIsolated);

		cacheAudit();

		registration.addEventListener("updatefound", () => {
			console.log("[SW] Update found. Installing new version.");
		});

		if (registration.active && !navigator.serviceWorker.controller) {
			console.log("[SW] Active worker is not controlling the page.");
			sessionStorage.setItem("coiReloadedBySelf", "notcontrolling");
			console.log("[SW] Reloading page to activate Service Worker.");
			window.location.reload();
			return;
		}
	})
	.catch(error => {
		console.error("[SW] Registration failed:", error);
	});
}

// --- tab navigation ---
function keyboardClick(event, el) {
	el.dispatchEvent(new MouseEvent('click', {
		bubbles: true,
		cancelable: true,
		ctrlKey: event.ctrlKey,
		shiftKey: event.shiftKey,
		altKey: event.altKey,
		metaKey: event.metaKey
	}));
	if (typeof el.onmouseleave === 'function') el.onmouseleave();
}

function getClickable() {
	const el = document.activeElement;
	if (!el || el.disabled) return null;
	if (el.matches('input, textarea, select') || el.isContentEditable) return null;
	if (!el.matches('button, a, [role="button"], [tabindex]:not([tabindex="-1"])')) return null;
	return el;
}

document.addEventListener('keydown', e => {
	const el = getClickable();
	if (!el) return;
	if (e.key === ' ') {
		e.preventDefault();
		return;
	}
	if (e.key === 'Enter') {
		e.preventDefault();
		if (!e.repeat) keyboardClick(e, el);
	}
});

document.addEventListener('keyup', e => {
	if (e.key !== ' ') return;
	const el = getClickable();
	if (!el) return;
	keyboardClick(e, el);
});

// --- back/forward processing ---
function handleBackForward() {
	clickStarted = false;
	const ev = new PointerEvent('pointerleave');
	document.querySelectorAll(
		'[id^="menu_"],[id^="flag_"],[id^="sortby_"],[id^="feed_"],[id^="contents_"]'
	).forEach(el => {
		el.dispatchEvent(ev);
	});
}

window.addEventListener("pageshow", event => {
	const navEntries = performance.getEntriesByType("navigation");
	const nav = navEntries && navEntries.length ? navEntries[0] : null;
	const isBackForward = (nav && nav.type === "back_forward") ||
		(performance.navigation && performance.navigation.type === 2) ||
		event.persisted;

	if (isBackForward) {
		handleBackForward();
	}
});

window.addEventListener("popstate", () => {
	handleBackForward();
});

// --- preload ---
function round(num, digits = 4) {
	const factor = 10 ** digits;
	return Math.round(num * factor) / factor;
}

function logIfCachingComplete(state, total) {
	if (state.completed || state.cached + state.opaque + state.failed < total) return;
	state.completed = true;

	console.groupCollapsed(`[SW] ${state.source} caching completed`);
	console.log("Total:", total);
	console.log("Cached:", state.cached);
	console.log("Opaque:", state.opaque);
	console.log("Failed:", state.failed);
	console.log("Duration:", round((performance.now() - state.startTime) / 1000, 2), "s");
	console.groupEnd();
}

function loadNextCacheImage(state, images) {
	state.index++;
	if (state.index >= images.length) return;

	// -------------------------------------------------
	// PRELOAD PARAMETER IN URL
	// Keep the original URL (cacheUrl) for Cache Storage lookup.
	// Add "preload=1" only to bypass the browser HTTP cache.
	// Service Worker removes this parameter before caching.
	// -------------------------------------------------

	const imgUrl = new URL(images[state.index], document.baseURI);
	const cacheUrl = imgUrl.href;
	imgUrl.searchParams.set("preload", "1");

	const img = new Image();
	img.onload = function () {
		caches.open(cacheName)
			.then(cache => cache.match(cacheUrl, {
				ignoreVary: true
			}))
			.then(response => {
				if (!response) {
					state.failed++;
				} else if (response.type === "opaque") {
					state.opaque++;
				} else {
					state.cached++;
				}
				logIfCachingComplete(state, images.length);
				loadNextCacheImage(state, images);
			})
			.catch(error => {
				state.failed++;
				logIfCachingComplete(state, images.length);
				loadNextCacheImage(state, images);
			});
	};
	img.onerror = function () {
		state.failed++;
		logIfCachingComplete(state, images.length);
		loadNextCacheImage(state, images);
	};
	img.src = imgUrl.href;
}

function preloadImages(images, source) {
	if (!images || images.length === 0) return;

	console.log(`[SW] ${source} caching started`);

	const state = {
		index: -1,
		cached: 0,
		opaque: 0,
		failed: 0,
		completed: false,
		startTime: performance.now(),
		source
	};

	for (let i = 0; i < Math.min(images.length, 5); i++) {
		loadNextCacheImage(state, images);
	}
}

function preloadImagesGeneral() {

	const images = [
	
		...["date_black","date_blue","date_green","date_red","date_selected","date_white",
		"flag_black","flag_blue","flag_green","flag_red","flag_selected","flag_white",
		"name_black","name_blue","name_green","name_red","name_selected","name_white"]
			.map(f => `/scripts/contents/icons/sortby_${f}.svg`),
			
		...["","_avi","_doc","_mp4","_odp","_odt", "_pdf","_ppt","_txt","_wmv"]
			.map(f => `/cv/icons/google_drive${f}.svg`),
			
		...["angola","antigua","argentina","aruba","australia","austria","bahrain","belgium","bosnia",
		"botswana","brazil","brunei","bulgaria","burkina_faso","burundi","cambodia","cameroon",
		"canada","chad","chile","china","colombia","congo","costa_rica","croatia","cuba","cyprus",
		"czech","denmark","dominican-rep","east_timor","ecuador","egypt","el_salvador","england",
		"equatorial_guinea","eritrea","estonia","ethiopia","finland","france","georgia","germany",
		"ghana","greece","greenland","grenada","guam","guyana","haiti","honduras","hong_kong",
		"hungary","iceland","indonesia","iran","iraq","ireland","israel","italy","jamaica","japan",
		"jordan","kazakhstan","kenya","kiribati","kuwait","kyrgyzstan","laos","latvia","lebanon",
		"lesotho","liberia","libya","liechtenstein","lithuania","luxembourg","macao","macedonia",
		"madagascar","malawi","malaysia","malta","marshall_islands","mauritania","mauritius","mexico",
		"micronesia","monaco","montenegro","morocco","namibia","nepal","netherlands","new_zealand",
		"nicaragua","niger","nigeria","north_mariana_islands","north_korea","norway","olympics","oman",
		"pakistan","palau","panama","papua_new_guinea","paraguay","peru","philippines","poland","portugal",
		"puerto_rico","qatar","romania","russia","rwanda","samoa","sanmarino","sao_tome_and_principe",
		"saudi_arabia","scotland_1","scotland_2","senegal","serbia","singapore","slovakia","slovenia",
		"solomon_islands","somalia","south_africa","south_korea","spain","spqr","sri_lanka","st_lucia",
		"sudan","sweden","switzerland","syria","taiwan","tanzania","thailand","togo","tokelau","tonga",
		"trinidad_and_tobago","tunisia","turkey","turkmenistan","tuvalu","uae","ukraine","ulster",
		"united_kingdom","uruguay","usa","ussr","vatican","venezuela","virgin_islands","wales",
		"yugoslavia","afghanistan","aland","albania","algeria","american_samoa"]
			.map(f => `/lang/all/${f}.gif`),

		...["generate","information","information_red","logout","replace","replace_minus","replace_plus",
		"resize_folder_images","resize_image", "search"]
			.map(f => `/images/icons/html_editor/${f}.svg`),

		...["api_icon","attribution","build","copyright","link","loading","loading_red","mailto","image",
		"mailto_red","rss_icon","tips"]
			.map(f => `/images/icons/feed/${f}.svg`),
		...["artemis","nasa_worm","yonhap_news"]
			.map(f => `/images/icons/feed/${f}_logo.svg`),
		...["mercopress","phys_org"]
			.map(f => `/images/icons/feed/${f}_logo.png`),
		...["error.jpg","no_image.png"]
			.map(f => `/images/icons/error/${f}`),

		...["action_adventure","action_horror","amv","ancient_rome","anekdots","animation",
		"arnold_schwarzenegger","audio_video_processing","body_horror","book",
		"bruce_willis","card","chanson","chupacabra","data_processing","disco","drawing",
		"dystopia","einstein","energy_drinks","evil","falsifiability","gotham_city",
		"guitar_electronic","heffalump","historical_fiction","html_editor",
		"hyperspace","ide","ireland","jason_statham","junk","language_select",
		"links","matrix","metal","michael_douglas","middle_ages","milla_jovovich",
		"mockbuster","national","news","photos","pop","post_apocalyptic",
		"programming_languages","psychedelic","psychology","punk","puzzle","racing",
		"rap","reggae","rock","rpg","satan_symbols","satanism_atheistic",
		"satanism_theistic","short","simulation","sitcom","site_map","space_opera",
		"sssr","star_trek","sticky_note","strategy","stuff","succubus","superhero",
		"sylvester_stallone","text_processing","totalitarianism","usa_ussr","viking",
		"vin_diesel","warlock","wicca","work"]
			.map(f => `/images/icons/background/${f}.png`),

		...["background/brick_wall.jpg","styles/sunshine2_3.gif","colors.gif", "urmas.jpg"]
			.map(f => `/images/icons/${f}`)

	];

	preloadImages(images, "general images");
}

// --- html editor menu corr ---
function checkMenu6() {
	const menu6 = document.getElementById('menu_6');
	if (!menu6) return;

	const disableMenu6 = title => {
		if (menu6.dataset.menuDisabled) return;
		menu6.setAttribute("title", title);
		menu6.dataset.ttcolor = "blue";
		menu6.innerHTML =
			"<s style='text-decoration: line-through; text-decoration-thickness: 2px;'>" +
			menu6.innerHTML.trim() +
			"</s>";
		menu6.dataset.menuDisabled = "true";
	}

	if (isMobile()) {
		disableMenu6(t("htmlEditorIsNotSupported"));
		return;
	} 

	axios.get("scripts/php/checkPHP.php")
	.then(
		response => {
			const data = response.data;
			if (String(data).startsWith("<?")) {
				disableMenu6(
					t("phpIsNotSupported") +
					window.location.hostname +
					t("htmlEditorIsNotFunctioning")
				);
			}
		},
		error => {
			consoleAxiosError(error);
			disableMenu6(
				t("phpIsNotSupported") +
				window.location.hostname +
				t("htmlEditorIsNotFunctioning")
			);
		}
	);
}

// --- Listerners ---
document.addEventListener("DOMContentLoaded", () => {

	setBackgroundImages();
	const langMap = {
		ru: "rus",
		en: "eng",
		la: "lat"
	};
	const lang = langMap[document.documentElement.lang] || "eng";

	changeLanguage(lang);
	checkMenu6();

	const page = window.location.pathname;
	if (page == "/" || page == "/index.html") return;
	document.body.addEventListener("pointerover", (event) => {
		const topEl = document.elementFromPoint(event.clientX, event.clientY);
		if (topEl === document.body) {
			hideSubMenu();
		}
	});
	document.body.addEventListener("pointerdown", (event) => {
		if (event.target === document.body) hideSubMenu();
	});

});

window.addEventListener("resize", () => {
	processPageResize();
});

screen.orientation.addEventListener("change", () => {
	processPageResize();
});

// --- isMobile ---
function isMobile() {
	return /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(navigator.userAgent);
}
function isTouchDevice() {
	return (
		'ontouchstart' in window ||
		navigator.maxTouchPoints > 0
	);
}
function hasHover() {
	return window.matchMedia('(hover: hover)').matches;
}
function isMobileLike() {
    return isMobile() || (isTouchDevice() && !hasHover());
}

// --- additional functions ---
function getScrollbarWidth(el) {
	if (!el || isTouchDevice()) return 0;
	return el.offsetWidth - el.clientWidth;
}
function getScrollbarHeight(el) {
	if (!el || isTouchDevice()) return 0;
	return el.offsetHeight - el.clientHeight;
}
function getViewportWidth() {
	return (window.visualViewport?.width) || document.documentElement.clientWidth || window.innerWidth;
}
function getViewportHeight() {
	return (window.visualViewport?.height) || document.documentElement.clientHeight || window.innerHeight;
}

// --- axios error ---
function logData(caption, data, maxLength = 100) {
	console.log(caption);

	const truncate = value => {
		if (typeof value === "string" && value.length > maxLength) {
			return value.slice(0, maxLength) + "… [" + value.length + " chars]";
		}
		return value;
	};

	if (data instanceof FormData) {
		for (const [key, value] of data.entries()) {
			if (value instanceof File) {
				console.log(
					`  ${key}: [File]`,
					`${value.name} (${value.type || "unknown"}, ${value.size} bytes)`
				);
			} else {
				console.log(`  ${key}:`, truncate(value));
			}
		}
		return;
	}

	if (typeof data === "object" && data !== null) {
		Object.entries(data).forEach(([key, value]) => {
			console.log(`  ${key}:`, truncate(value));
		});
	} else {
		console.log("  ", data);
	}
}

function consoleAxiosError(error, description) {
	const config = error.config || {};
	const response = error.response || {};

	const method = (config.method || "GET").toUpperCase();

	const baseURL = config.baseURL || "";
	const url = config.url ? decodeURIComponent(config.url) : "";

	const getData =
		config.params && Object.keys(config.params).length > 0
			? config.params
			: "(no GET params)";

	let fullURL = baseURL + url;
	if (config.params) {
		const queryString = new URLSearchParams(config.params).toString();
		if (queryString) {
			fullURL += (fullURL.includes("?") ? "&" : "?") + queryString;
		}
	}

	let postData = "(none)";
	if (typeof config.data !== "undefined") postData = config.data;

	let message =
		"%cAJAX ERROR ["
		+ method
		+ " | "
		+ (response?.status
				? "Status " + response.status
				: error.message)
		+ (typeof description !== "undefined"
			? " | " + description
			: "")
		+ "]";

	console.groupCollapsed(message, "color:#ff5555;");

	console.log("URL:", fullURL);

	if (method === "GET" || getData !== "(no GET params)") {
		logData("GET params:", getData);
	}

	if (method !== "GET") {
		logData("POST data:", postData);
	}

	console.log("Error Code:", error.code || "(none)");
	console.log("Error Message:", error.message);
	console.log("Response:", response.data || "(none)");

	const headers = response.headers || {};
	if (headers["x-php-error"]) {
		console.log("=== PHP Error Details ===");
		console.log("Message:", decodeURIComponent(headers["x-php-message"] || "(none)"));
		console.log("File:", decodeURIComponent(headers["x-php-file"] || "(none)"));
		console.log("Line:", headers["x-php-line"] || "(none)");
		console.log("Complete PHP log:",
			window.location.origin + "/html_editor_rus.html?pattern=scripts/php/logs/errors.log");
		console.log("==================");
	}

	const stack = new Error().stack;
	if (stack) {
		console.log("=== JavaScript Call Stack ===");
		console.log(stack);
		console.log("==================");
	}

	console.groupEnd();
}

// --- pageResize ---
function processPageResize(lang) {

	const scrollDiv = document.getElementById('scrollDiv');
	const page = window.location.pathname;
	if (lang) { // load
		const excludedPages = ["/about_me", "/news", "/site_map", "/html_editor"];
		if ("serviceWorker" in navigator && !excludedPages.some(path => page.startsWith(path))) {
			requestIdleCallback(() => {
				navigator.serviceWorker.ready.then(() => {
					preloadImagesGeneral();
				});
			});
		}
	}

	if (page.startsWith("/about_me")) correctInformationDiv();

	if (page.startsWith("/html_editor") && !lang) { // not load
		const textArea = document.getElementById('textarea_area');
		if (textArea != null && textArea.value != "") adjustTextarea();
	}

	setBackgroundImages();
}

// --- setBackgroundImages ---
function setBackgroundImages() {

	if (isMobile()) return;
	
	const page = window.location.pathname;
	const imageWidth = (document.documentElement.clientWidth - 1000) / 2;
	let imgBg = document.getElementById("imgBg");
	let imgBgStar = document.getElementById("imgBgStar");
	if (!imgBg) {
		imgBg = document.createElement("img");
		imgBg.setAttribute('id', 'imgBg');
		imgBg.setAttribute('src', imgBgSrc);
		imgBg.setAttribute('style', 'position: fixed; bottom: 0px; left: 0px;');
		if (page != "/" && page != "/index.html") {
			imgBg.addEventListener("pointerenter", () => hideSubMenu());
		}
		document.body.appendChild(imgBg);
	}

	if (!imgBgStar) {
		imgBgStar = document.createElement("img");
		imgBgStar.setAttribute('id', 'imgBgStar');
		imgBgStar.setAttribute('src', imgBgStarSrc);
		imgBgStar.setAttribute('style', 'position: fixed; top: 0px; right: 0px;');
		if (page != "/" && page != "/index.html") {
			imgBgStar.addEventListener("pointerenter", () => hideSubMenu());
		}
		document.body.appendChild(imgBgStar);
	}
	if (imageWidth >= 50) {
		imgBg.style.display="block";
		imgBg.style.width=imageWidth+"px";
		imgBgStar.style.display="block";
		if (imageWidth < 300 / window.devicePixelRatio) {
			imgBgStar.style.width=imageWidth+"px";
		} else {
			imgBgStar.style.width=300 / window.devicePixelRatio+"px";
		}
	} else {
		imgBg.style.display="none";
		imgBgStar.style.display="none";
	}
}
