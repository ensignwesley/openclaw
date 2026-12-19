import { AsyncLocalStorage } from "node:async_hooks";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import type { Dispatcher } from "undici";

const mediaOperations = new Set(
  [
    "sendAnimation",
    "sendAudio",
    "sendDocument",
    "sendMediaGroup",
    "sendPhoto",
    "sendVideo",
    "sendVideoNote",
    "sendVoice",
  ].flatMap((operation) => [operation, `${operation}-legacy-reply`]),
);
const errorCodes = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ABORT_ERR",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_PRX_CONN",
  "UND_ERR_DESTROYED",
  "UND_ERR_CLOSED",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
]);
const errorKinds = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "AggregateError",
  "AbortError",
  "HttpError",
  "GrammyError",
  "TelegramRequestNotStartedError",
]);
const errorSyscalls = new Set([
  "connect",
  "read",
  "write",
  "recv",
  "send",
  "recvfrom",
  "sendto",
  "getaddrinfo",
  "getnameinfo",
]);
type DispatcherMode = "direct" | "env-proxy" | "explicit-proxy" | "caller-provided" | "unobserved";
type Observation = {
  phase: "unobserved" | "dispatch" | "request-start" | "response-headers";
  status: number | null;
  apiAttempts: number;
  transportAttempts: number;
  dispatcherMode: DispatcherMode;
  requestStartObserved: boolean;
  codes: Set<string>;
  kinds: Set<string>;
  syscalls: Set<string>;
};
const observations = new AsyncLocalStorage<Observation>();

export function withTelegramMediaDiagnostics<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!mediaOperations.has(operation)) {
    return fn();
  }
  return observations.run(
    {
      phase: "unobserved",
      status: null,
      apiAttempts: 0,
      transportAttempts: 0,
      dispatcherMode: "unobserved",
      requestStartObserved: false,
      codes: new Set(),
      kinds: new Set(),
      syscalls: new Set(),
    },
    fn,
  );
}

function recordError(observation: Observation, error: unknown): void {
  try {
    let remaining = 16;
    for (const candidate of collectErrorGraphCandidates(error, (current) =>
      --remaining > 0
        ? [
            current.cause,
            current.error,
            current.reason,
            ...(Array.isArray(current.errors) ? current.errors.slice(0, 8) : []),
          ]
        : [],
    )) {
      if (!candidate || typeof candidate !== "object") {
        continue;
      }
      for (const [key, allowed, values] of [
        ["code", errorCodes, observation.codes],
        ["name", errorKinds, observation.kinds],
        ["syscall", errorSyscalls, observation.syscalls],
      ] as const) {
        const value = Reflect.get(candidate, key);
        if (typeof value === "string" && allowed.has(value) && values.size < 8) {
          values.add(value);
        }
      }
    }
  } catch {}
}

export function observeTelegramApiAttempt<T>(fn: () => Promise<T>): Promise<T> {
  const observation = observations.getStore();
  if (!observation) {
    return fn();
  }
  observation.apiAttempts = Math.min(Number.MAX_SAFE_INTEGER, observation.apiAttempts + 1);
  return (async () => {
    try {
      return await fn();
    } catch (error) {
      recordError(observation, error);
      throw error;
    }
  })();
}

export function observeTelegramDispatcher(
  dispatcher: Dispatcher,
  mode: DispatcherMode,
): Dispatcher {
  const observation = observations.getStore();
  if (!observation) {
    return dispatcher;
  }
  return dispatcher.compose((dispatch) => (options, handler) => {
    observation.transportAttempts = Math.min(
      Number.MAX_SAFE_INTEGER,
      observation.transportAttempts + 1,
    );
    observation.phase = "dispatch";
    observation.status = null;
    observation.dispatcherMode = mode;
    observation.requestStartObserved = false;
    return dispatch(options, {
      ...handler,
      onRequestStart(controller, context) {
        observation.requestStartObserved = true;
        observation.phase = "request-start";
        handler.onRequestStart?.call(this, controller, context);
      },
      onResponseStart(controller, statusCode, headers, statusMessage) {
        observation.phase = "response-headers";
        observation.status = statusCode >= 100 && statusCode <= 599 ? statusCode : null;
        handler.onResponseStart?.call(this, controller, statusCode, headers, statusMessage);
      },
      onResponseError(controller, error) {
        recordError(observation, error);
        handler.onResponseError?.call(this, controller, error);
      },
    });
  });
}

export function formatTelegramRequestDiagnostics(error: unknown): string | undefined {
  const observation = observations.getStore();
  if (!observation) {
    return undefined;
  }
  recordError(observation, error);
  return ` transport=${JSON.stringify({
    phase: observation.phase,
    status: observation.status,
    apiAttempts: observation.apiAttempts,
    transportAttempts: observation.transportAttempts,
    dispatcherMode: observation.dispatcherMode,
    requestStartObserved: observation.requestStartObserved,
    codes: [...observation.codes],
    kinds: [...observation.kinds],
    syscalls: [...observation.syscalls],
  })}`;
}
