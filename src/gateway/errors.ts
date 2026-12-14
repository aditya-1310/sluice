import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import type { UpstreamName } from "./config.ts";

/** Errors the gateway itself produces, as opposed to ones it relays from a provider. */
const GATEWAY_ERRORS = {
  bad_request: { status: 400, openaiType: "invalid_request_error", anthropicType: "invalid_request_error" },
  invalid_api_key: {
    status: 401,
    openaiType: "invalid_request_error",
    anthropicType: "authentication_error",
  },
  not_found: { status: 404, openaiType: "invalid_request_error", anthropicType: "not_found_error" },
  method_not_allowed: {
    status: 405,
    openaiType: "invalid_request_error",
    anthropicType: "invalid_request_error",
  },
  request_too_large: { status: 413, openaiType: "invalid_request_error", anthropicType: "request_too_large" },
  rate_limit_exceeded: { status: 429, openaiType: "rate_limit_error", anthropicType: "rate_limit_error" },
  upstream_unreachable: { status: 502, openaiType: "upstream_error", anthropicType: "api_error" },
  upstream_unavailable: { status: 503, openaiType: "upstream_error", anthropicType: "overloaded_error" },
  gateway_busy: { status: 503, openaiType: "upstream_error", anthropicType: "overloaded_error" },
  upstream_timeout: { status: 504, openaiType: "upstream_error", anthropicType: "api_error" },
} as const;
export type GatewayErrorCode = keyof typeof GATEWAY_ERRORS;

/** Each provider's SDK expects errors in that provider's shape, so the gateway answers in kind. */
export function sendError(
  res: ServerResponse,
  surface: UpstreamName,
  code: GatewayErrorCode,
  message: string,
  headers: OutgoingHttpHeaders = {},
): void {
  const { status, openaiType, anthropicType } = GATEWAY_ERRORS[code];
  const body =
    surface === "anthropic"
      ? { type: "error", error: { type: anthropicType, message } }
      : { error: { message, type: openaiType, code } };
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}
