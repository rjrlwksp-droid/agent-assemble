export const REVIEW_FINDINGS_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          severity: { type: 'STRING', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
          category: { type: 'STRING' },
          file: { type: 'STRING' },
          line: { type: 'INTEGER' },
          title: { type: 'STRING' },
          failure_scenario: { type: 'STRING' },
          evidence: { type: 'STRING' },
          status: { type: 'STRING', enum: ['confirmed', 'rejected', 'needs_manual_review'] },
        },
        required: ['severity', 'category', 'file', 'line', 'title', 'failure_scenario', 'evidence'],
      },
    },
    summary: { type: 'STRING' },
    verdict: { type: 'STRING', enum: ['PASS', 'WARNING', 'FAIL'] },
  },
  required: ['findings', 'verdict'],
};

function outcome(verdict, reason) {
  return { verdict, reason, reset_hint: null };
}

export function classifyGeminiApiError(status, bodyText = '') {
  if (status === 401 || (status === 400 && /API_KEY_INVALID/i.test(bodyText))) {
    return outcome('DEAD', 'gemini-api auth invalid');
  }
  if (status === 403) {
    if (/suspended|recertif|terms of service|appeal/i.test(bodyText)) {
      return { ...outcome('TOS_RECERT_REQUIRED', 'gemini-api account/project ToS suspension or recertification (403)'), quota_scope: 'account' };
    }
    return outcome('DEAD', 'gemini-api permission denied (403)');
  }
  if (status === 429) {
    const reset_hint = /"retryDelay"\s*:\s*"([^"]+)"/.exec(bodyText)?.[1] || null;
    if (/per\s*day|perday|daily|billing|credits?\s+(?:depleted|exhausted)|limit:\s*0\b/i.test(bodyText)) {
      return { verdict: 'QUOTA_EXHAUSTED', reason: 'gemini-api daily/billing quota exhausted (429)', reset_hint, quota_scope: 'account' };
    }
    return { verdict: 'RATE_LIMITED', reason: 'gemini-api rate limited (429)', reset_hint };
  }
  if ([500, 502, 503, 504].includes(status)) {
    return outcome('TRANSIENT', `gemini-api transient server error (${status})`);
  }
  return outcome('FAILED', `gemini-api HTTP ${status}`);
}

function formatReview(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return text; }
  if (!Array.isArray(parsed?.findings) || !['PASS', 'WARNING', 'FAIL'].includes(parsed.verdict)
    || (parsed.summary !== undefined && typeof parsed.summary !== 'string')) return text;
  return `${parsed.summary ? parsed.summary + '\n' : ''}REVIEW_FINDINGS_JSON: ${JSON.stringify({ findings: parsed.findings })}\n${parsed.verdict}`;
}

export async function dispatchGeminiApi(tier = {}, task, cwd, sessionId, computeDiff, options = {}) {
  const keyEnv = tier.api_key_env || 'GEMINI_API_KEY';
  const apiKey = process.env[keyEnv]?.trim();
  const worktree = options.inPlace ? cwd : null;
  let diffInfo = { diff: '', files: [] };
  const notStarted = (verdict, reason) => {
    return {
      process_started: false, verdict: outcome(verdict, reason), worktree, branch: null,
      result: { code: -1, stdout: '', stderr: reason, timedOut: false, idleTimedOut: false, ms: 0, process_started: false },
      diffInfo, rawTail: reason,
    };
  };
  const rawBaseUrl = tier.api_base_url || process.env.AA_GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta';
  let url;
  try { url = new URL(rawBaseUrl); } catch {}
  if (!(url?.protocol === 'https:' || (url?.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    return notStarted('FAILED', 'Insecure or invalid gemini-api base URL (HTTPS required for non-loopback)');
  }
  if (!apiKey) return notStarted('DEAD', 'gemini-api API key is not set');

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = options.wallMs > 0 ? setTimeout(() => controller.abort(), options.wallMs) : null;
  let stdout = '';
  let verdict;
  try {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/models/${encodeURIComponent(tier.model || 'gemini-2.5-flash')}:generateContent`;
    url.search = '';
    url.hash = '';
    const body = { contents: [{ role: 'user', parts: [{ text: String(task || '') }] }] };
    if (options.reviewMode || options.jsonSchema) {
      body.generationConfig = {
        responseMimeType: 'application/json',
        responseSchema: options.jsonSchema || REVIEW_FINDINGS_RESPONSE_SCHEMA,
        temperature: 0.1,
      };
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      verdict = classifyGeminiApiError(response.status, await response.text());
      if (verdict.reset_hint?.includes(apiKey)) verdict.reset_hint = null;
    } else {
      const payload = await response.json();
      const text = (payload?.candidates?.[0]?.content?.parts || []).map(part => part?.text || '').join('');
      if (text.trim().length === 0) {
        verdict = outcome('SILENT_BAIL', 'gemini-api returned empty response text');
      } else {
        stdout = (options.reviewMode ? formatReview(text) : text).replaceAll(apiKey, '[REDACTED]');
        verdict = outcome('OK', null);
      }
    }
  } catch {
    verdict = controller.signal.aborted
      ? outcome('TIMEOUT', 'gemini-api request timed out')
      : outcome('FAILED', 'gemini-api request failed');
  } finally {
    clearTimeout(timeout);
  }

  if (options.inPlace && typeof computeDiff === 'function') {
    try { diffInfo = (await computeDiff(cwd)) ?? diffInfo; } catch {}
  }
  const stderr = verdict.reason || '';
  return {
    process_started: true, verdict, worktree, branch: null, diffInfo,
    result: {
      code: verdict.verdict === 'OK' ? 0 : -1, stdout, stderr, timedOut: verdict.verdict === 'TIMEOUT',
      idleTimedOut: false, ms: Date.now() - startedAt, process_started: true,
    },
    rawTail: stdout || stderr,
    review_adapter: options.reviewMode ? 'gemini-api-rest' : undefined,
  };
}
