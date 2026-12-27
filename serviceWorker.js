
"use strict";

// =====================================================
// FAST IMAGE CACHE + COI SERVICE WORKER
// Promise version (no async / await)
// =====================================================

// =====================================================
// IMAGE CACHE
// =====================================================

const CACHE_NAME = "image-cache";
const META_PARAM = "sw-meta";

// 30 days
const MAX_AGE = 1000 * 60 * 60 * 24 * 30;

// in-flight dedupe
const IN_FLIGHT = new Map();

// Per-URL operation locks
const KEY_LOCKS = new Map();

// URLs currently being deleted
const DELETE_INTENT = new Map();

// =====================================================
// COI
// =====================================================

const coepCredentialless = true;

// =====================================================
// INSTALL / ACTIVATE
// =====================================================

self.addEventListener("install", () => {
	self.skipWaiting();
});

self.addEventListener("activate", event => {
	event.waitUntil(
		resetCache()
			.then(() => self.clients.claim())
	);
});

// =====================================================
// RESET CACHE
// =====================================================

function resetCache() {
	return caches.delete(CACHE_NAME);
}

// =====================================================
// MESSAGE
// =====================================================

self.addEventListener("message", event => {
	if (!event.data || event.data.type !== "DELETE_CACHED_IMAGES") {
		return;
	}

	const urls = event.data.urls || [];

	event.waitUntil(
		caches.open(CACHE_NAME).then(cache => {
			return Promise.all(
				urls.map(url => {
					return deleteImageSafely(
						cache,
						new URL(url).href
					);
				})
			);
		})
	);
});

// =====================================================
// FETCH
// =====================================================

self.addEventListener("fetch", event => {
	const request = event.request;

	// -------------------------------------------------
	// Only GET
	// -------------------------------------------------

	if (request.method !== "GET") {
		return;
	}

	// -------------------------------------------------
	// Only HTTP / HTTPS
	// -------------------------------------------------

	const url = new URL(request.url);

	if (
		url.protocol !== "http:" &&
		url.protocol !== "https:"
	) {
		return;
	}

	// =================================================
	// IMAGE
	// =================================================

	if (request.destination === "image") {
		event.respondWith(
			handleImageRequest(event, request)
		);
		return;
	}

	// =================================================
	// SAME-ORIGIN / COI
	// =================================================

	if (request.mode === "navigate") {
		event.respondWith(
			handleCOIRequest(request)
		);
		return;
	}
});

// =====================================================
// COI REQUEST HANDLER
// =====================================================

function handleCOIRequest(request) {
	return fetch(request)
		.then(response => {

			if (
				response.type === "opaque" ||
				response.status === 0
			) {
				return response;
			}

			const newHeaders = new Headers(response.headers);

			newHeaders.set(
				"Cross-Origin-Embedder-Policy",
				coepCredentialless
					? "credentialless"
					: "require-corp"
			);

			newHeaders.set(
				"Cross-Origin-Opener-Policy",
				"same-origin"
			);

			if (!coepCredentialless) {
				newHeaders.set(
					"Cross-Origin-Resource-Policy",
					"cross-origin"
				);
			}

			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers: newHeaders
			});
		})
		.catch(error => {
			console.error(
				"[SW] COI fetch failed:",
				request.url,
				error
			);

			return Response.error();
		});
}

// =====================================================
// KEY LOCK
// =====================================================

function withKeyLock(url, task) {
	const key = new URL(url).href;
	const previous = KEY_LOCKS.get(key) || Promise.resolve();

	const operation = previous
		.catch(() => {})
		.then(task);

	let tracked;

	tracked = operation.then(
		result => {
			if (KEY_LOCKS.get(key) === tracked) {
				KEY_LOCKS.delete(key);
			}

			return result;
		},
		error => {
			if (KEY_LOCKS.get(key) === tracked) {
				KEY_LOCKS.delete(key);
			}

			throw error;
		}
	);

	KEY_LOCKS.set(key, tracked);

	return tracked;
}

// =====================================================
// SAFE DELETE
// =====================================================

function deleteImageSafely(cache, url) {
	const key = new URL(url).href;

	// Already deleting this URL
	if (DELETE_INTENT.has(key)) {
		return DELETE_INTENT.get(key);
	}

	// Capture current in-flight request
	const pending = IN_FLIGHT.get(key);

	let deletion;

	deletion = Promise.resolve(pending)
		.catch(() => {})
		.then(() => {
			return deleteImageAndMeta(cache, key);
		})
		.finally(() => {
			if (DELETE_INTENT.get(key) === deletion) {
				DELETE_INTENT.delete(key);
			}
		});

	// Set intent synchronously
	DELETE_INTENT.set(key, deletion);

	return deletion;
}

// =====================================================
// DELETE IMAGE + METADATA
// =====================================================

function deleteImageAndMeta(cache, url) {
	return withKeyLock(url, () => {
		const key = new URL(url).href;
		const metaKey = getMetaKey(key);

		return Promise.all([
			cache.delete(key, {
				ignoreVary: true
			}),
			cache.delete(metaKey)
		]);
	});
}

// =====================================================
// HANDLE IMAGE REQUEST
// =====================================================

function handleImageRequest(event, request) {

	// -------------------------------------------------
	// WAIT FOR ACTIVE DELETE
	// -------------------------------------------------

	if (DELETE_INTENT.has(request.url)) {
		return DELETE_INTENT.get(request.url)
			.catch(() => {})
			.then(() => {
				return handleImageRequest(event, request);
			});
	}

	// -------------------------------------------------
	// MAIN OPERATION
	// -------------------------------------------------

	return caches.open(CACHE_NAME)
		.then(cache => {
			return cache.match(request, {
				ignoreVary: true
			})
				.then(cached => {

					// -----------------------------------------
					// CACHE HIT
					// -----------------------------------------

					if (cached) {

						// Opaque responses cannot be returned from cache.
						if (cached.type === "opaque") {
							return isFresh(cache, request)
								.then(fresh => {
									return fetchAndCache(
										cache,
										request,
										fresh
									);
								})
								.catch(() => {
									return fetchAndCache(
										cache,
										request,
										true
									);
								});
						}

						event.waitUntil(
							refreshIfNeeded(cache, request)
						);

						return cached;
					}

					// -----------------------------------------
					// CACHE MISS
					// -----------------------------------------

					return fetchAndCache(
						cache,
						request
					);
				});
		});
}

// =====================================================
// REFRESH IF TTL EXPIRED
// =====================================================

function refreshIfNeeded(cache, request) {
	return isFresh(cache, request)
		.then(fresh => {
			if (!fresh) {
				return fetchAndCache(cache, request);
			}
		})
		.catch(err => {
			console.warn(
				"[SW] Image refresh failed:",
				request.url,
				err
			);
		});
}

// =====================================================
// CACHE IMAGE + METADATA
// =====================================================

function cacheImageWithMeta(cache, request, response) {
	return withKeyLock(request.url, () => {
		const key = request.url;

		// Do not cache images marked for deletion
		if (DELETE_INTENT.has(key)) {
			return response;
		}

		const metaRequest = new Request(
			getMetaKey(key)
		);

		return cache.put(
			request,
			response.clone()
		)
		.then(() => {
			return cache.put(
				metaRequest,
				new Response(Date.now().toString())
			);
		})
		.then(() => response)
		.catch(err => {
			console.error(
				"[SW] Image + metadata cache failed:",
				key,
				err
			);

			return Promise.all([
				cache.delete(request, {
					ignoreVary: true
				}),
				cache.delete(metaRequest)
			])
			.catch(deleteError => {
				console.error(
					"[SW] Image + metadata rollback failed:",
					key,
					deleteError
				);
			})
			.then(() => response);
		});
	});
}

// =====================================================
// FETCH + CACHE
// =====================================================

function fetchAndCache(cache, request, skipCors = false) {
	const key = request.url + "|skipCors:" + skipCors;
	const deleteKey = request.url;

const trace = [
	"html_editor/information.svg",
	"feed/link.svg",
	"feed/mailto.svg",
	"feed/image.svg",
	"background/sticky_note.png",
	"background/viking.png",
	"background/brick_wall.jpg",
	"styles/sunshine2_3.gif",
	"urimas.jpg"
].some(path => request.url.includes(path));
/*
console.log(
	"[SW] TRACE CHECK:",
	trace,
	request.url
);
*/
if (trace) {
	console.log(
		"[SW] IN_FLIGHT CHECK:",
		request.url,
		"skipCors:",
		skipCors,
		"key exists:",
		IN_FLIGHT.has(key)
	);
}
	// -------------------------------------------------
	// WAIT FOR ACTIVE DELETE
	// -------------------------------------------------

	if (DELETE_INTENT.has(deleteKey)) {

	if (trace) {
		console.log(
			"[SW] WAIT DELETE:",
			request.url
		);
	}
		return DELETE_INTENT.get(deleteKey)
			.catch(() => {})
			.then(() => {

			if (trace) {
				console.log(
					"[SW] DELETE FINISHED:",
					request.url
				);
			}
				return fetchAndCache(
					cache,
					request,
					skipCors
				);
			});
	}

	// -------------------------------------------------
	// DEDUPE SAME REQUESTS
	// -------------------------------------------------

	if (IN_FLIGHT.has(key)) {
if (trace) {
	console.log(
		"[SW] IN_FLIGHT JOIN:",
		request.url,
		"skipCors:",
		skipCors
	);
}
		return IN_FLIGHT.get(key)
			.then(response => {
				if (
					response &&
					response.status !== 503 &&
					response.type !== "opaque"
				) {
					return response.clone();
				}

				return cache.match(request, {
					ignoreVary: true
				})
					.then(fallback => {
						if (fallback && fallback.type !== "opaque") {
							return fallback;
						}

						return response && response.type !== "opaque"
							? response.clone()
							: new Response("", {
								status: 503
							});
					});
			})
			.catch(() => {
				return cache.match(request, {
					ignoreVary: true
				})
					.then(fallback => {
						if (fallback && fallback.type !== "opaque") {
							return fallback;
						}

						return new Response("", {
							status: 503
						});
					});
			});
	}

if (trace) {
	console.log(
		"[SW] IN_FLIGHT START:",
		request.url,
		"skipCors:",
		skipCors
	);
}

	// -------------------------------------------------
	// FETCH
	// -------------------------------------------------

	const promise = fetchImageRequest(request, skipCors)
		.then(response => {
			// -------------------------------------------------
			// EMPTY RESPONSE
			// -------------------------------------------------

			if (!response) {
				console.warn(
					"[SW] Empty image response:",
					request.url
				);
				return response;
			}

			// -------------------------------------------------
			// ALLOW:
			// - normal 200 responses
			// - opaque cross-origin responses
			// -------------------------------------------------

			if (
				response.status !== 200 &&
				response.type !== "opaque"
			) {
				console.warn(
					"[SW] Image response has invalid status:",
					response.status,
					request.url
				);
				return response;
			}

			// -------------------------------------------------
			// NO CACHE
			// -------------------------------------------------

			if (skipCors) {
	if (trace) {
		console.warn(
			"[SW] SKIP CACHE:",
			request.url,
			"skipCors:",
			skipCors
		);
	}
				return response;
			}

			// -------------------------------------------------
			// OPAQUE RESPONSE
			// -------------------------------------------------

			if (response.type === "opaque") {
				return cacheImageWithMeta(
					cache,
					request,
					response
				);
			}

			// -------------------------------------------------
			// VALIDATE CONTENT TYPE
			// -------------------------------------------------

			const contentType =
				response.headers.get("content-type") || "";

			if (
				contentType.indexOf("image/") !== 0
			) {
				console.warn(
					"[SW] Invalid image content-type:",
					contentType,
					request.url
				);
				return response;
			}

			// -------------------------------------------------
			// VERIFY IMAGE DATA
			// -------------------------------------------------

			return response.clone().blob()
				.then(blob => {
					if (
						!blob ||
						blob.size === 0
					) {
						console.warn(
							"[SW] Empty image data:",
							request.url
						);
						return response;
					}

					// -------------------------------------------------
					// CACHE
					// -------------------------------------------------

					return cacheImageWithMeta(
						cache,
						request,
						response
					);
				});
		})
		.catch(err => {
			console.error(
				"[SW] Image fetch failed:",
				request.url,
				err
			);

			return cache.match(request, {
				ignoreVary: true
			})
				.then(fallback => {
					if (fallback && fallback.type !== "opaque") {
						return fallback;
					}

					return new Response("", {
						status: 503
					});
				});
		})
		.finally(() => {
			IN_FLIGHT.delete(key);
		});

	IN_FLIGHT.set(
		key,
		promise
	);

	return promise;
}

// =====================================================
// IMAGE FETCH
// =====================================================
//
// Try CORS first for cross-origin no-cors image requests.
// If the server does not support CORS, fall back to
// a credentialless no-cors request.
// =====================================================

function fetchImageRequest(request, skipCors = false) {
	const url = new URL(request.url);

	// Cross-origin no-cors
	if (
		coepCredentialless &&
		request.mode === "no-cors" &&
		url.origin !== self.location.origin
	) {
		// Skip CORS if opaque response is already cached
		if (skipCors) {
			const fallbackRequest = new Request(request, {
				credentials: "omit"
			});

			return fetch(fallbackRequest);
		}

		// Try CORS first
		const corsRequest = new Request(request, {
			mode: "cors",
			credentials: "omit"
		});

		return fetch(corsRequest)
			.catch(() => {
				console.log(
					"%c INFO ",
					"background: #60a5fa; color: #ffffff; font-weight: bold; padding: 3px 7px; border-radius: 10px;",
					"[SW] Expected CORS image request failure. Retrying with opaque no-cors:",
					request.url
				);

				// Fallback to credentialless no-cors
				const fallbackRequest = new Request(request, {
					credentials: "omit"
				});

				return fetch(fallbackRequest);
			});
	}

	return fetch(request);
}

// =====================================================
// TTL CHECK
// =====================================================

function isFresh(cache, request) {
	return cache.match(
		new Request(
			getMetaKey(request.url)
		)
	)
	.then(meta => {
		if (!meta) {
			return false;
		}

		return meta.text()
			.then(time => {
				const timestamp = Number(time);

				return (
					Number.isFinite(timestamp) &&
					timestamp > 0 &&
					Date.now() - timestamp < MAX_AGE
				);
			});
	});
}

// =====================================================
// META KEY
// =====================================================

function getMetaKey(url) {
	const metaUrl = new URL(url);
	metaUrl.searchParams.set(META_PARAM, "1");
	return metaUrl.href;
}
