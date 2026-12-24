/**
 * Classification of provider errors: a lost CLI session, and a sign-in Claude refused.
 */

import { AUTHENTICATION_REQUIRED } from './env.js';

/**
 * Decide which error code an adapter should emit for a provider error.
 *
 * When a turn supplied a `cliSessionId` to resume and the CLI then failed
 * because that session no longer exists, the failure is *recoverable*: the
 * adapter emits `session_lost`, which tells the server to wipe the stored id
 * and silently re-issue the turn as a fresh session. Any other error — and
 * every error on a fresh (non-resume) turn — is a plain `provider_error` that
 * surfaces to the user.
 *
 * The CLIs phrase a missing session differently (claude: "No conversation
 * found with session ID …", codex: thread not found, gemini: session/resume
 * errors), so the match is deliberately broad. A misclassification only costs
 * a visible error instead of a silent retry — it never causes a hang.
 *
 * @param cliSessionId  The session the turn tried to resume, or null if fresh.
 * @param message       The provider's error message.
 */
export function resumeAwareErrorCode(
  cliSessionId: string | null,
  message: string,
): 'session_lost' | 'provider_error' {
  if (cliSessionId === null) {
    return 'provider_error';
  }

  const looksLikeLostSession =
    /(not found|no conversation|no such|cannot resume|could not resume|invalid session|unknown session|session.*expired|expired session)/i.test(
      message,
    );

  return looksLikeLostSession ? 'session_lost' : 'provider_error';
}

/** Texts only a refused or missing sign-in gives, whatever the status beside them. */
const REFUSED_SIGN_IN = /authentication_error|invalid (bearer token|(x-)?api[ -]key|authentication credentials)|oauth (access )?(token|session)( has| was| is)?( been)? (revoked|expired|invalid)|not logged in/i;

/** Texts that also stand beside another cause, such as a proxy that answers 403. */
const LIKELY_REFUSED_SIGN_IN = /failed to authenticate|please run \/login/i;

/**
 * The error of a failed Claude `result` frame, and whether Claude refused the sign-in. A refused
 * key comes as subtype "success" with `is_error`, no `errors`, and Claude's text in `result`
 * (2.1.357).
 *
 * @param marked  Claude's last message carried `error: "authentication_failed"`.
 */
export function claudeResultError(
  result: Record<string, unknown>,
  marked: boolean,
  cliSessionId: string | null,
): { code: 'session_lost' | 'provider_error'; message: string; refused: boolean } {
  const errors = Array.isArray(result['errors']) ? result['errors'] : [];
  // `errors` can also hold what the CLI logged about other things, such as an MCP server's sign-in.
  const own = errors.length === 0 && typeof result['result'] === 'string' ? result['result'].trim() : '';
  const message = errors.length > 0 ? errors.join('; ') : own || String(result['subtype'] ?? 'Claude reported an error');

  const otherStatus = /API Error: (?!401)\d{3}\b/i.test(own);
  const refused = result['is_error'] === true
    && (REFUSED_SIGN_IN.test(own) || (!otherStatus && (marked || LIKELY_REFUSED_SIGN_IN.test(own))));
  if (refused) return { code: 'provider_error', message: `${AUTHENTICATION_REQUIRED}: ${message}`, refused };

  // A missing session is reported in `errors`; "not found" in an API error's own text is something else.
  return { code: own !== '' ? 'provider_error' : resumeAwareErrorCode(cliSessionId, message), message, refused };
}
