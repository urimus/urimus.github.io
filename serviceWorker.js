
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
		self.clients.claim()
			.then(() => cleanupOldCache())
	);
});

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
				const key = new URL(url).href;
				const pending = IN_FLIGHT.get(key);

				console.log("[DELETE RECEIVED]", key, {
					inFlight: !!pending
				});

				return Promise.resolve(pending)
					.catch(() => {})
					.then(() => {
						return deleteImageAndMeta(cache, key);
					})
					.then(results => {
						console.log("[DELETE RESULT]", {
							url: key,
							imageDeleted: results[0],
							metadataDeleted: results[1]
						});

						return results;
					});
			})
		);
	})
);
});

// =====================================================
// IMAGE CACHE NOTIFICATION
// =====================================================

function notifyImageCacheResult(clientId, url, cached) {
	if (!clientId) return Promise.resolve();

	return self.clients.get(clientId)
		.then(client => {
			if (client) {
				client.postMessage({
					type: "IMAGE_CACHE_RESULT",
					url: url,
					cached: cached
				});
			}
		})
		.catch(() => {});
}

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

	// -------------------------------------------------
	// only-if-cached + cross-origin
	// -------------------------------------------------

	if (
		request.cache === "only-if-cached" &&
		request.mode !== "same-origin"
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

	event.respondWith(
		handleCOIRequest(request)
	);
});

// =====================================================
// COI REQUEST HANDLER
// =====================================================

function handleCOIRequest(request) {
	let requestToFetch = request;
	const url = new URL(request.url);

	// Apply credentialless to cross-origin no-cors requests
	if (
		coepCredentialless &&
		request.mode === "no-cors" &&
		url.origin !== self.location.origin
	) {
		requestToFetch = new Request(request, {
			credentials: "omit"
		});
	}

	return fetch(requestToFetch)
		.then(response => {
			// Modify headers only for navigation requests
			if (
				request.mode !== "navigate" ||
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

			return new Response(
				response.body,
				{
					status: response.status,
					statusText: response.statusText,
					headers: newHeaders
				}
			);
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
// DELETE IMAGE + METADATA
// =====================================================

function deleteImageAndMeta(cache, url) {
	return withKeyLock(url, () => {
		const metaRequest = new Request(
			getMetaKey(url)
		);

		return Promise.all([
			cache.delete(url),
			cache.delete(metaRequest)
		]);
	});
}

// =====================================================
// MAIN IMAGE HANDLER
// =====================================================

function createPreloadResponse() {
	return new Response(
		new Uint8Array([
			71, 73, 70, 56, 57, 97,
			1, 0, 1, 0, 128, 0, 0,
			0, 0, 0, 255, 255, 255,
			33, 249, 4, 1, 0, 0, 0, 0,
			44, 0, 0, 0, 0, 1, 0, 1, 0,
			0, 2, 2, 68, 1, 0, 59
		]),
		{
			status: 200,
			headers: {
				"Content-Type": "image/gif",
				"Cache-Control": "no-store"
			}
		}
	);
}

function handleImageRequest(event, request) {
	const originalUrl = new URL(request.url);
	const isPreload = originalUrl.searchParams.has("preload");

	originalUrl.searchParams.delete("preload");

	const cacheRequest = isPreload
		? new Request(originalUrl.href, request)
		: request;

	return caches.open(CACHE_NAME)
		.then(cache => {
			return cache.match(cacheRequest)
				.then(cached => {

					// -------------------------------------------------
					// CACHE HIT
					// -------------------------------------------------

					if (cached) {

						// Opaque responses are treated as cache misses.
						// For preload requests, report unavailable
						// without performing another fetch.

						if (cached.type === "opaque") {
							if (isPreload) {
								return notifyImageCacheResult(
									event.clientId,
									cacheRequest.url,
									false
								).then(() => {
									return createPreloadResponse();
								});
							}

							return fetchAndCache(cache, cacheRequest, true);
						}

						event.waitUntil(
							refreshIfNeeded(cache, cacheRequest)
						);

						if (isPreload) {
							return notifyImageCacheResult(
								event.clientId,
								cacheRequest.url,
								true
							).then(() => {
								return createPreloadResponse();
							});
						}

						return cached;
					}

					// -------------------------------------------------
					// CACHE MISS
					// -------------------------------------------------

					return fetchAndCache(cache, cacheRequest, false)
						.then(response => {
							if (isPreload) {
								return cache.match(cacheRequest)
									.then(cached => {
										return notifyImageCacheResult(
											event.clientId,
											cacheRequest.url,
											!!(cached && cached.type !== "opaque")
										).then(() => {
											return createPreloadResponse();
										});
									});
							}

							return response;
						});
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
			console.log(
				"[SW] refresh failed -",
				err
			);
		});
}

// =====================================================
// CACHE IMAGE + METADATA
// =====================================================

function cacheImageWithMeta(cache, request, response) {
	return withKeyLock(request.url, () => {
		const metaRequest = new Request(getMetaKey(request.url));

		console.log("[CACHE START]", request.url);

		const saveMeta = (attempt) => {
			console.log("[META SAVE]", attempt, request.url);

			return cache.put(metaRequest, new Response(Date.now().toString()))
			.catch(err => {
				console.error("[META ERROR]", request.url, err);

				if (attempt < 3) {
					return new Promise(resolve => {
						setTimeout(resolve, 300 * attempt);
					}).then(() => saveMeta(attempt + 1));
				}

				throw err;
			});
		};

		return cache.put(request, response.clone())
			.then(() => {
				console.log("[IMAGE SAVED]", request.url);
				return saveMeta(1);
			})
			.then(() => {
				console.log("[CACHE COMPLETE]", request.url);
				return response;
			})
			.catch(err => {
				console.error("[CACHE FAILED]", request.url, err);

				return Promise.all([
					cache.delete(request),
					cache.delete(metaRequest)
				])
				.catch(deleteError => {
					console.error("[ROLLBACK FAILED]", request.url, deleteError);
				})
				.then(() => response);
			});
	});
}

// =====================================================
// FETCH + CACHE
// =====================================================

function fetchAndCache(cache, request, skipCors = false) {
	const key = request.url;

	// -------------------------------------------------
	// DEDUPE SAME REQUESTS
	// -------------------------------------------------

	if (IN_FLIGHT.has(key)) {
		return IN_FLIGHT.get(key)
			.then(response => {
				if (
					response &&
					response.status !== 503 &&
					response.type !== "opaque"
				) {
					return response;
				}

				return cache.match(request)
					.then(fallback => {
						if (fallback && fallback.type !== "opaque") {
							return fallback;
						}

						return response && response.type !== "opaque"
							? response
							: new Response("", {
								status: 503
							});
					});
			})
			.catch(() => {
				return cache.match(request)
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

	// -------------------------------------------------
	// FETCH
	// -------------------------------------------------

	const promise = fetchImageRequest(request, skipCors)
		.then(response => {
			// -------------------------------------------------
			// EMPTY RESPONSE
			// -------------------------------------------------

			if (!response) {
				console.log(
					"[SW] caching failed - empty response:",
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
				console.log(
					"[SW] caching failed - bad status:",
					response.status,
					request.url
				);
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
				console.log(
					"[SW] caching failed - invalid content-type:",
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
						console.log(
							"[SW] caching failed - empty image:",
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
			console.log(
				"[SW] fetch failed -",
				err,
				request.url
			);

			return cache.match(request)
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
					"[SW] Expected CORS restriction. Retrying with no-cors:",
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
				return (
					Date.now() - Number(time) < MAX_AGE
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

// =====================================================
// CLEANUP
// =====================================================

function cleanupOldCache() {
	return caches.keys()
		.then(keys => {
			return Promise.all(
				keys.map(name => {
					if (name !== CACHE_NAME) {
						return caches.delete(name);
					}
				})
			);
		})
		.then(() => {
			return caches.open(CACHE_NAME);
		})
		.then(cache => {
			return cache.keys()
				.then(requests => {
					let chain = Promise.resolve();

					requests.forEach(request => {
						// -------------------------------------------------
						// skip meta entries
						// -------------------------------------------------

						if (
							new URL(request.url).searchParams.has(META_PARAM)
						) {
							return;
						}

						chain = chain.then(() => {
							const metaKey = getMetaKey(request.url);

							return cache.match(
								new Request(metaKey)
							)
							.then(meta => {
								if (!meta) {
									console.warn(
										"[SW] Removing image without metadata:",
										request.url
									);

									return deleteImageAndMeta(
										cache,
										request.url
									);
								}

								return meta.text()
									.then(time => {
										if (
											Date.now() - Number(time) > MAX_AGE
										) {
											console.log(
												"[SW] Removing expired image:",
												request.url
											);

											return deleteImageAndMeta(
												cache,
												request.url
											);
										}
									});
							});
						});
					});

					return chain;
				});
		});
}
