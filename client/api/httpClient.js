import { recordServerTime } from "@/utils/countdown";
// Thin fetch wrapper for the WoredaCare REST API (see API.md).
// Every module in this folder goes through `request`, so auth headers,
// the response envelope and error handling live in one place.

const BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:8080/api/v1";
const CSRF_COOKIE_NAME = "woreda_csrf";
const CSRF_STORAGE_KEY = "woreda_csrf_token";
// Older versions kept a copy of the access token readable by page scripts; remove it.
const LEGACY_TOKEN_KEY = "woreda_jwt_token";

function getCsrfToken() {
  if (typeof document !== "undefined") {
    const match = document.cookie.match(new RegExp("(^|;\\s*)(" + CSRF_COOKIE_NAME + ")=([^;]*)"));
    if (match) return decodeURIComponent(match[3]);
  }
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(CSRF_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  return null;
}

/** Remembers the CSRF token the server returned (mirrored in the X-CSRF-Token header). */
export function rememberCsrfToken(token) {
  if (!token) return;
  try {
    window.localStorage?.setItem(CSRF_STORAGE_KEY, token);
  } catch {
    // ignore
  }
}

/**
 * The access token (JWT) lives only in the server's HTTP-only "woreda_token" cookie, which the
 * browser sends with every request (credentials: "include"). Page scripts never see it, so an
 * injected script cannot steal it. This only clears what the client itself keeps.
 */
export const session = {
  clear: () => {
    try {
      window.localStorage?.removeItem(LEGACY_TOKEN_KEY);
      window.localStorage?.removeItem(CSRF_STORAGE_KEY);
    } catch {
      // ignore
    }
  },
};

// Drop a token stored by an older version of this app.
try {
  if (typeof window !== "undefined") window.localStorage?.removeItem(LEGACY_TOKEN_KEY);
} catch {
  // ignore
}

/** Error thrown for any non-2xx response, carrying the API's error envelope. */
export class ApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details || [];
  }
}

function buildUrl(path, params) {
  const url = new URL(`${BASE_URL}${path}`);
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, value);
  });
  return url.toString();
}

/**
 * Sends a request and unwraps the success envelope.
 * Resolves to `{ data, meta, message }`; rejects with `ApiError`.
 */
export async function request(method, path, { body, params, raw = false } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const csrfToken = getCsrfToken();
  if (csrfToken && ["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) {
    headers["X-CSRF-Token"] = csrfToken;
  }

  const response = await fetch(buildUrl(path, params), {
    method,
    headers,
    credentials: "include",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const responseCsrf = response.headers.get("x-csrf-token");
  if (responseCsrf) rememberCsrfToken(responseCsrf);

  if (raw && response.ok) return response;

  const payload = await response.json().catch(() => null);

  if (!response.ok || payload?.success === false) {
    throw new ApiError(payload?.message || response.statusText || "Request failed", {
      status: response.status,
      code: payload?.error?.code,
      details: payload?.error?.details,
    });
  }

  if (payload?.meta?.timestamp) recordServerTime(payload.meta.timestamp);
  return { data: payload?.data, meta: payload?.meta, message: payload?.message };
}

export const http = {
  get: (path, params) => request("GET", path, { params }),
  post: (path, body) => request("POST", path, { body }),
  put: (path, body) => request("PUT", path, { body }),
  patch: (path, body) => request("PATCH", path, { body }),
  delete: (path) => request("DELETE", path),
};
